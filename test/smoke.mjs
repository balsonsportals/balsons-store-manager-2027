import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 1. Start a local mock Google Apps Script server to verify Mandatory Dual Sync + Hydration
const sheetStore = { syncCalls: 0, lastPayload: null };
const mockAppsScript = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.searchParams.get('action') === 'health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, spreadsheetId: 'MOCK-SHEET-001', spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MOCK-SHEET-001' }));
  }
  if (req.method === 'GET' && url.searchParams.get('action') === 'getRegisters') {
    const p = sheetStore.lastPayload || {};
    const items = [
      ['Item Code', 'Item Name', 'Category', 'Unit', 'Bin Location', 'Opening Stock', 'Current Stock', 'Min Stock Level', 'Reorder Status', 'Active', 'Remarks'],
      ...(p.items || []).map((i) => [i.itemCode, i.itemName, i.category, i.unit, i.binLocation, i.openingStock, i.currentStock, i.minStockLevel, 'OK', 'YES', i.remarks])
    ];
    const transactions = [
      ['Tx ID', 'Local Tx ID', 'Type', 'Item Code', 'Item Name', 'Qty', 'Unit', 'Balance After', 'Recipient / Vendor', 'Emp Code / Ref', 'Department / Site', 'Slip No', 'Timestamp', 'Operator', 'Sync Status', 'Remarks'],
      ...(p.transactions || []).map((t) => [t.id, t.localTxId, t.type, t.itemCode, t.itemName, t.qty, t.unit, t.balanceAfter, t.counterparty, t.referenceCode, t.department, t.slipNo, t.timestamp, t.operatorName, 'SYNCED', t.remarks])
    ];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, spreadsheetId: 'MOCK-SHEET-001', items, transactions, returnables: [], stockAudits: [], auditHistory: [], signOffs: [], processedLocalTx: [] }));
  }
  if (req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      sheetStore.syncCalls++;
      sheetStore.lastPayload = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        spreadsheetId: 'MOCK-SHEET-001',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/MOCK-SHEET-001',
        syncedItems: (body.items || []).length,
        syncedTransactions: (body.transactions || []).length,
        syncedAt: new Date().toISOString()
      }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => mockAppsScript.listen(0, '127.0.0.1', r));
const mockPort = mockAppsScript.address().port;
const mockUrl = `http://127.0.0.1:${mockPort}/exec`;

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'balsons-store-smoke-'));
const serverPort = 3456;
const baseUrl = `http://127.0.0.1:${serverPort}`;

