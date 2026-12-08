import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'live-data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const APPS_SCRIPT_DIR = path.join(__dirname, 'apps-script');
const DB_PATH = path.join(DATA_DIR, 'store-db.json');

const DEFAULT_GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID ||
  '62648797552-5e4urfueuiqp2n7veq7nsbjmom2coknt.apps.googleusercontent.com';

const ENV_APPS_SCRIPT_URL = (process.env.APPS_SCRIPT_URL || '').trim();
const AUTO_HYDRATE = String(process.env.AUTO_HYDRATE_FROM_SHEET || 'true').toLowerCase() === 'true';
const ENV_MANDATORY_DUAL_SYNC = String(process.env.MANDATORY_DUAL_SYNC || 'true').toLowerCase() === 'true';

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Crypto helpers (salted scrypt + HMAC-SHA256 tokens)
// ---------------------------------------------------------------------------
function hashPasscode(passcode, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(passcode), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasscode(passcode, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actual = crypto.scryptSync(String(passcode), salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function createToken(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({ ...payload, iat: Date.now(), exp: Date.now() + 12 * 60 * 60 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Database initialization, corrupt-DB preservation, atomic persistence
// ---------------------------------------------------------------------------
function createEmptyDatabase() {
  return {
    app: 'BALSONS-STORE-01',
    schemaVersion: 1,
    databaseId: `STORE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    createdAt: new Date().toISOString(),
    sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    auth: {
      bootstrapped: false,
      adminName: 'Store Admin',
      adminEmail: 'admin@balsons.local',
      adminHash: '',
      keeperName: 'Store Keeper',
      keeperEmail: 'storekeeper@balsons.local',
      keeperHash: ''
    },
    config: {
      projectCode: 'JTRWF',
      storeLocation: 'Main Store 01',
      overdueReturnHours: 24,
      mandatoryDualSync: ENV_MANDATORY_DUAL_SYNC,
      googleClientId: DEFAULT_GOOGLE_CLIENT_ID,
      spreadsheetId: '',
      spreadsheetUrl: '',
      evidenceFolderId: '',
      appsScriptUrl: ENV_APPS_SCRIPT_URL
    },
    syncMeta: {
      lastSyncedAt: null,
      lastSyncMode: null,
      lastSyncStatus: 'NOT_LINKED',
      lastSyncError: '',
      pendingCount: 0
    },
    counters: {
      grn: 0,
      mis: 0,
      ret: 0,
      aud: 0,
      log: 0
    },
    items: [],
    transactions: [],
    returnables: [],
    stockAudits: [],
    auditLogs: [],
    signOffs: [],
    processedLocalTx: []
  };
}

function loadDatabase() {
  if (!fs.existsSync(DB_PATH)) {
    const fresh = createEmptyDatabase();
    saveDatabase(fresh);
    return fresh;
  }
  try {
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.databaseId) {
      throw new Error('Invalid database structure');
    }
    // Merge env defaults if not configured in DB yet
    if (ENV_APPS_SCRIPT_URL && !parsed.config.appsScriptUrl) {
      parsed.config.appsScriptUrl = ENV_APPS_SCRIPT_URL;
    }
    if (!parsed.config.googleClientId) {
      parsed.config.googleClientId = DEFAULT_GOOGLE_CLIENT_ID;
    }
    if (!parsed.sessionSecret) {
      parsed.sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
    }
    return parsed;
  } catch (err) {
    // Preserve corrupt database file before reinitializing
    const quarantine = path.join(DATA_DIR, `store-db.corrupt.${Date.now()}.json`);
    try {
      fs.renameSync(DB_PATH, quarantine);
      console.error(`[DB] Corrupt DB preserved at ${quarantine}:`, err.message);
    } catch {}
    const fresh = createEmptyDatabase();
    saveDatabase(fresh);
    return fresh;
  }
}

function saveDatabase(db) {
  const tmp = `${DB_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DB_PATH);
}

function nextCode(db, key, prefix) {
  db.counters[key] = Number(db.counters[key] || 0) + 1;
  const year = new Date().getFullYear();
  return `${prefix}-${year}-${String(db.counters[key]).padStart(4, '0')}`;
}

function appendAudit(db, user, action, targetId, details) {
  const id = nextCode(db, 'log', 'LOG');
  db.auditLogs.unshift({
    id,
    timestamp: new Date().toISOString(),
    actorName: user?.name || 'System',
    actorRole: user?.role || 'SYSTEM',
    action,
    targetId: String(targetId || ''),
    details: String(details || '')
  });
  if (db.auditLogs.length > 2000) {
    db.auditLogs = db.auditLogs.slice(0, 2000);
  }
}

function recomputePendingCount(db) {
  const pendingTx = db.transactions.filter((t) => t.syncStatus !== 'SYNCED').length;
  db.syncMeta.pendingCount = pendingTx;
  if (!db.config.appsScriptUrl && !db.config.spreadsheetId) {
    db.syncMeta.lastSyncStatus = 'NOT_LINKED';
  } else if (pendingTx > 0) {
    db.syncMeta.lastSyncStatus = 'PENDING_SYNC';
  } else if (db.syncMeta.lastSyncedAt) {
    db.syncMeta.lastSyncStatus = 'SYNCED';
  }
}

// ---------------------------------------------------------------------------
// Mandatory Dual Sync Engine (Portal DB <-> Google Sheets via Apps Script)
// ---------------------------------------------------------------------------
async function pushDualSyncToSheet(db, reason = 'AUTO_DUAL_WRITE') {
  const url = (db.config.appsScriptUrl || ENV_APPS_SCRIPT_URL || '').trim();
  if (!url) {
    recomputePendingCount(db);
    return {
      ok: false,
      skipped: true,
      mode: 'NOT_LINKED',
      error: 'Google Apps Script URL not configured. Record saved in Portal DB as PENDING_SYNC.'
    };
  }

  const payload = {
    action: 'syncStoreSnapshot',
    reason,
    databaseId: db.databaseId,
    projectCode: db.config.projectCode,
    items: db.items,
    transactions: db.transactions,
    returnables: db.returnables,
    stockAudits: db.stockAudits,
    auditLogs: db.auditLogs.slice(0, 500),
    signOffs: db.signOffs,
    processedLocalTx: db.processedLocalTx.slice(-1000)
  };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Unexpected Apps Script response (HTTP ${res.status})`);
    }
    if (!json.ok) {
      throw new Error(json.error || `Apps Script error (HTTP ${res.status})`);
    }

    // Mark all portal transactions as dual-recorded & synced
    for (const tx of db.transactions) {
      tx.syncStatus = 'SYNCED';
    }
    db.syncMeta.lastSyncedAt = json.syncedAt || new Date().toISOString();
    db.syncMeta.lastSyncMode = 'APPS_SCRIPT';
    db.syncMeta.lastSyncStatus = 'SYNCED';
    db.syncMeta.lastSyncError = '';
    db.syncMeta.pendingCount = 0;
    if (json.spreadsheetId) db.config.spreadsheetId = json.spreadsheetId;
    if (json.spreadsheetUrl) db.config.spreadsheetUrl = json.spreadsheetUrl;
    saveDatabase(db);
    return { ok: true, mode: 'APPS_SCRIPT', ...json };
  } catch (err) {
    db.syncMeta.lastSyncError = String(err?.message || err);
    recomputePendingCount(db);
    saveDatabase(db);
    return { ok: false, mode: 'APPS_SCRIPT', error: db.syncMeta.lastSyncError };
  }
}

async function hydrateFromAppsScript(db) {
  const url = (db.config.appsScriptUrl || ENV_APPS_SCRIPT_URL || '').trim();
  if (!url) return { ok: false, error: 'Apps Script URL not configured.' };
  const sep = url.includes('?') ? '&' : '?';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${url}${sep}action=getRegisters`, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);
    const json = await res.json();
    if (!json.ok) return { ok: false, error: json.error || 'Failed to read registers.' };

    const parseTable = (rows) => {
      if (!Array.isArray(rows) || rows.length < 2) return [];
      const headers = rows[0].map((h) => String(h || '').trim());
      return rows.slice(1).filter((r) => r.some((c) => String(c || '').trim() !== '')).map((r) => {
        const obj = {};
        headers.forEach((h, i) => {
          obj[h] = r[i];
        });
        return obj;
      });
    };

    const rawItems = parseTable(json.items);
    const rawTx = parseTable(json.transactions);
    const rawRet = parseTable(json.returnables);
    const rawAud = parseTable(json.stockAudits);
    const rawLogs = parseTable(json.auditHistory);
    const rawSign = parseTable(json.signOffs);
    const rawProc = parseTable(json.processedLocalTx);

    if (rawItems.length > 0) {
      db.items = rawItems.map((r) => ({
        itemCode: String(r['Item Code'] || '').trim().toUpperCase(),
        itemName: String(r['Item Name'] || '').trim(),
        category: String(r['Category'] || 'Consumable').trim(),
        unit: String(r['Unit'] || 'Nos').trim(),
        binLocation: String(r['Bin Location'] || '').trim(),
        openingStock: Number(r['Opening Stock'] || 0),
        currentStock: Number(r['Current Stock'] || 0),
        minStockLevel: Number(r['Min Stock Level'] || 0),
        active: String(r['Active'] || 'YES').toUpperCase() !== 'NO',
        remarks: String(r['Remarks'] || '').trim()
      })).filter((it) => it.itemCode && it.itemName);
    }

    if (rawTx.length > 0) {
      db.transactions = rawTx.map((r) => ({
        id: String(r['Tx ID'] || ''),
        localTxId: String(r['Local Tx ID'] || ''),
        type: String(r['Type'] || ''),
        itemCode: String(r['Item Code'] || '').toUpperCase(),
        itemName: String(r['Item Name'] || ''),
        qty: Number(r['Qty'] || 0),
        unit: String(r['Unit'] || 'Nos'),
        balanceAfter: Number(r['Balance After'] || 0),
        counterparty: String(r['Recipient / Vendor'] || ''),
        referenceCode: String(r['Emp Code / Ref'] || ''),
        department: String(r['Department / Site'] || ''),
        slipNo: String(r['Slip No'] || ''),
        timestamp: String(r['Timestamp'] || ''),
        operatorName: String(r['Operator'] || ''),
        syncStatus: 'SYNCED',
        remarks: String(r['Remarks'] || '')
      }));
      db.counters.grn = Math.max(db.counters.grn, db.transactions.filter((t) => t.type === 'INWARD_GRN').length);
      db.counters.mis = Math.max(db.counters.mis, db.transactions.filter((t) => t.type === 'ISSUE').length);
      db.counters.ret = Math.max(db.counters.ret, db.transactions.filter((t) => t.type === 'RETURN').length);
    }

    if (rawRet.length > 0) {
      db.returnables = rawRet.map((r) => ({
        slipNo: String(r['Issue Slip No'] || ''),
        localTxId: String(r['Local Tx ID'] || ''),
        itemCode: String(r['Item Code'] || '').toUpperCase(),
        itemName: String(r['Item Name'] || ''),
        issuedQty: Number(r['Issued Qty'] || 0),
        returnedQty: Number(r['Returned Qty'] || 0),
        pendingQty: Number(r['Pending Qty'] || 0),
        issuedTo: String(r['Issued To'] || ''),
        empCode: String(r['Emp Code'] || ''),
        department: String(r['Department'] || ''),
        issuedAt: String(r['Issued At'] || ''),
        expectedReturnDate: String(r['Expected Return'] || ''),
        returnedAt: String(r['Returned At'] || ''),
        condition: String(r['Condition'] || 'ISSUED'),
        status: String(r['Status'] || 'OPEN'),
        operatorName: String(r['Operator'] || ''),
        remarks: String(r['Remarks'] || '')
      }));
    }

    if (rawAud.length > 0) {
      db.stockAudits = rawAud.map((r) => ({
        id: String(r['Audit ID'] || ''),
        auditDate: String(r['Audit Date'] || ''),
        itemCode: String(r['Item Code'] || '').toUpperCase(),
        itemName: String(r['Item Name'] || ''),
        systemQty: Number(r['System Qty'] || 0),
        physicalQty: Number(r['Physical Qty'] || 0),
        variance: Number(r['Variance'] || 0),
        adjustmentApplied: String(r['Adjustment Applied'] || '').toUpperCase() === 'YES',
        reason: String(r['Reason'] || ''),
        auditedBy: String(r['Audited By'] || ''),
        status: String(r['Status'] || 'RECONCILED')
      }));
      db.counters.aud = Math.max(db.counters.aud, db.stockAudits.length);
    }

    if (rawLogs.length > 0) {
      db.auditLogs = rawLogs.map((r) => ({
        id: String(r['Audit ID'] || ''),
        timestamp: String(r['Timestamp'] || ''),
        actorName: String(r['Actor'] || ''),
        actorRole: String(r['Role'] || ''),
        action: String(r['Action'] || ''),
        targetId: String(r['Target'] || ''),
        details: String(r['Details'] || '')
      }));
      db.counters.log = Math.max(db.counters.log, db.auditLogs.length);
    }

    if (rawSign.length > 0) {
      db.signOffs = rawSign.map((r) => ({
        role: String(r['Role'] || ''),
        signedByName: String(r['Signed By'] || ''),
        signedByEmail: String(r['Email'] || ''),
        signedAt: String(r['Signed At'] || ''),
        remarks: String(r['Remarks'] || '')
      }));
    }

    if (rawProc.length > 0) {
      db.processedLocalTx = rawProc.map((r) => ({
        localTxId: String(r['Local Tx ID'] || ''),
        processedAt: String(r['Processed At'] || '')
      })).filter((p) => p.localTxId);
    }

    if (json.spreadsheetId) db.config.spreadsheetId = json.spreadsheetId;
    if (json.spreadsheetUrl) db.config.spreadsheetUrl = json.spreadsheetUrl;
    db.syncMeta.lastSyncedAt = new Date().toISOString();
    db.syncMeta.lastSyncMode = 'HYDRATE_APPS_SCRIPT';
    db.syncMeta.lastSyncStatus = 'SYNCED';
    db.syncMeta.lastSyncError = '';
    db.syncMeta.pendingCount = 0;
    saveDatabase(db);
    return {
      ok: true,
      items: db.items.length,
      transactions: db.transactions.length,
      returnables: db.returnables.length
    };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: String(err?.message || err) };
  }
}

// ---------------------------------------------------------------------------
// Core Store Transaction Processors (used by both live API & offline replay)
// ---------------------------------------------------------------------------
function hasProcessedTx(db, localTxId) {
  if (!localTxId) return false;
  return db.processedLocalTx.some((p) => p.localTxId === localTxId);
}

function markProcessedTx(db, localTxId) {
  if (!localTxId) return;
  db.processedLocalTx.push({ localTxId, processedAt: new Date().toISOString() });
  if (db.processedLocalTx.length > 5000) {
    db.processedLocalTx = db.processedLocalTx.slice(-5000);
  }
}

function processGrnInward(db, user, body) {
  const localTxId = String(body.localTxId || crypto.randomUUID());
  if (hasProcessedTx(db, localTxId)) {
    const existing = db.transactions.find((t) => t.localTxId === localTxId);
    return { duplicate: true, transaction: existing };
  }
  const itemCode = String(body.itemCode || '').trim().toUpperCase();
  const qty = Number(body.qty);
  const vendor = String(body.vendor || body.counterparty || '').trim();
  const challanRef = String(body.challanRef || body.referenceCode || '').trim();
  const department = String(body.department || db.config.storeLocation).trim();
  const remarks = String(body.remarks || '').trim();

  if (!itemCode) throw Object.assign(new Error('Item Code is required.'), { status: 400 });
  if (!Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error('Quantity must be greater than zero.'), { status: 400 });
  if (!vendor) throw Object.assign(new Error('Vendor / Source name is required.'), { status: 400 });

  const item = db.items.find((i) => i.itemCode === itemCode);
  if (!item) throw Object.assign(new Error(`Item ${itemCode} not found in Item Master.`), { status: 404 });

  item.currentStock = Number((Number(item.currentStock || 0) + qty).toFixed(3));
  const slipNo = nextCode(db, 'grn', 'GRN');
  const tx = {
    id: slipNo,
    localTxId,
    type: 'INWARD_GRN',
    itemCode: item.itemCode,
    itemName: item.itemName,
    qty,
    unit: item.unit,
    balanceAfter: item.currentStock,
    counterparty: vendor,
    referenceCode: challanRef,
    department,
    slipNo,
    timestamp: body.timestamp || new Date().toISOString(),
    operatorName: user.name,
    syncStatus: 'PENDING_SYNC',
    remarks
  };
  db.transactions.unshift(tx);
  markProcessedTx(db, localTxId);
  appendAudit(db, user, 'GRN_INWARD', slipNo, `Received ${qty} ${item.unit} of ${item.itemCode} (${item.itemName}) from ${vendor}. New balance: ${item.currentStock}.`);
  recomputePendingCount(db);
  saveDatabase(db);
  return { duplicate: false, transaction: tx };
}

function processMaterialIssue(db, user, body) {
  const localTxId = String(body.localTxId || crypto.randomUUID());
  if (hasProcessedTx(db, localTxId)) {
    const existing = db.transactions.find((t) => t.localTxId === localTxId);
    return { duplicate: true, transaction: existing };
  }
  const itemCode = String(body.itemCode || '').trim().toUpperCase();
  const qty = Number(body.qty);
  const issuedTo = String(body.issuedTo || body.counterparty || '').trim();
  const empCode = String(body.empCode || body.referenceCode || '').trim().toUpperCase();
  const department = String(body.department || '').trim();
  const isReturnable = Boolean(body.isReturnable);
  const expectedReturnDate = String(body.expectedReturnDate || '').trim();
  const remarks = String(body.remarks || '').trim();

  if (!itemCode) throw Object.assign(new Error('Item Code is required.'), { status: 400 });
  if (!Number.isFinite(qty) || qty <= 0) throw Object.assign(new Error('Issue quantity must be greater than zero.'), { status: 400 });
  if (!issuedTo) throw Object.assign(new Error('Recipient name is required.'), { status: 400 });

  const item = db.items.find((i) => i.itemCode === itemCode);
  if (!item) throw Object.assign(new Error(`Item ${itemCode} not found in Item Master.`), { status: 404 });
  if (Number(item.currentStock) < qty) {
    throw Object.assign(
      new Error(`Insufficient stock for ${item.itemCode}. Available: ${item.currentStock} ${item.unit}, Requested: ${qty}.`),
      { status: 409 }
    );
  }

  item.currentStock = Number((Number(item.currentStock) - qty).toFixed(3));
  const slipNo = nextCode(db, 'mis', 'MIS');
  const nowIso = body.timestamp || new Date().toISOString();
  const tx = {
    id: slipNo,
    localTxId,
    type: 'ISSUE',
    itemCode: item.itemCode,
    itemName: item.itemName,
    qty,
    unit: item.unit,
    balanceAfter: item.currentStock,
    counterparty: issuedTo,
    referenceCode: empCode,
    department,
    slipNo,
    isReturnable,
    timestamp: nowIso,
    operatorName: user.name,
    syncStatus: 'PENDING_SYNC',
    remarks
  };
  db.transactions.unshift(tx);

  let returnable = null;
  if (isReturnable || /returnable|tool|equipment/i.test(item.category)) {
    returnable = {
      slipNo,
      localTxId,
      itemCode: item.itemCode,
      itemName: item.itemName,
      unit: item.unit,
      issuedQty: qty,
      returnedQty: 0,
      pendingQty: qty,
      issuedTo,
      empCode,
      department,
      issuedAt: nowIso,
      expectedReturnDate: expectedReturnDate || '',
      returnedAt: '',
      condition: 'ISSUED',
      status: 'OPEN',
      operatorName: user.name,
      remarks
    };
    db.returnables.unshift(returnable);
  }

  markProcessedTx(db, localTxId);
  appendAudit(
    db,
    user,
    'MATERIAL_ISSUED',
    slipNo,
    `Issued ${qty} ${item.unit} of ${item.itemCode} to ${issuedTo}${empCode ? ` (${empCode})` : ''}${returnable ? ' [RETURNABLE]' : ''}. Remaining: ${item.currentStock}.`
  );
  recomputePendingCount(db);
  saveDatabase(db);
  return { duplicate: false, transaction: tx, returnable };
}

function processMaterialReturn(db, user, body) {
  const localTxId = String(body.localTxId || crypto.randomUUID());
  if (hasProcessedTx(db, localTxId)) {
    const existing = db.transactions.find((t) => t.localTxId === localTxId);
    return { duplicate: true, transaction: existing };
  }
  const issueSlipNo = String(body.issueSlipNo || '').trim().toUpperCase();
  const returnQty = Number(body.qty);
  const condition = String(body.condition || 'GOOD').trim().toUpperCase();
  const remarks = String(body.remarks || '').trim();

  if (!issueSlipNo) throw Object.assign(new Error('Issue Slip No is required.'), { status: 400 });
  if (!Number.isFinite(returnQty) || returnQty <= 0) throw Object.assign(new Error('Return quantity must be greater than zero.'), { status: 400 });

  const retEntry = db.returnables.find((r) => r.slipNo.toUpperCase() === issueSlipNo);
  if (!retEntry) throw Object.assign(new Error(`Returnable issue ${issueSlipNo} not found.`), { status: 404 });
  if (retEntry.status === 'CLOSED' || Number(retEntry.pendingQty) <= 0) {
    throw Object.assign(new Error(`Issue ${issueSlipNo} is already closed.`), { status: 409 });
  }
  if (returnQty > Number(retEntry.pendingQty)) {
    throw Object.assign(
      new Error(`Return qty (${returnQty}) exceeds pending qty (${retEntry.pendingQty}).`),
      { status: 409 }
    );
  }

  const item = db.items.find((i) => i.itemCode === retEntry.itemCode);
  if (!item) throw Object.assign(new Error(`Item ${retEntry.itemCode} not found.`), { status: 404 });

  if (condition === 'GOOD') {
    item.currentStock = Number((Number(item.currentStock) + returnQty).toFixed(3));
  }

  retEntry.returnedQty = Number((Number(retEntry.returnedQty) + returnQty).toFixed(3));
  retEntry.pendingQty = Number((Number(retEntry.issuedQty) - retEntry.returnedQty).toFixed(3));
  retEntry.condition = condition;
  retEntry.returnedAt = body.timestamp || new Date().toISOString();
  retEntry.status = retEntry.pendingQty <= 0 ? 'CLOSED' : 'PARTIAL';
  if (remarks) retEntry.remarks = retEntry.remarks ? `${retEntry.remarks} | Return: ${remarks}` : remarks;

  const slipNo = nextCode(db, 'ret', 'RET');
  const tx = {
    id: slipNo,
    localTxId,
    type: 'RETURN',
    itemCode: item.itemCode,
    itemName: item.itemName,
    qty: returnQty,
    unit: item.unit,
    balanceAfter: item.currentStock,
    counterparty: retEntry.issuedTo,
    referenceCode: `${retEntry.slipNo}${retEntry.empCode ? ` / ${retEntry.empCode}` : ''}`,
    department: retEntry.department,
    slipNo,
    condition,
    timestamp: retEntry.returnedAt,
    operatorName: user.name,
    syncStatus: 'PENDING_SYNC',
    remarks: remarks || `Condition: ${condition}`
  };
  db.transactions.unshift(tx);
  markProcessedTx(db, localTxId);
  appendAudit(
    db,
    user,
    'MATERIAL_RETURNED',
    slipNo,
    `Returned ${returnQty} ${item.unit} of ${item.itemCode} against ${retEntry.slipNo} (${condition}). Pending: ${retEntry.pendingQty}.`
  );
  recomputePendingCount(db);
  saveDatabase(db);
  return { duplicate: false, transaction: tx, returnable: retEntry };
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function getAuthUser(req, db) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  return verifyToken(token, db.sessionSecret);
}

function computeStats(db) {
  const overdueMs = Number(db.config.overdueReturnHours || 24) * 3600 * 1000;
  const now = Date.now();
  const todayStr = new Date().toISOString().slice(0, 10);

  let lowStockCount = 0;
  let outOfStockCount = 0;
  for (const it of db.items) {
    if (it.active === false) continue;
    const cur = Number(it.currentStock || 0);
    const min = Number(it.minStockLevel || 0);
    if (cur <= 0) outOfStockCount++;
    else if (cur <= min) lowStockCount++;
  }

  let openReturnables = 0;
  let overdueReturnables = 0;
  for (const r of db.returnables) {
    if (r.status === 'CLOSED') continue;
    openReturnables++;
    const dueTs = r.expectedReturnDate
      ? Date.parse(`${r.expectedReturnDate}T23:59:59`)
      : Date.parse(r.issuedAt) + overdueMs;
    if (Number.isFinite(dueTs) && now > dueTs) {
      overdueReturnables++;
    }
  }

  const todayTx = db.transactions.filter((t) => String(t.timestamp || '').startsWith(todayStr));
  return {
    totalSkus: db.items.length,
    lowStockCount,
    outOfStockCount,
    openReturnables,
    overdueReturnables,
    todayIssues: todayTx.filter((t) => t.type === 'ISSUE').length,
    todayReceipts: todayTx.filter((t) => t.type === 'INWARD_GRN').length,
    totalTransactions: db.transactions.length
  };
}

// ---------------------------------------------------------------------------
// API Router
// ---------------------------------------------------------------------------
async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method;
  const db = loadDatabase();

  // Public health & ping
  if (method === 'GET' && (pathname === '/api/health' || pathname === '/api/ping')) {
    return sendJson(res, 200, {
      ok: true,
      app: 'BALSONS-STORE-01',
      projectCode: db.config.projectCode,
      storeLocation: db.config.storeLocation,
      databaseId: db.databaseId,
      dualSyncStatus: db.syncMeta.lastSyncStatus,
      pendingSyncCount: db.syncMeta.pendingCount,
      timestamp: new Date().toISOString()
    });
  }

  if (method === 'GET' && pathname === '/api/auth/status') {
    return sendJson(res, 200, {
      bootstrapped: db.auth.bootstrapped,
      databaseId: db.databaseId,
      projectCode: db.config.projectCode,
      storeLocation: db.config.storeLocation,
      mandatoryDualSync: db.config.mandatoryDualSync
    });
  }

  if (method === 'POST' && pathname === '/api/auth/bootstrap') {
    if (db.auth.bootstrapped) {
      return sendJson(res, 409, { error: 'Portal passcodes are already initialized.' });
    }
    const body = await readJsonBody(req);
    const adminPasscode = String(body.adminPasscode || '').trim();
    const keeperPasscode = String(body.keeperPasscode || '').trim();
    const adminName = String(body.adminName || 'Store Admin').trim();
    const keeperName = String(body.keeperName || 'Store Keeper').trim();

    if (adminPasscode.length < 4 || keeperPasscode.length < 4) {
      return sendJson(res, 400, { error: 'Both passcodes must be at least 4 characters.' });
    }
    if (adminPasscode === keeperPasscode) {
      return sendJson(res, 400, { error: 'Admin and Store Keeper passcodes must be different.' });
    }
    db.auth.adminHash = hashPasscode(adminPasscode);
    db.auth.keeperHash = hashPasscode(keeperPasscode);
    db.auth.adminName = adminName;
    db.auth.keeperName = keeperName;
    db.auth.bootstrapped = true;
    appendAudit(db, { name: adminName, role: 'ADMIN' }, 'PORTAL_BOOTSTRAPPED', db.databaseId, 'Initialized Admin and Store Keeper passcodes.');
    saveDatabase(db);
    const user = { role: 'ADMIN', name: adminName, email: db.auth.adminEmail };
    const token = createToken(user, db.sessionSecret);
    return sendJson(res, 200, { ok: true, token, user });
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    if (!db.auth.bootstrapped) {
      return sendJson(res, 400, { error: 'Portal not initialized yet. Complete first-time setup.' });
    }
    const body = await readJsonBody(req);
    const role = String(body.role || '').toUpperCase();
    const passcode = String(body.passcode || '').trim();
    const operatorName = String(body.operatorName || '').trim();

    if (role === 'ADMIN' && verifyPasscode(passcode, db.auth.adminHash)) {
      const user = { role: 'ADMIN', name: operatorName || db.auth.adminName, email: db.auth.adminEmail };
      const token = createToken(user, db.sessionSecret);
      appendAudit(db, user, 'LOGIN', 'ADMIN', `Admin signed in as ${user.name}.`);
      saveDatabase(db);
      return sendJson(res, 200, { ok: true, token, user });
    }
    if (role === 'STORE_KEEPER' && verifyPasscode(passcode, db.auth.keeperHash)) {
      const user = { role: 'STORE_KEEPER', name: operatorName || db.auth.keeperName, email: db.auth.keeperEmail };
      const token = createToken(user, db.sessionSecret);
      appendAudit(db, user, 'LOGIN', 'STORE_KEEPER', `Store Keeper signed in as ${user.name}.`);
      saveDatabase(db);
      return sendJson(res, 200, { ok: true, token, user });
    }
    return sendJson(res, 401, { error: 'Invalid role or passcode.' });
  }

  // Protected routes below
  const user = getAuthUser(req, db);
  if (!user) {
    return sendJson(res, 401, { error: 'Authentication required. Please sign in.' });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    return sendJson(res, 200, { ok: true, user });
  }

  if (method === 'GET' && pathname === '/api/portal/state') {
    recomputePendingCount(db);
    return sendJson(res, 200, {
      ok: true,
      databaseId: db.databaseId,
      user,
      config: db.config,
      syncMeta: db.syncMeta,
      stats: computeStats(db),
      items: db.items,
      transactions: db.transactions,
      returnables: db.returnables,
      stockAudits: db.stockAudits,
      auditLogs: db.auditLogs.slice(0, 300),
      signOffs: db.signOffs
    });
  }

  // Stock Inward / GRN
  if (method === 'POST' && pathname === '/api/transactions/grn') {
    const body = await readJsonBody(req);
    const result = processGrnInward(db, user, body);
    const dualSync = await pushDualSyncToSheet(db, 'GRN_INWARD');
    return sendJson(res, 200, { ok: true, ...result, dualSync, syncMeta: db.syncMeta });
  }

  // Material Issue
  if (method === 'POST' && pathname === '/api/transactions/issue') {
    const body = await readJsonBody(req);
    const result = processMaterialIssue(db, user, body);
    const dualSync = await pushDualSyncToSheet(db, 'MATERIAL_ISSUE');
    return sendJson(res, 200, { ok: true, ...result, dualSync, syncMeta: db.syncMeta });
  }

  // Material Return
  if (method === 'POST' && pathname === '/api/transactions/return') {
    const body = await readJsonBody(req);
    const result = processMaterialReturn(db, user, body);
    const dualSync = await pushDualSyncToSheet(db, 'MATERIAL_RETURN');
    return sendJson(res, 200, { ok: true, ...result, dualSync, syncMeta: db.syncMeta });
  }

  // Offline Queue Idempotent Replay
  if (method === 'POST' && pathname === '/api/sync/offline-replay') {
    const body = await readJsonBody(req);
    const queue = Array.isArray(body.queue) ? body.queue : [];
    const results = [];
    for (const entry of queue) {
      try {
        if (entry.op === 'GRN') {
          results.push({ localTxId: entry.payload?.localTxId, ok: true, ...processGrnInward(db, user, entry.payload) });
        } else if (entry.op === 'ISSUE') {
          results.push({ localTxId: entry.payload?.localTxId, ok: true, ...processMaterialIssue(db, user, entry.payload) });
        } else if (entry.op === 'RETURN') {
          results.push({ localTxId: entry.payload?.localTxId, ok: true, ...processMaterialReturn(db, user, entry.payload) });
        } else {
          results.push({ localTxId: entry.payload?.localTxId, ok: false, error: 'Unknown op' });
        }
      } catch (err) {
        results.push({ localTxId: entry.payload?.localTxId, ok: false, error: err.message });
      }
    }
    const dualSync = await pushDualSyncToSheet(db, 'OFFLINE_REPLAY');
    return sendJson(res, 200, { ok: true, results, dualSync, syncMeta: db.syncMeta });
  }

  // Manual Dual Sync Push (Apps Script or Acknowledge Browser OAuth Direct Sync)
  if (method === 'POST' && pathname === '/api/sync/push') {
    const body = await readJsonBody(req);
    if (body.mode === 'DIRECT_OAUTH') {
      for (const tx of db.transactions) tx.syncStatus = 'SYNCED';
      db.syncMeta.lastSyncedAt = new Date().toISOString();
      db.syncMeta.lastSyncMode = 'DIRECT_OAUTH';
      db.syncMeta.lastSyncStatus = 'SYNCED';
      db.syncMeta.lastSyncError = '';
      db.syncMeta.pendingCount = 0;
      if (body.spreadsheetId) db.config.spreadsheetId = String(body.spreadsheetId).trim();
      if (body.spreadsheetUrl) db.config.spreadsheetUrl = String(body.spreadsheetUrl).trim();
      appendAudit(db, user, 'DUAL_SYNC_OAUTH', db.config.spreadsheetId || 'SHEET', 'Completed direct Google Sheets OAuth dual sync.');
      saveDatabase(db);
      return sendJson(res, 200, { ok: true, mode: 'DIRECT_OAUTH', syncMeta: db.syncMeta });
    }
    const dualSync = await pushDualSyncToSheet(db, 'MANUAL_PUSH');
    return sendJson(res, dualSync.ok ? 200 : 502, { ...dualSync, syncMeta: db.syncMeta });
  }

  // Handover Sign-Off
  if (method === 'POST' && pathname === '/api/signoff') {
    const body = await readJsonBody(req);
    const remarks = String(body.remarks || '').trim() || 'Verified all Store Portal balances and dual-sync integrity.';
    const role = user.role;
    db.signOffs = db.signOffs.filter((s) => s.role !== role);
    db.signOffs.push({
      role,
      signedByName: user.name,
      signedByEmail: user.email,
      signedAt: new Date().toISOString(),
      remarks,
      checklistPassed: true
    });
    appendAudit(db, user, 'HANDOVER_SIGNOFF', role, `${role === 'ADMIN' ? 'Admin' : 'Store Keeper'} sign-off completed by ${user.name}.`);
    saveDatabase(db);
    const dualSync = await pushDualSyncToSheet(db, 'HANDOVER_SIGNOFF');
    return sendJson(res, 200, { ok: true, signOffs: db.signOffs, dualSync, syncMeta: db.syncMeta });
  }

  // Report Export Audit Log
  if (method === 'POST' && pathname === '/api/audit/report-export') {
    const body = await readJsonBody(req);
    const reportName = String(body.reportName || 'Store Report');
    const format = String(body.format || 'CSV');
    appendAudit(db, user, 'REPORT_EXPORTED', reportName, `Exported ${reportName} as ${format}.`);
    saveDatabase(db);
    return sendJson(res, 200, { ok: true });
  }

  // ---- ADMIN-ONLY ROUTES ----
  const requireAdmin = () => {
    if (user.role !== 'ADMIN') {
      sendJson(res, 403, { error: 'Admin privileges required for this action.' });
      return false;
    }
    return true;
  };

  // Item Master Add / Bulk Import / Sheet Pull
  if (method === 'POST' && pathname === '/api/items/import') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    const rows = Array.isArray(body.items) ? body.items : [];
    const append = body.append !== false;

    const seen = new Set();
    const sanitized = [];
    for (const raw of rows) {
      const itemCode = String(raw.itemCode || '').trim().toUpperCase();
      const itemName = String(raw.itemName || '').trim();
      if (!itemCode || !itemName) continue;
      if (seen.has(itemCode)) {
        return sendJson(res, 409, { error: `Duplicate Item Code in batch: ${itemCode}. Entire batch rejected.` });
      }
      seen.add(itemCode);
      const opening = Math.max(0, Number(raw.openingStock ?? raw.currentStock ?? 0) || 0);
      const current = Math.max(0, Number(raw.currentStock ?? opening) || 0);
      const minLevel = Math.max(0, Number(raw.minStockLevel ?? 0) || 0);
      sanitized.push({
        itemCode,
        itemName,
        category: String(raw.category || 'Consumable').trim(),
        unit: String(raw.unit || 'Nos').trim(),
        binLocation: String(raw.binLocation || 'Rack A1').trim(),
        openingStock: opening,
        currentStock: current,
        minStockLevel: minLevel,
        active: raw.active !== false,
        remarks: String(raw.remarks || '').trim()
      });
    }
    if (sanitized.length === 0) {
      return sendJson(res, 400, { error: 'No valid rows with Item Code and Item Name found.' });
    }

    if (append) {
      const conflict = db.items.find((e) => seen.has(e.itemCode.toUpperCase()));
      if (conflict) {
        return sendJson(res, 409, { error: `Item Code ${conflict.itemCode} already exists. No rows added.` });
      }
      db.items.push(...sanitized);
    } else {
      const openConflict = db.returnables.find((r) => r.status !== 'CLOSED' && !seen.has(r.itemCode.toUpperCase()));
      if (openConflict) {
        return sendJson(res, 409, { error: `Sheet pull would remove item ${openConflict.itemCode} which has an open returnable issue (${openConflict.slipNo}).` });
      }
      db.items = sanitized;
    }

    appendAudit(db, user, 'ITEM_MASTER_UPDATED', 'ITEM_MASTER', `${append ? 'Added' : 'Synced from Sheet'} ${sanitized.length} item(s).`);
    saveDatabase(db);
    const dualSync = await pushDualSyncToSheet(db, 'ITEM_MASTER_UPDATE');
    return sendJson(res, 200, { ok: true, count: sanitized.length, totalItems: db.items.length, dualSync, syncMeta: db.syncMeta });
  }

  // Physical Stock Audit & Variance Reconciliation
  if (method === 'POST' && pathname === '/api/audits/reconcile') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    const itemCode = String(body.itemCode || '').trim().toUpperCase();
    const physicalQty = Number(body.physicalQty);
    const applyAdjustment = Boolean(body.applyAdjustment);
    const reason = String(body.reason || 'Physical stock count verification').trim();

    if (!itemCode) return sendJson(res, 400, { error: 'Item Code is required.' });
    if (!Number.isFinite(physicalQty) || physicalQty < 0) {
      return sendJson(res, 400, { error: 'Physical quantity must be zero or greater.' });
    }
    const item = db.items.find((i) => i.itemCode === itemCode);
    if (!item) return sendJson(res, 404, { error: `Item ${itemCode} not found.` });

    const systemQty = Number(item.currentStock || 0);
    const variance = Number((physicalQty - systemQty).toFixed(3));
    const auditId = nextCode(db, 'aud', 'AUD');
    const nowIso = new Date().toISOString();

    const auditRecord = {
      id: auditId,
      auditDate: nowIso,
      itemCode: item.itemCode,
      itemName: item.itemName,
      systemQty,
      physicalQty,
      variance,
      adjustmentApplied: applyAdjustment && variance !== 0,
      reason,
      auditedBy: user.name,
      status: variance === 0 ? 'MATCHED' : (applyAdjustment ? 'ADJUSTED' : 'VARIANCE_LOGGED')
    };
    db.stockAudits.unshift(auditRecord);

    if (applyAdjustment && variance !== 0) {
      item.currentStock = physicalQty;
      db.transactions.unshift({
        id: auditId,
        localTxId: crypto.randomUUID(),
        type: 'AUDIT_ADJ',
        itemCode: item.itemCode,
        itemName: item.itemName,
        qty: variance,
        unit: item.unit,
        balanceAfter: physicalQty,
        counterparty: user.name,
        referenceCode: auditId,
        department: db.config.storeLocation,
        slipNo: auditId,
        timestamp: nowIso,
        operatorName: user.name,
        syncStatus: 'PENDING_SYNC',
        remarks: `Audit adjustment: ${reason}`
      });
    }

    appendAudit(
      db,
      user,
      'STOCK_AUDIT',
      auditId,
      `Audited ${item.itemCode}: System=${systemQty}, Physical=${physicalQty}, Variance=${variance}. Adjusted=${auditRecord.adjustmentApplied}.`
    );
    recomputePendingCount(db);
    saveDatabase(db);
    const dualSync = await pushDualSyncToSheet(db, 'STOCK_AUDIT');
    return sendJson(res, 200, { ok: true, audit: auditRecord, dualSync, syncMeta: db.syncMeta });
  }

  // Test & Save Apps Script Connection
  if (method === 'POST' && pathname === '/api/sync/test-apps-script') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    const appsScriptUrl = String(body.appsScriptUrl || '').trim();
    if (!appsScriptUrl.startsWith('https://script.google.com/')) {
      return sendJson(res, 400, { error: 'URL must start with https://script.google.com/' });
    }
    const sep = appsScriptUrl.includes('?') ? '&' : '?';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const r = await fetch(`${appsScriptUrl}${sep}action=health`, { redirect: 'follow', signal: controller.signal });
      clearTimeout(timer);
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || 'Apps Script health check failed.');
      db.config.appsScriptUrl = appsScriptUrl;
      if (data.spreadsheetId) db.config.spreadsheetId = data.spreadsheetId;
      if (data.spreadsheetUrl) db.config.spreadsheetUrl = data.spreadsheetUrl;
      appendAudit(db, user, 'APPS_SCRIPT_CONNECTED', data.spreadsheetId || 'APPS_SCRIPT', 'Connected & verified Google Apps Script Dual-Sync backend.');
      saveDatabase(db);
      return sendJson(res, 200, { ok: true, health: data, config: db.config });
    } catch (err) {
      return sendJson(res, 502, { error: `Apps Script connection failed: ${err.message}` });
    }
  }

  // Hydrate / Restore from Google Sheet
  if (method === 'POST' && pathname === '/api/sync/hydrate') {
    if (!requireAdmin()) return;
    const result = await hydrateFromAppsScript(db);
    if (!result.ok) return sendJson(res, 502, result);
    appendAudit(db, user, 'SHEET_HYDRATED', db.config.spreadsheetId || 'SHEET', `Hydrated ${result.items} items and ${result.transactions} transactions from Google Sheet.`);
    saveDatabase(db);
    return sendJson(res, 200, result);
  }

  // Admin Config
  if (method === 'PUT' && pathname === '/api/admin/config') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    if (body.storeLocation !== undefined) db.config.storeLocation = String(body.storeLocation).trim() || 'Main Store 01';
    if (body.projectCode !== undefined) db.config.projectCode = String(body.projectCode).trim().toUpperCase() || 'JTRWF';
    if (body.overdueReturnHours !== undefined) db.config.overdueReturnHours = Math.max(1, Number(body.overdueReturnHours) || 24);
    if (body.mandatoryDualSync !== undefined) db.config.mandatoryDualSync = Boolean(body.mandatoryDualSync);
    if (body.googleClientId !== undefined) db.config.googleClientId = String(body.googleClientId).trim();
    if (body.spreadsheetId !== undefined) db.config.spreadsheetId = String(body.spreadsheetId).trim();
    if (body.spreadsheetUrl !== undefined) db.config.spreadsheetUrl = String(body.spreadsheetUrl).trim();
    if (body.evidenceFolderId !== undefined) db.config.evidenceFolderId = String(body.evidenceFolderId).trim();
    if (body.appsScriptUrl !== undefined) db.config.appsScriptUrl = String(body.appsScriptUrl).trim();
    recomputePendingCount(db);
    appendAudit(db, user, 'CONFIG_UPDATED', 'STORE_CONFIG', `Updated Store Portal configuration (${db.config.storeLocation}).`);
    saveDatabase(db);
    return sendJson(res, 200, { ok: true, config: db.config, syncMeta: db.syncMeta });
  }

  // Change Passcodes
  if (method === 'POST' && pathname === '/api/auth/change-passcodes') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    const adminPasscode = String(body.adminPasscode || '').trim();
    const keeperPasscode = String(body.keeperPasscode || '').trim();
    if (adminPasscode && adminPasscode.length < 4) return sendJson(res, 400, { error: 'Admin passcode must be at least 4 characters.' });
    if (keeperPasscode && keeperPasscode.length < 4) return sendJson(res, 400, { error: 'Store Keeper passcode must be at least 4 characters.' });
    if (adminPasscode && keeperPasscode && adminPasscode === keeperPasscode) {
      return sendJson(res, 400, { error: 'Admin and Store Keeper passcodes must be different.' });
    }
    if (adminPasscode) db.auth.adminHash = hashPasscode(adminPasscode);
    if (keeperPasscode) db.auth.keeperHash = hashPasscode(keeperPasscode);
    appendAudit(db, user, 'PASSCODES_UPDATED', 'AUTH', 'Updated portal role passcodes.');
    saveDatabase(db);
    return sendJson(res, 200, { ok: true });
  }

  // Backup & Restore
  if (method === 'GET' && pathname === '/api/admin/backup') {
    if (!requireAdmin()) return;
    const safeDb = { ...db };
    delete safeDb.sessionSecret;
    appendAudit(db, user, 'BACKUP_EXPORTED', db.databaseId, 'Downloaded JSON database backup.');
    saveDatabase(db);
    return sendJson(res, 200, safeDb);
  }

  if (method === 'POST' && pathname === '/api/admin/restore') {
    if (!requireAdmin()) return;
    const body = await readJsonBody(req);
    if (!body || !Array.isArray(body.items) || !Array.isArray(body.transactions)) {
      return sendJson(res, 400, { error: 'Invalid backup file format.' });
    }
    db.items = body.items;
    db.transactions = body.transactions;
    db.returnables = Array.isArray(body.returnables) ? body.returnables : [];
    db.stockAudits = Array.isArray(body.stockAudits) ? body.stockAudits : [];
    db.signOffs = Array.isArray(body.signOffs) ? body.signOffs : [];
    db.processedLocalTx = Array.isArray(body.processedLocalTx) ? body.processedLocalTx : [];
    if (body.counters) db.counters = { ...db.counters, ...body.counters };
    appendAudit(db, user, 'BACKUP_RESTORED', db.databaseId, `Restored backup (${db.items.length} items, ${db.transactions.length} transactions).`);
    recomputePendingCount(db);
    saveDatabase(db);
    const dualSync = await pushDualSyncToSheet(db, 'BACKUP_RESTORE');
    return sendJson(res, 200, { ok: true, items: db.items.length, transactions: db.transactions.length, dualSync });
  }

  // Apps Script Bundle Download
  if (method === 'GET' && pathname === '/api/admin/apps-script-bundle') {
    if (!requireAdmin()) return;
    const readSafe = (f) => {
      try {
        return fs.readFileSync(path.join(APPS_SCRIPT_DIR, f), 'utf8');
      } catch {
        return '';
      }
    };
    return sendJson(res, 200, {
      ok: true,
      codeGs: readSafe('Code.gs'),
      manifestJson: readSafe('appsscript.json'),
      deployMd: readSafe('DEPLOY.md')
    });
  }

  return sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
}

// ---------------------------------------------------------------------------
// Static File Server
// ---------------------------------------------------------------------------
function serveStatic(req, res, urlObj) {
  let relPath = decodeURIComponent(urlObj.pathname);
  if (relPath === '/') relPath = '/index.html';
  const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!safePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  const target = fs.existsSync(safePath) && fs.statSync(safePath).isFile()
    ? safePath
    : path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
  });
  fs.createReadStream(target).pipe(res);
}

// ---------------------------------------------------------------------------
// Startup + Optional Cold-Start Hydration from Google Sheet
// ---------------------------------------------------------------------------
async function startServer() {
  const db = loadDatabase();
  if (AUTO_HYDRATE && db.items.length === 0 && db.transactions.length === 0 && (db.config.appsScriptUrl || ENV_APPS_SCRIPT_URL)) {
    console.log('[Dual-Sync] Cold start with empty local DB; attempting auto-hydration from Google Sheet...');
    const res = await hydrateFromAppsScript(db);
    if (res.ok) {
      console.log(`[Dual-Sync] Auto-hydrated ${res.items} items and ${res.transactions} transactions from Google Sheet.`);
    } else {
      console.warn('[Dual-Sync] Auto-hydration skipped/failed:', res.error);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (urlObj.pathname.startsWith('/api/')) {
        await handleApi(req, res, urlObj);
      } else {
        serveStatic(req, res, urlObj);
      }
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`BALSONS JTRWF Store Portal listening on http://${HOST}:${PORT}`);
  });
}

startServer();