const proc = spawn(process.execPath, [path.join(rootDir, 'server.mjs')], {
  env: {
    ...process.env,
    PORT: String(serverPort),
    HOST: '127.0.0.1',
    DATA_DIR: tempDataDir,
    APPS_SCRIPT_URL: mockUrl,
    AUTO_HYDRATE_FROM_SHEET: 'false'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

async function waitHealthy() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not become healthy');
}

async function reqJson(p, opts = {}, token = '') {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${p}`, {
    ...opts,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

try {
  const health = await waitHealthy();
  assert.equal(health.app, 'BALSONS-STORE-01');
  console.log('✓ Health check passed');

  // Bootstrap Admin + Store Keeper
  const boot = await reqJson('/api/auth/bootstrap', {
    method: 'POST',
    body: { adminPasscode: 'admin123', keeperPasscode: 'keep123', adminName: 'A. Patil', keeperName: 'R. Shinde' }
  });
  assert.equal(boot.status, 200);
  const adminToken = boot.data.token;

  const keeperLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { role: 'STORE_KEEPER', passcode: 'keep123' }
  });
  assert.equal(keeperLogin.status, 200);
  const keeperToken = keeperLogin.data.token;
  console.log('✓ Bootstrap & 2-role login passed');

  // Role restriction check
  const forbidden = await reqJson('/api/items/import', {
    method: 'POST',
    body: { items: [{ itemCode: 'X1', itemName: 'Blocked' }] }
  }, keeperToken);
  assert.equal(forbidden.status, 403);
  console.log('✓ Store Keeper role restriction passed');

  // Import items + duplicate blocking
  const imp = await reqJson('/api/items/import', {
    method: 'POST',
    body: {
      items: [
        { itemCode: 'TOOL-01', itemName: 'Bosch Angle Grinder', category: 'Returnable Tool', unit: 'Nos', binLocation: 'Rack B1', openingStock: 5, minStockLevel: 2 },
        { itemCode: 'CONS-01', itemName: 'Welding Rod 3.15mm', category: 'Consumable', unit: 'Box', binLocation: 'Rack A1', openingStock: 10, minStockLevel: 4 }
      ],
      append: true
    }
  }, adminToken);
  assert.equal(imp.status, 200);
  assert.equal(imp.data.dualSync.ok, true);

  const dup = await reqJson('/api/items/import', {
    method: 'POST',
    body: { items: [{ itemCode: 'TOOL-01', itemName: 'Duplicate' }], append: true }
  }, adminToken);
  assert.equal(dup.status, 409);
  console.log('✓ Item Master import, duplicate blocking, and auto dual-sync passed');

  // GRN Inward
  const grn = await reqJson('/api/transactions/grn', {
    method: 'POST',
    body: { itemCode: 'CONS-01', qty: 5, vendor: 'Pune Industrial Supplies', challanRef: 'INV-901' }
  }, keeperToken);
  assert.equal(grn.status, 200);
  assert.equal(grn.data.transaction.balanceAfter, 15);
  assert.equal(grn.data.dualSync.ok, true);
  console.log('✓ GRN Inward + Dual Sync passed');

  // Material Issue (Returnable Tool) + Over-issue block
  const over = await reqJson('/api/transactions/issue', {
    method: 'POST',
    body: { itemCode: 'TOOL-01', qty: 99, issuedTo: 'Vikram', isReturnable: true }
  }, keeperToken);
  assert.equal(over.status, 409);

  const issue = await reqJson('/api/transactions/issue', {
    method: 'POST',
    body: { itemCode: 'TOOL-01', qty: 2, issuedTo: 'Vikram Deshmukh', empCode: 'EMP-22', department: 'Fabrication', isReturnable: true }
  }, keeperToken);
  assert.equal(issue.status, 200);
  assert.equal(issue.data.transaction.balanceAfter, 3);
  const misSlip = issue.data.transaction.slipNo;
  console.log('✓ Material Issue + Over-issue protection passed');

  // Material Return (partial + full)
  const ret1 = await reqJson('/api/transactions/return', {
    method: 'POST',
    body: { issueSlipNo: misSlip, qty: 1, condition: 'GOOD', remarks: 'Working fine' }
  }, keeperToken);
  assert.equal(ret1.status, 200);
  assert.equal(ret1.data.returnable.status, 'PARTIAL');
  assert.equal(ret1.data.transaction.balanceAfter, 4);

  const ret2 = await reqJson('/api/transactions/return', {
    method: 'POST',
    body: { issueSlipNo: misSlip, qty: 1, condition: 'DAMAGED', remarks: 'Switch broken' }
  }, keeperToken);
  assert.equal(ret2.status, 200);
  assert.equal(ret2.data.returnable.status, 'CLOSED');
  assert.equal(ret2.data.transaction.balanceAfter, 4); // DAMAGED does not restore usable stock
  console.log('✓ Returnable partial/full return & condition handling passed');

  // Offline Queue Idempotent Replay
  const txId = 'offline-tx-unique-123';
  const replay1 = await reqJson('/api/sync/offline-replay', {
    method: 'POST',
    body: { queue: [{ op: 'ISSUE', payload: { localTxId: txId, itemCode: 'CONS-01', qty: 3, issuedTo: 'Suresh' } }] }
  }, keeperToken);
  assert.equal(replay1.status, 200);
  assert.equal(replay1.data.results[0].transaction.balanceAfter, 12);

  const replay2 = await reqJson('/api/sync/offline-replay', {
    method: 'POST',
    body: { queue: [{ op: 'ISSUE', payload: { localTxId: txId, itemCode: 'CONS-01', qty: 3, issuedTo: 'Suresh' } }] }
  }, keeperToken);
  assert.equal(replay2.data.results[0].duplicate, true);
  console.log('✓ Offline queue idempotent replay passed');

  // Physical Stock Audit & Variance Reconciliation
  const audit = await reqJson('/api/audits/reconcile', {
    method: 'POST',
    body: { itemCode: 'CONS-01', physicalQty: 11, applyAdjustment: true, reason: '1 box damaged in rain' }
  }, adminToken);
  assert.equal(audit.status, 200);
  assert.equal(audit.data.audit.variance, -1);
  console.log('✓ Physical Stock Audit & variance adjustment passed');

  // Verify mock Google Sheet received mandatory dual-sync pushes
  assert.ok(sheetStore.syncCalls >= 6, `Expected >=6 dual sync pushes, got ${sheetStore.syncCalls}`);
  assert.equal(sheetStore.lastPayload.items.length, 2);
  console.log(`✓ Mandatory Dual Sync verified (${sheetStore.syncCalls} live Google Sheet writes recorded)`);

  // Verify Hydrate from Google Sheet
  const hyd = await reqJson('/api/sync/hydrate', { method: 'POST' }, adminToken);
  assert.equal(hyd.status, 200);
  assert.equal(hyd.data.items, 2);
  console.log('✓ Google Sheet hydration / restore passed');

  console.log('\nALL SMOKE TESTS PASSED SUCCESSFULLY!');
} finally {
  proc.kill('SIGTERM');
  mockAppsScript.close();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
