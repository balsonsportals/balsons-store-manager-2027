const LOGO_URL = '/assets/BALSONS_LOGO_MAIN_NEW_f02a4fd0.png';
const TOKEN_KEY = 'balsons_store_token';

const state = {
  authStatus: null,
  token: localStorage.getItem(TOKEN_KEY) || '',
  portal: null,
  tab: 'dashboard',
  itemSearch: '',
  itemCategory: 'ALL',
  slipFilter: 'ALL',
  selectedSlipId: null,
  returnModalSlip: null,
  googleAccessToken: '',
  appsScriptBundle: null,
  toast: null
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  });
}

function showToast(msg, kind = 'ok') {
  state.toast = { msg, kind };
  renderToast();
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => {
    state.toast = null;
    renderToast();
  }, 4500);
}

function renderToast() {
  let el = document.getElementById('toast-box');
  if (!state.toast) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast-box';
    document.body.appendChild(el);
  }
  el.className = `toast ${state.toast.kind}`;
  el.textContent = state.toast.msg;
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/auth/login') {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    state.portal = null;
    render();
    throw new Error(data.error || 'Session expired. Sign in again.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Offline Browser Queue (isolated per databaseId)
// ---------------------------------------------------------------------------
function queueKey() {
  return `balsons_store_offline_queue_${state.portal?.databaseId || 'default'}`;
}
function getOfflineQueue() {
  try {
    return JSON.parse(localStorage.getItem(queueKey()) || '[]');
  } catch {
    return [];
  }
}
function saveOfflineQueue(q) {
  localStorage.setItem(queueKey(), JSON.stringify(q));
}
function enqueueOffline(op, payload) {
  const q = getOfflineQueue();
  q.push({ op, payload: { ...payload, localTxId: payload.localTxId || crypto.randomUUID(), timestamp: new Date().toISOString() } });
  saveOfflineQueue(q);
}

async function replayOfflineQueue() {
  const q = getOfflineQueue();
  if (q.length === 0) return;
  try {
    const res = await api('/api/sync/offline-replay', { method: 'POST', body: { queue: q } });
    const failed = [];
    q.forEach((entry, idx) => {
      if (!res.results?.[idx]?.ok) failed.push(entry);
    });
    saveOfflineQueue(failed);
    await refreshPortal();
    showToast(`Replayed ${q.length - failed.length} offline transaction(s).`, failed.length ? 'warn' : 'ok');
  } catch (err) {
    showToast(`Offline replay failed: ${err.message}`, 'err');
  }
}

window.addEventListener('online', () => {
  if (state.token && getOfflineQueue().length > 0) {
    replayOfflineQueue();
  }
});

// ---------------------------------------------------------------------------
// Direct Google Sheets OAuth 2.0 (Browser GIS — same BALSONS Client ID)
// ---------------------------------------------------------------------------
function requestGoogleToken() {
  return new Promise((resolve, reject) => {
    const clientId = state.portal?.config?.googleClientId;
    if (!clientId) return reject(new Error('Google Client ID is not configured.'));
    if (!window.google?.accounts?.oauth2) {
      return reject(new Error('Google Identity Services script not loaded yet. Check internet connection.'));
    }
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file',
      callback: (resp) => {
        if (resp.error) return reject(new Error(resp.error));
        state.googleAccessToken = resp.access_token;
        resolve(resp.access_token);
      }
    });
    client.requestAccessToken({ prompt: state.googleAccessToken ? '' : 'consent' });
  });
}

async function gFetch(url, opts = {}) {
  const token = state.googleAccessToken || (await requestGoogleToken());
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Google API error (${res.status})`);
  return data;
}

const SHEET_TABS = [
  'Item_Master',
  'Stock_Transactions',
  'Returnable_Ledger',
  'Stock_Audits',
  'Audit_History',
  'SignOffs',
  'Processed_Local_Tx'
];

async function createNewGoogleStoreSheet() {
  try {
    const title = `BALSONS ${state.portal.config.projectCode} Store Registers (${state.portal.databaseId})`;
    const created = await gFetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      body: JSON.stringify({
        properties: { title },
        sheets: SHEET_TABS.map((t) => ({ properties: { title: t } }))
      })
    });
    const spreadsheetId = created.spreadsheetId;
    const spreadsheetUrl = created.spreadsheetUrl;
    await api('/api/admin/config', {
      method: 'PUT',
      body: { spreadsheetId, spreadsheetUrl }
    });
    await refreshPortal();
    await pushRegistersViaGoogleOAuth();
    showToast('Created new JTRWF Store Google Sheet & synced all registers!', 'ok');
  } catch (err) {
    showToast(`Google Sheet creation failed: ${err.message}`, 'err');
  }
}

async function pushRegistersViaGoogleOAuth() {
  const ssId = state.portal?.config?.spreadsheetId;
  if (!ssId) {
    showToast('Link or create a Google Sheet first.', 'warn');
    return;
  }
  try {
    const p = state.portal;
    const itemRows = [
      ['Item Code', 'Item Name', 'Category', 'Unit', 'Bin Location', 'Opening Stock', 'Current Stock', 'Min Stock Level', 'Reorder Status', 'Active', 'Remarks'],
      ...p.items.map((it) => {
        const cur = Number(it.currentStock || 0);
        const min = Number(it.minStockLevel || 0);
        const st = cur <= 0 ? 'OUT_OF_STOCK' : (cur <= min ? 'LOW_STOCK' : 'OK');
        return [it.itemCode, it.itemName, it.category, it.unit, it.binLocation, it.openingStock, cur, min, st, it.active === false ? 'NO' : 'YES', it.remarks || ''];
      })
    ];
    const txRows = [
      ['Tx ID', 'Local Tx ID', 'Type', 'Item Code', 'Item Name', 'Qty', 'Unit', 'Balance After', 'Recipient / Vendor', 'Emp Code / Ref', 'Department / Site', 'Slip No', 'Timestamp', 'Operator', 'Sync Status', 'Remarks'],
      ...p.transactions.map((t) => [t.id, t.localTxId, t.type, t.itemCode, t.itemName, t.qty, t.unit, t.balanceAfter, t.counterparty, t.referenceCode, t.department, t.slipNo, t.timestamp, t.operatorName, 'SYNCED', t.remarks || ''])
    ];
    const retRows = [
      ['Issue Slip No', 'Local Tx ID', 'Item Code', 'Item Name', 'Issued Qty', 'Returned Qty', 'Pending Qty', 'Issued To', 'Emp Code', 'Department', 'Issued At', 'Expected Return', 'Returned At', 'Condition', 'Status', 'Operator', 'Remarks'],
      ...p.returnables.map((r) => [r.slipNo, r.localTxId, r.itemCode, r.itemName, r.issuedQty, r.returnedQty, r.pendingQty, r.issuedTo, r.empCode, r.department, r.issuedAt, r.expectedReturnDate, r.returnedAt, r.condition, r.status, r.operatorName, r.remarks || ''])
    ];
    const audRows = [
      ['Audit ID', 'Audit Date', 'Item Code', 'Item Name', 'System Qty', 'Physical Qty', 'Variance', 'Adjustment Applied', 'Reason', 'Audited By', 'Status'],
      ...p.stockAudits.map((a) => [a.id, a.auditDate, a.itemCode, a.itemName, a.systemQty, a.physicalQty, a.variance, a.adjustmentApplied ? 'YES' : 'NO', a.reason, a.auditedBy, a.status])
    ];
    const logRows = [
      ['Audit ID', 'Timestamp', 'Actor', 'Role', 'Action', 'Target', 'Details'],
      ...p.auditLogs.map((a) => [a.id, a.timestamp, a.actorName, a.actorRole, a.action, a.targetId, a.details])
    ];
    const signRows = [
      ['Role', 'Signed By', 'Email', 'Signed At', 'Remarks'],
      ...p.signOffs.map((s) => [s.role, s.signedByName, s.signedByEmail, s.signedAt, s.remarks])
    ];

    const data = [
      { range: 'Item_Master!A1', values: itemRows },
      { range: 'Stock_Transactions!A1', values: txRows },
      { range: 'Returnable_Ledger!A1', values: retRows },
      { range: 'Stock_Audits!A1', values: audRows },
      { range: 'Audit_History!A1', values: logRows },
      { range: 'SignOffs!A1', values: signRows }
    ];

    await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${ssId}/values:batchClear`, {
      method: 'POST',
      body: JSON.stringify({ ranges: SHEET_TABS.slice(0, 6) })
    });
    await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${ssId}/values:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data })
    });

    await api('/api/sync/push', {
      method: 'POST',
      body: { mode: 'DIRECT_OAUTH', spreadsheetId: ssId, spreadsheetUrl: p.config.spreadsheetUrl }
    });
    await refreshPortal();
    showToast('Direct Google Sheets Dual Sync completed!', 'ok');
  } catch (err) {
    showToast(`Direct OAuth sync failed: ${err.message}`, 'err');
  }
}

async function pullItemMasterViaGoogleOAuth() {
  const ssId = state.portal?.config?.spreadsheetId;
  if (!ssId) return showToast('Link a Google Sheet first.', 'warn');
  try {
    const resp = await gFetch(`https://sheets.googleapis.com/v4/spreadsheets/${ssId}/values/Item_Master!A1:K2000`);
    const rows = resp.values || [];
    if (rows.length < 2) return showToast('Item_Master sheet has no data rows.', 'warn');
    const items = rows.slice(1).map((r) => ({
      itemCode: r[0],
      itemName: r[1],
      category: r[2] || 'Consumable',
      unit: r[3] || 'Nos',
      binLocation: r[4] || '',
      openingStock: Number(r[5] || 0),
      currentStock: Number(r[6] ?? r[5] ?? 0),
      minStockLevel: Number(r[7] || 0),
      active: String(r[9] || 'YES').toUpperCase() !== 'NO',
      remarks: r[10] || ''
    })).filter((it) => it.itemCode && it.itemName);

    await api('/api/items/import', { method: 'POST', body: { items, append: false } });
    await refreshPortal();
    showToast(`Pulled ${items.length} items from Google Sheet Item_Master.`, 'ok');
  } catch (err) {
    showToast(`Pull from Google Sheet failed: ${err.message}`, 'err');
  }
}

// ---------------------------------------------------------------------------
// Data Loading
// ---------------------------------------------------------------------------
async function init() {
  try {
    state.authStatus = await api('/api/auth/status');
    if (state.token && state.authStatus.bootstrapped) {
      await refreshPortal();
    }
  } catch (err) {
    console.error(err);
  }
  render();
}

async function refreshPortal() {
  state.portal = await api('/api/portal/state');
  render();
}

// ---------------------------------------------------------------------------
// CSV Export
// ---------------------------------------------------------------------------
async function exportCsv(filename, reportName, headers, rows) {
  const escapeCsv = (val) => {
    const s = String(val ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers.map(escapeCsv).join(','), ...rows.map((r) => r.map(escapeCsv).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
  await api('/api/audit/report-export', { method: 'POST', body: { reportName, format: 'CSV' } }).catch(() => {});
  showToast(`Exported ${filename}`, 'ok');
}

// ---------------------------------------------------------------------------
// Printable Slip Generator (GRN / MIS / RET)
// ---------------------------------------------------------------------------
function buildSlipHtml(tx) {
  const p = state.portal;
  const titleMap = {
    INWARD_GRN: 'GOODS RECEIPT NOTE (GRN)',
    ISSUE: tx.isReturnable ? 'RETURNABLE MATERIAL ISSUE SLIP' : 'MATERIAL ISSUE SLIP (MIS)',
    RETURN: 'MATERIAL RETURN SLIP (RET)',
    AUDIT_ADJ: 'STOCK AUDIT ADJUSTMENT VOUCHER'
  };
  const labelParty = tx.type === 'INWARD_GRN' ? 'Vendor / Source' : 'Recipient / Employee';
  return `
    <div class="slip-box">
      <div class="slip-head">
        <div style="display:flex;align-items:center;gap:12px;">
          <img src="${LOGO_URL}" alt="BALSONS" />
          <div>
            <div style="font-size:17px;font-weight:800;color:#0f2744;">BALSONS ${esc(p.config.projectCode)} STORE</div>
            <div style="font-size:12px;color:#475569;">${esc(p.config.storeLocation)} | DB: ${esc(p.databaseId)}</div>
          </div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:14px;font-weight:800;color:#0f2744;">${titleMap[tx.type] || 'STORE VOUCHER'}</div>
          <div style="font-size:13px;font-weight:700;color:#0284c7;">Slip No: ${esc(tx.slipNo)}</div>
        </div>
      </div>
      <div class="slip-meta">
        <div><strong>Date &amp; Time:</strong> ${esc(fmtDate(tx.timestamp))}</div>
        <div><strong>Dual-Sync Status:</strong> ${esc(tx.syncStatus)}</div>
        <div><strong>${labelParty}:</strong> ${esc(tx.counterparty || '—')}</div>
        <div><strong>Ref / Emp Code:</strong> ${esc(tx.referenceCode || '—')}</div>
        <div><strong>Department / Site:</strong> ${esc(tx.department || '—')}</div>
        <div><strong>Recorded By:</strong> ${esc(tx.operatorName || '—')}</div>
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px;">
        <thead>
          <tr>
            <th style="border:1px solid #cbd5e1;">Item Code</th>
            <th style="border:1px solid #cbd5e1;">Item Description</th>
            <th style="border:1px solid #cbd5e1;text-align:right;">Quantity</th>
            <th style="border:1px solid #cbd5e1;">Unit</th>
            <th style="border:1px solid #cbd5e1;text-align:right;">Balance After</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="border:1px solid #cbd5e1;font-weight:700;">${esc(tx.itemCode)}</td>
            <td style="border:1px solid #cbd5e1;">${esc(tx.itemName)}</td>
            <td style="border:1px solid #cbd5e1;text-align:right;font-weight:700;">${esc(tx.qty)}</td>
            <td style="border:1px solid #cbd5e1;">${esc(tx.unit)}</td>
            <td style="border:1px solid #cbd5e1;text-align:right;">${esc(tx.balanceAfter)}</td>
          </tr>
        </tbody>
      </table>
      <div style="font-size:12.5px;margin-bottom:8px;"><strong>Remarks:</strong> ${esc(tx.remarks || 'None')}</div>
      <div class="sig-grid">
        <div><div class="sig-line">Store Keeper (${esc(tx.operatorName)})</div></div>
        <div><div class="sig-line">${tx.type === 'INWARD_GRN' ? 'Supplier / Delivery Rep' : 'Receiver Signature'}</div></div>
        <div><div class="sig-line">Store Admin / Verified By</div></div>
      </div>
    </div>
  `;
}

function printSlip(txId) {
  const tx = state.portal.transactions.find((t) => t.id === txId);
  if (!tx) return;
  document.getElementById('print-area').innerHTML = buildSlipHtml(tx);
  window.print();
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function renderAuth() {
  const st = state.authStatus || { bootstrapped: false };
  if (!st.bootstrapped) {
    return `
      <div class="auth-wrap">
        <div class="auth-card">
          <div class="auth-brand">
            <img src="${LOGO_URL}" alt="BALSONS" />
            <div>
              <h1>BALSONS JTRWF Store Portal</h1>
              <p>First-Time Setup • Mandatory Dual-Sync Architecture</p>
            </div>
          </div>
          <p style="font-size:13px;color:var(--muted);margin-top:0;">
            Set separate passcodes for <strong>Admin</strong> and <strong>Store Keeper</strong>. Passcodes are hashed locally and never stored in plain text.
          </p>
          <form id="bootstrap-form" class="form-grid" style="grid-template-columns:1fr;">
            <div class="field">
              <label>Admin Display Name</label>
              <input name="adminName" value="Store Admin" required />
            </div>
            <div class="field">
              <label>Admin Passcode (min 4 chars)</label>
              <input type="password" name="adminPasscode" required minlength="4" placeholder="Enter Admin passcode" />
            </div>
            <div class="field">
              <label>Store Keeper Display Name</label>
              <input name="keeperName" value="Store Keeper" required />
            </div>
            <div class="field">
              <label>Store Keeper Passcode (must differ from Admin)</label>
              <input type="password" name="keeperPasscode" required minlength="4" placeholder="Enter Store Keeper passcode" />
            </div>
            <button type="submit" class="btn btn-primary" style="width:100%;margin-top:6px;">Initialize Store Portal</button>
          </form>
        </div>
      </div>
    `;
  }

  return `
    <div class="auth-wrap">
      <div class="auth-card">
        <div class="auth-brand">
          <img src="${LOGO_URL}" alt="BALSONS" />
          <div>
            <h1>BALSONS ${esc(st.projectCode || 'JTRWF')} Store Portal</h1>
            <p>${esc(st.storeLocation || 'Main Store 01')} • DB: ${esc(st.databaseId || '')}</p>
          </div>
        </div>
        <form id="login-form" class="form-grid" style="grid-template-columns:1fr;">
          <div class="field">
            <label>Portal Role</label>
            <select name="role">
              <option value="ADMIN">Admin (Full Control &amp; Dual Sync)</option>
              <option value="STORE_KEEPER">Store Keeper (Issue, Return &amp; GRN)</option>
            </select>
          </div>
          <div class="field">
            <label>Operator Name (optional)</label>
            <input name="operatorName" placeholder="e.g., Rajesh Kulkarni" />
          </div>
          <div class="field">
            <label>Passcode</label>
            <input type="password" name="passcode" required placeholder="Enter role passcode" />
          </div>
          <button type="submit" class="btn btn-primary" style="width:100%;margin-top:6px;">Sign In to Store Portal</button>
        </form>
      </div>
    </div>
  `;
}

function renderDashboard() {
  const p = state.portal;
  const s = p.stats;
  const lowItems = p.items.filter((it) => it.active !== false && Number(it.currentStock) <= Number(it.minStockLevel));
  const openRet = p.returnables.filter((r) => r.status !== 'CLOSED');

  return `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Total Active SKUs</div>
        <div class="kpi-value">${s.totalSkus}</div>
        <div class="kpi-sub">${esc(p.config.storeLocation)}</div>
      </div>
      <div class="kpi-card ${s.lowStockCount + s.outOfStockCount > 0 ? 'danger' : 'ok'}">
        <div class="kpi-label">Low / Out of Stock</div>
        <div class="kpi-value">${s.lowStockCount + s.outOfStockCount}</div>
        <div class="kpi-sub">${s.outOfStockCount} out of stock • ${s.lowStockCount} below min</div>
      </div>
      <div class="kpi-card ${s.overdueReturnables > 0 ? 'warn' : ''}">
        <div class="kpi-label">Open Returnables</div>
        <div class="kpi-value">${s.openReturnables}</div>
        <div class="kpi-sub">${s.overdueReturnables} overdue (&gt;${p.config.overdueReturnHours}h)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Today's Movements</div>
        <div class="kpi-value">${s.todayIssues + s.todayReceipts}</div>
        <div class="kpi-sub">${s.todayIssues} issued • ${s.todayReceipts} GRN received</div>
      </div>
      <div class="kpi-card ${p.syncMeta.lastSyncStatus === 'SYNCED' ? 'ok' : (p.syncMeta.lastSyncStatus === 'PENDING_SYNC' ? 'warn' : 'danger')}">
        <div class="kpi-label">Dual-Sync Status</div>
        <div class="kpi-value" style="font-size:18px;margin-top:10px;">${esc(p.syncMeta.lastSyncStatus)}</div>
        <div class="kpi-sub">${p.syncMeta.pendingCount} pending • ${p.syncMeta.lastSyncedAt ? fmtDate(p.syncMeta.lastSyncedAt) : 'Not synced yet'}</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Low Stock &amp; Reorder Alerts</h3>
            <p class="card-sub">Items at or below minimum stock level</p>
          </div>
          <button class="btn btn-outline btn-sm" data-nav="items">Open Item Master</button>
        </div>
        ${lowItems.length === 0 ? '<p style="color:var(--green);font-size:13px;">All active items are above minimum stock levels.</p>' : `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Code</th><th>Item</th><th>Bin</th><th class="num">Stock</th><th class="num">Min</th><th>Status</th></tr></thead>
              <tbody>
                ${lowItems.slice(0, 10).map((it) => `
                  <tr>
                    <td><strong>${esc(it.itemCode)}</strong></td>
                    <td>${esc(it.itemName)}</td>
                    <td>${esc(it.binLocation)}</td>
                    <td class="num"><strong>${esc(it.currentStock)}</strong> ${esc(it.unit)}</td>
                    <td class="num">${esc(it.minStockLevel)}</td>
                    <td><span class="badge ${Number(it.currentStock) <= 0 ? 'badge-red' : 'badge-amber'}">${Number(it.currentStock) <= 0 ? 'OUT OF STOCK' : 'LOW STOCK'}</span></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Open Returnable Tools &amp; Equipment</h3>
            <p class="card-sub">Pending return to store</p>
          </div>
          <button class="btn btn-outline btn-sm" data-nav="issue">Manage Returns</button>
        </div>
        ${openRet.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No open returnable tools currently issued.</p>' : `
          <div class="table-wrap">
            <table>
              <thead><tr><th>Slip</th><th>Item</th><th>Issued To</th><th class="num">Pending</th><th>Due</th></tr></thead>
              <tbody>
                ${openRet.slice(0, 10).map((r) => `
                  <tr>
                    <td><strong>${esc(r.slipNo)}</strong></td>
                    <td>${esc(r.itemName)}</td>
                    <td>${esc(r.issuedTo)} ${r.empCode ? `(${esc(r.empCode)})` : ''}</td>
                    <td class="num"><strong>${esc(r.pendingQty)}</strong></td>
                    <td>${esc(r.expectedReturnDate || 'Same shift')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Recent Store Transactions</h3>
          <p class="card-sub">Dual-recorded in Portal DB &amp; Google Sheets</p>
        </div>
        <button class="btn btn-outline btn-sm" id="btn-export-tx">Export CSV</button>
      </div>
      ${p.transactions.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No transactions recorded yet.</p>' : `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Slip No</th><th>Type</th><th>Item</th><th class="num">Qty</th><th class="num">Bal</th><th>Party</th><th>Time</th><th>Sync</th><th>Slip</th></tr></thead>
            <tbody>
              ${p.transactions.slice(0, 15).map((t) => `
                <tr>
                  <td><strong>${esc(t.slipNo)}</strong></td>
                  <td><span class="badge ${t.type === 'INWARD_GRN' ? 'badge-green' : t.type === 'ISSUE' ? 'badge-blue' : t.type === 'RETURN' ? 'badge-slate' : 'badge-amber'}">${esc(t.type)}</span></td>
                  <td>${esc(t.itemCode)} — ${esc(t.itemName)}</td>
                  <td class="num">${esc(t.qty)} ${esc(t.unit)}</td>
                  <td class="num">${esc(t.balanceAfter)}</td>
                  <td>${esc(t.counterparty)}</td>
                  <td>${esc(fmtDate(t.timestamp))}</td>
                  <td><span class="badge ${t.syncStatus === 'SYNCED' ? 'badge-green' : 'badge-amber'}">${esc(t.syncStatus)}</span></td>
                  <td><button class="btn btn-outline btn-sm" data-print-slip="${esc(t.id)}">Print</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>
  `;
}

function renderIssueReturn() {
  const p = state.portal;
  const openRet = p.returnables.filter((r) => r.status !== 'CLOSED');
  const closedRet = p.returnables.filter((r) => r.status === 'CLOSED').slice(0, 15);

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Issue Material / Returnable Tool</h3>
          <p class="card-sub">Deducts live stock, creates printable MIS slip, and dual-records to Google Sheets</p>
        </div>
      </div>
      ${p.items.length === 0 ? '<p style="color:var(--amber);font-size:13px;">Add items in <strong>Item Master &amp; GRN</strong> first before issuing materials.</p>' : `
        <form id="issue-form" class="form-grid">
          <div class="field">
            <label>Select Item *</label>
            <select name="itemCode" required>
              <option value="">-- Choose Item --</option>
              ${p.items.filter((i) => i.active !== false).map((it) => `
                <option value="${esc(it.itemCode)}">${esc(it.itemCode)} — ${esc(it.itemName)} (Avail: ${it.currentStock} ${esc(it.unit)})</option>
              `).join('')}
            </select>
          </div>
          <div class="field">
            <label>Quantity *</label>
            <input type="number" step="any" min="0.001" name="qty" required placeholder="e.g., 2" />
          </div>
          <div class="field">
            <label>Issued To (Name) *</label>
            <input name="issuedTo" required placeholder="Employee / Contractor name" />
          </div>
          <div class="field">
            <label>Emp Code / Gate ID</label>
            <input name="empCode" placeholder="e.g., EMP-104" />
          </div>
          <div class="field">
            <label>Department / Site</label>
            <input name="department" placeholder="e.g., Fabrication / JTRWF" />
          </div>
          <div class="field">
            <label>Expected Return Date (if returnable)</label>
            <input type="date" name="expectedReturnDate" />
          </div>
          <div class="field">
            <label>Returnable Tracking</label>
            <label class="checkbox-row"><input type="checkbox" name="isReturnable" /> Track in Returnable Tools Ledger</label>
          </div>
          <div class="field">
            <label>Remarks</label>
            <input name="remarks" placeholder="Work order / job reference" />
          </div>
          <div class="field full">
            <div class="btn-row">
              <button type="submit" class="btn btn-primary">Record Material Issue &amp; Dual Sync</button>
            </div>
          </div>
        </form>
      `}
    </div>

    ${state.returnModalSlip ? renderReturnBox(state.returnModalSlip) : ''}

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Returnable Tools &amp; Equipment Register (${openRet.length} Open)</h3>
          <p class="card-sub">Record partial or full returns and inspect returned condition</p>
        </div>
      </div>
      ${p.returnables.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No returnable issues logged yet.</p>' : `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Issue Slip</th><th>Item</th><th>Issued To</th><th class="num">Issued</th><th class="num">Returned</th><th class="num">Pending</th><th>Due Date</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>
              ${[...openRet, ...closedRet].map((r) => `
                <tr>
                  <td><strong>${esc(r.slipNo)}</strong></td>
                  <td>${esc(r.itemCode)} — ${esc(r.itemName)}</td>
                  <td>${esc(r.issuedTo)} ${r.empCode ? `(${esc(r.empCode)})` : ''}</td>
                  <td class="num">${esc(r.issuedQty)}</td>
                  <td class="num">${esc(r.returnedQty)}</td>
                  <td class="num"><strong>${esc(r.pendingQty)}</strong></td>
                  <td>${esc(r.expectedReturnDate || '—')}</td>
                  <td><span class="badge ${r.status === 'CLOSED' ? 'badge-green' : r.status === 'PARTIAL' ? 'badge-amber' : 'badge-blue'}">${esc(r.status)}</span></td>
                  <td>
                    ${r.status !== 'CLOSED'
                      ? `<button class="btn btn-green btn-sm" data-open-return="${esc(r.slipNo)}">Record Return</button>`
                      : `<span style="font-size:12px;color:var(--muted);">${esc(r.condition)}</span>`}
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>
  `;
}

function renderReturnBox(slipNo) {
  const r = state.portal.returnables.find((x) => x.slipNo === slipNo);
  if (!r) return '';
  return `
    <div class="card" style="border:2px solid var(--green);background:#f0fdf4;">
      <div class="card-header">
        <div>
          <h3 class="card-title">Record Return for ${esc(r.slipNo)} — ${esc(r.itemName)}</h3>
          <p class="card-sub">Issued to ${esc(r.issuedTo)} • Pending Qty: <strong>${esc(r.pendingQty)} ${esc(r.unit || '')}</strong></p>
        </div>
        <button class="btn btn-outline btn-sm" id="btn-cancel-return">Cancel</button>
      </div>
      <form id="return-form" class="form-grid">
        <input type="hidden" name="issueSlipNo" value="${esc(r.slipNo)}" />
        <div class="field">
          <label>Return Quantity *</label>
          <input type="number" step="any" min="0.001" max="${esc(r.pendingQty)}" value="${esc(r.pendingQty)}" name="qty" required />
        </div>
        <div class="field">
          <label>Returned Condition *</label>
          <select name="condition">
            <option value="GOOD">GOOD (Restore to usable stock)</option>
            <option value="DAMAGED">DAMAGED (Close issue, do not restore usable stock)</option>
            <option value="LOST">LOST / SCRAPPED (Close issue, do not restore stock)</option>
          </select>
        </div>
        <div class="field">
          <label>Remarks</label>
          <input name="remarks" placeholder="Condition notes" />
        </div>
        <div class="field full">
          <div class="btn-row">
            <button type="submit" class="btn btn-green">Confirm Return &amp; Dual Sync</button>
          </div>
        </div>
      </form>
    </div>
  `;
}

function renderItemMaster() {
  const p = state.portal;
  const isAdmin = p.user.role === 'ADMIN';
  const q = state.itemSearch.trim().toLowerCase();
  const filtered = p.items.filter((it) => {
    if (state.itemCategory !== 'ALL' && it.category !== state.itemCategory) return false;
    if (!q) return true;
    return (
      it.itemCode.toLowerCase().includes(q) ||
      it.itemName.toLowerCase().includes(q) ||
      it.binLocation.toLowerCase().includes(q)
    );
  });

  return `
    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Stock Inward / GRN Receipt</h3>
            <p class="card-sub">Receive materials from vendors or sites &amp; generate GRN slip</p>
          </div>
        </div>
        ${p.items.length === 0 ? '<p style="color:var(--muted);font-size:13px;">Add at least one SKU to Item Master first.</p>' : `
          <form id="grn-form" class="form-grid">
            <div class="field">
              <label>Item *</label>
              <select name="itemCode" required>
                <option value="">-- Choose Item --</option>
                ${p.items.map((it) => `<option value="${esc(it.itemCode)}">${esc(it.itemCode)} — ${esc(it.itemName)} (${it.currentStock} ${esc(it.unit)})</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label>Received Qty *</label>
              <input type="number" step="any" min="0.001" name="qty" required />
            </div>
            <div class="field">
              <label>Vendor / Source *</label>
              <input name="vendor" required placeholder="Supplier or Site name" />
            </div>
            <div class="field">
              <label>Vendor Challan / Invoice No</label>
              <input name="challanRef" placeholder="e.g., INV-2026-884" />
            </div>
            <div class="field full">
              <label>Remarks</label>
              <input name="remarks" placeholder="Quality check / delivery notes" />
            </div>
            <div class="field full">
              <button type="submit" class="btn btn-green">Record GRN Inward &amp; Dual Sync</button>
            </div>
          </form>
        `}
      </div>

      ${isAdmin ? `
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Add Item to Master (Admin)</h3>
              <p class="card-sub">Register a new SKU with opening stock &amp; reorder threshold</p>
            </div>
          </div>
          <form id="add-item-form" class="form-grid">
            <div class="field">
              <label>Item Code (SKU) *</label>
              <input name="itemCode" required placeholder="e.g., TOOL-001" />
            </div>
            <div class="field">
              <label>Item Name *</label>
              <input name="itemName" required placeholder="e.g., Bosch Angle Grinder 4in" />
            </div>
            <div class="field">
              <label>Category</label>
              <select name="category">
                <option value="Consumable">Consumable</option>
                <option value="Returnable Tool">Returnable Tool</option>
                <option value="Equipment">Equipment</option>
                <option value="PPE">PPE</option>
                <option value="Spare Part">Spare Part</option>
              </select>
            </div>
            <div class="field">
              <label>Unit</label>
              <select name="unit">
                <option value="Nos">Nos</option>
                <option value="Kg">Kg</option>
                <option value="Mtr">Mtr</option>
                <option value="Box">Box</option>
                <option value="Set">Set</option>
                <option value="Ltr">Ltr</option>
              </select>
            </div>
            <div class="field">
              <label>Bin / Rack Location</label>
              <input name="binLocation" placeholder="e.g., Rack B-02" />
            </div>
            <div class="field">
              <label>Opening Stock</label>
              <input type="number" step="any" min="0" name="openingStock" value="0" />
            </div>
            <div class="field">
              <label>Min Stock Alert Level</label>
              <input type="number" step="any" min="0" name="minStockLevel" value="5" />
            </div>
            <div class="field">
              <label>Remarks</label>
              <input name="remarks" placeholder="Optional spec" />
            </div>
            <div class="field full">
              <button type="submit" class="btn btn-primary">Add Item &amp; Dual Sync</button>
            </div>
          </form>
        </div>
      ` : ''}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Item Master &amp; Live Stock Balance (${filtered.length} SKUs)</h3>
          <p class="card-sub">Search by code, name, or bin location</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input id="item-search" value="${esc(state.itemSearch)}" placeholder="Search SKU / name / bin..." style="width:210px;" />
          <select id="item-cat-filter">
            <option value="ALL" ${state.itemCategory === 'ALL' ? 'selected' : ''}>All Categories</option>
            <option value="Consumable" ${state.itemCategory === 'Consumable' ? 'selected' : ''}>Consumable</option>
            <option value="Returnable Tool" ${state.itemCategory === 'Returnable Tool' ? 'selected' : ''}>Returnable Tool</option>
            <option value="Equipment" ${state.itemCategory === 'Equipment' ? 'selected' : ''}>Equipment</option>
            <option value="PPE" ${state.itemCategory === 'PPE' ? 'selected' : ''}>PPE</option>
            <option value="Spare Part" ${state.itemCategory === 'Spare Part' ? 'selected' : ''}>Spare Part</option>
          </select>
          <button class="btn btn-outline btn-sm" id="btn-export-items">Export CSV</button>
        </div>
      </div>
      ${filtered.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No matching items found.</p>' : `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Item Code</th><th>Item Name</th><th>Category</th><th>Bin</th><th class="num">Opening</th><th class="num">Current Stock</th><th class="num">Min Level</th><th>Status</th></tr></thead>
            <tbody>
              ${filtered.map((it) => {
                const cur = Number(it.currentStock || 0);
                const min = Number(it.minStockLevel || 0);
                const st = cur <= 0 ? ['OUT OF STOCK', 'badge-red'] : cur <= min ? ['LOW STOCK', 'badge-amber'] : ['OK', 'badge-green'];
                return `
                  <tr>
                    <td><strong>${esc(it.itemCode)}</strong></td>
                    <td>${esc(it.itemName)}</td>
                    <td>${esc(it.category)}</td>
                    <td>${esc(it.binLocation)}</td>
                    <td class="num">${esc(it.openingStock)}</td>
                    <td class="num"><strong>${esc(cur)}</strong> ${esc(it.unit)}</td>
                    <td class="num">${esc(min)}</td>
                    <td><span class="badge ${st[1]}">${st[0]}</span></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>

    ${isAdmin ? `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Bulk Paste Items (Excel / Google Sheets TSV)</h3>
            <p class="card-sub">Paste tab-separated rows: Item Code, Item Name, Category, Unit, Bin Location, Opening Stock, Min Stock Level, Remarks. Duplicate codes reject the batch.</p>
          </div>
          <a class="btn btn-outline btn-sm" href="/Item_Master_Template.tsv" download>Download TSV Template</a>
        </div>
        <form id="bulk-import-form">
          <textarea name="tsv" placeholder="CONS-001	Welding Rod 3.15mm	Consumable	Box	Rack A1	25	5	E6013"></textarea>
          <div class="btn-row">
            <button type="submit" class="btn btn-primary">Import Batch &amp; Dual Sync</button>
          </div>
        </form>
      </div>
    ` : ''}
  `;
}

function renderSlips() {
  const p = state.portal;
  const list = p.transactions.filter((t) => state.slipFilter === 'ALL' || t.type === state.slipFilter);
  const selected = p.transactions.find((t) => t.id === state.selectedSlipId) || list[0] || null;

  return `
    <div class="grid-2" style="grid-template-columns: 1fr 1.25fr;">
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Store Slips Register</h3>
            <p class="card-sub">Select any GRN, Issue, or Return slip to preview &amp; print</p>
          </div>
          <select id="slip-filter">
            <option value="ALL" ${state.slipFilter === 'ALL' ? 'selected' : ''}>All Slips</option>
            <option value="INWARD_GRN" ${state.slipFilter === 'INWARD_GRN' ? 'selected' : ''}>GRN (Inward)</option>
            <option value="ISSUE" ${state.slipFilter === 'ISSUE' ? 'selected' : ''}>Material Issue (MIS)</option>
            <option value="RETURN" ${state.slipFilter === 'RETURN' ? 'selected' : ''}>Return Slip (RET)</option>
          </select>
        </div>
        ${list.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No slips available for this filter.</p>' : `
          <div class="table-wrap" style="max-height:520px;overflow-y:auto;">
            <table>
              <thead><tr><th>Slip No</th><th>Type</th><th>Item</th><th class="num">Qty</th><th>Party</th></tr></thead>
              <tbody>
                ${list.slice(0, 60).map((t) => `
                  <tr data-select-slip="${esc(t.id)}" style="cursor:pointer;${selected?.id === t.id ? 'background:#e0f2fe;' : ''}">
                    <td><strong>${esc(t.slipNo)}</strong></td>
                    <td>${esc(t.type)}</td>
                    <td>${esc(t.itemCode)}</td>
                    <td class="num">${esc(t.qty)}</td>
                    <td>${esc(t.counterparty)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Printable Slip Preview</h3>
            <p class="card-sub">BALSONS-branded voucher with signature blocks</p>
          </div>
          ${selected ? `<button class="btn btn-primary" data-print-slip="${esc(selected.id)}">Print / Save PDF</button>` : ''}
        </div>
        ${selected ? buildSlipHtml(selected) : '<p style="color:var(--muted);font-size:13px;">Record a GRN, Issue, or Return transaction to generate a printable slip.</p>'}
      </div>
    </div>
  `;
}

function renderAuditSignOff() {
  const p = state.portal;
  const isAdmin = p.user.role === 'ADMIN';

  return `
    <div class="grid-2">
      ${isAdmin ? `
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">Physical Stock Count &amp; Variance Audit</h3>
              <p class="card-sub">Reconcile physical count against system balance</p>
            </div>
          </div>
          ${p.items.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No items in master to audit.</p>' : `
            <form id="audit-form" class="form-grid">
              <div class="field full">
                <label>Item to Audit *</label>
                <select name="itemCode" required>
                  <option value="">-- Choose Item --</option>
                  ${p.items.map((it) => `<option value="${esc(it.itemCode)}">${esc(it.itemCode)} — ${esc(it.itemName)} (System: ${it.currentStock} ${esc(it.unit)})</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label>Physical Counted Qty *</label>
                <input type="number" step="any" min="0" name="physicalQty" required />
              </div>
              <div class="field">
                <label>Stock Adjustment</label>
                <label class="checkbox-row"><input type="checkbox" name="applyAdjustment" checked /> Update system stock to physical count</label>
              </div>
              <div class="field full">
                <label>Audit Reason / Remarks *</label>
                <input name="reason" required placeholder="e.g., Monthly physical stock verification" />
              </div>
              <div class="field full">
                <button type="submit" class="btn btn-primary">Record Audit &amp; Dual Sync</button>
              </div>
            </form>
          `}
        </div>
      ` : ''}

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">Digital Shift / Handover Sign-Off</h3>
            <p class="card-sub">Recorded for both Admin and Store Keeper roles</p>
          </div>
        </div>
        <form id="signoff-form" class="form-grid" style="grid-template-columns:1fr;">
          <div class="field">
            <label>Sign-Off Remarks (${esc(p.user.role)})</label>
            <input name="remarks" value="Verified store balances, returnables, and Google Sheet dual-sync." />
          </div>
          <div>
            <button type="submit" class="btn btn-green">Complete ${esc(p.user.role)} Sign-Off</button>
          </div>
        </form>
        <div style="margin-top:14px;">
          ${p.signOffs.length === 0 ? '<p style="font-size:12.5px;color:var(--muted);">No sign-offs recorded yet.</p>' : `
            <div class="table-wrap">
              <table>
                <thead><tr><th>Role</th><th>Signed By</th><th>Date</th><th>Remarks</th></tr></thead>
                <tbody>
                  ${p.signOffs.map((s) => `
                    <tr>
                      <td><strong>${esc(s.role)}</strong></td>
                      <td>${esc(s.signedByName)}</td>
                      <td>${esc(fmtDate(s.signedAt))}</td>
                      <td>${esc(s.remarks)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          `}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Stock Audit Variance Log (${p.stockAudits.length})</h3>
        </div>
      </div>
      ${p.stockAudits.length === 0 ? '<p style="color:var(--muted);font-size:13px;">No physical stock audits recorded yet.</p>' : `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Audit ID</th><th>Date</th><th>Item</th><th class="num">System</th><th class="num">Physical</th><th class="num">Variance</th><th>Adjusted</th><th>Audited By</th><th>Reason</th></tr></thead>
            <tbody>
              ${p.stockAudits.map((a) => `
                <tr>
                  <td><strong>${esc(a.id)}</strong></td>
                  <td>${esc(fmtDate(a.auditDate))}</td>
                  <td>${esc(a.itemCode)} — ${esc(a.itemName)}</td>
                  <td class="num">${esc(a.systemQty)}</td>
                  <td class="num">${esc(a.physicalQty)}</td>
                  <td class="num"><strong style="color:${a.variance < 0 ? 'var(--red)' : a.variance > 0 ? 'var(--green)' : 'inherit'}">${a.variance > 0 ? '+' : ''}${esc(a.variance)}</strong></td>
                  <td><span class="badge ${a.adjustmentApplied ? 'badge-blue' : 'badge-slate'}">${a.adjustmentApplied ? 'YES' : 'NO'}</span></td>
                  <td>${esc(a.auditedBy)}</td>
                  <td>${esc(a.reason)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">System Audit Trail (Latest 100)</h3>
        </div>
        <button class="btn btn-outline btn-sm" id="btn-export-audit">Export Audit CSV</button>
      </div>
      <div class="table-wrap" style="max-height:360px;overflow-y:auto;">
        <table>
          <thead><tr><th>ID</th><th>Timestamp</th><th>Actor</th><th>Role</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
          <tbody>
            ${p.auditLogs.slice(0, 100).map((a) => `
              <tr>
                <td>${esc(a.id)}</td>
                <td>${esc(fmtDate(a.timestamp))}</td>
                <td>${esc(a.actorName)}</td>
                <td>${esc(a.actorRole)}</td>
                <td><span class="badge badge-slate">${esc(a.action)}</span></td>
                <td>${esc(a.targetId)}</td>
                <td>${esc(a.details)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderDualSyncAdmin() {
  const p = state.portal;
  const c = p.config;
  const sm = p.syncMeta;

  return `
    <div class="card" style="border-left:4px solid var(--accent);">
      <div class="card-header">
        <div>
          <h3 class="card-title">Mandatory Dual Sync &amp; Dual Recording — Google Apps Script Backend</h3>
          <p class="card-sub">Every transaction writes to Portal DB AND automatically dual-records into your Google Sheet via LockService-protected Apps Script</p>
        </div>
        <span class="badge ${sm.lastSyncStatus === 'SYNCED' ? 'badge-green' : sm.lastSyncStatus === 'PENDING_SYNC' ? 'badge-amber' : 'badge-red'}">${esc(sm.lastSyncStatus)}</span>
      </div>
      <form id="apps-script-form" class="form-grid">
        <div class="field full">
          <label>Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec)</label>
          <input name="appsScriptUrl" value="${esc(c.appsScriptUrl || '')}" placeholder="https://script.google.com/macros/s/.../exec" />
        </div>
        <div class="field full">
          <div class="btn-row">
            <button type="submit" class="btn btn-primary">Test &amp; Save Apps Script Connection</button>
            <button type="button" class="btn btn-green" id="btn-push-apps-script">Push Full Dual-Sync Snapshot Now</button>
            <button type="button" class="btn btn-outline" id="btn-hydrate-sheet">Hydrate / Restore Portal from Sheet</button>
            <button type="button" class="btn btn-outline" id="btn-view-codegs">View Code.gs &amp; Deploy Steps</button>
          </div>
        </div>
      </form>
      ${c.spreadsheetUrl ? `<p style="font-size:13px;margin-top:10px;">Linked Google Sheet: <a href="${esc(c.spreadsheetUrl)}" target="_blank" rel="noopener">${esc(c.spreadsheetUrl)}</a></p>` : ''}
      ${sm.lastSyncError ? `<p style="font-size:12.5px;color:var(--red);margin-top:6px;">Last Sync Notice: ${esc(sm.lastSyncError)}</p>` : ''}
      ${state.appsScriptBundle ? `
        <div style="margin-top:14px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <strong style="font-size:13px;">apps-script/Code.gs</strong>
            <button class="btn btn-outline btn-sm" id="btn-copy-codegs">Copy Code.gs</button>
          </div>
          <div class="code-block">${esc(state.appsScriptBundle.codeGs)}</div>
        </div>
      ` : ''}
    </div>

    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">Direct Google Sheets OAuth Sync (BALSONS Client ID Pre-Configured)</h3>
          <p class="card-sub">Create a brand-new 7-tab JTRWF Store Sheet, push registers, or pull Item_Master directly from your browser</p>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label>Google OAuth Client ID</label>
          <input id="oauth-client-id" value="${esc(c.googleClientId || '')}" readonly />
        </div>
        <div class="field">
          <label>Linked Spreadsheet ID</label>
          <input id="oauth-sheet-id" value="${esc(c.spreadsheetId || '')}" placeholder="Auto-filled when created or connected" />
        </div>
      </div>
      <div class="btn-row">
        <button class="btn btn-accent" id="btn-create-sheet">Create New JTRWF Store Sheet</button>
        <button class="btn btn-green" id="btn-oauth-push">Push All 6 Registers via Google OAuth</button>
        <button class="btn btn-outline" id="btn-oauth-pull-items">Pull Item_Master from Sheet</button>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Store Configuration</h3>
        </div>
        <form id="config-form" class="form-grid">
          <div class="field">
            <label>Project Code</label>
            <input name="projectCode" value="${esc(c.projectCode)}" />
          </div>
          <div class="field">
            <label>Store Location</label>
            <input name="storeLocation" value="${esc(c.storeLocation)}" />
          </div>
          <div class="field">
            <label>Overdue Returnable Threshold (Hours)</label>
            <input type="number" min="1" name="overdueReturnHours" value="${esc(c.overdueReturnHours)}" />
          </div>
          <div class="field">
            <label>Spreadsheet ID (manual override)</label>
            <input name="spreadsheetId" value="${esc(c.spreadsheetId || '')}" />
          </div>
          <div class="field full">
            <label class="checkbox-row">
              <input type="checkbox" name="mandatoryDualSync" ${c.mandatoryDualSync ? 'checked' : ''} />
              Enforce Mandatory Dual-Sync Warning Banner when Sheet is Unlinked or Pending
            </label>
          </div>
          <div class="field full">
            <button type="submit" class="btn btn-primary">Save Configuration</button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">Backup, Restore &amp; Passcodes</h3>
        </div>
        <div class="btn-row" style="margin-top:0;margin-bottom:14px;">
          <button class="btn btn-outline" id="btn-download-backup">Download JSON Backup</button>
          <label class="btn btn-outline" style="cursor:pointer;">
            Restore JSON Backup
            <input type="file" id="input-restore-backup" accept=".json" style="display:none;" />
          </label>
        </div>
        <form id="passcode-form" class="form-grid">
          <div class="field">
            <label>New Admin Passcode (leave blank to keep)</label>
            <input type="password" name="adminPasscode" minlength="4" placeholder="Optional new Admin passcode" />
          </div>
          <div class="field">
            <label>New Store Keeper Passcode (leave blank to keep)</label>
            <input type="password" name="keeperPasscode" minlength="4" placeholder="Optional new Keeper passcode" />
          </div>
          <div class="field full">
            <button type="submit" class="btn btn-primary">Update Passcodes</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Main Shell Render
// ---------------------------------------------------------------------------
function render() {
  const root = document.getElementById('app');
  if (!state.portal) {
    root.innerHTML = renderAuth();
    bindAuthEvents();
    return;
  }

  const p = state.portal;
  const isAdmin = p.user.role === 'ADMIN';
  const offlineCount = getOfflineQueue().length;
  const sm = p.syncMeta;

  const syncClass = sm.lastSyncStatus === 'SYNCED' ? 'ok' : sm.lastSyncStatus === 'PENDING_SYNC' ? 'pending' : 'unlinked';
  const syncLabel =
    sm.lastSyncStatus === 'SYNCED'
      ? 'Dual-Sync Active'
      : sm.lastSyncStatus === 'PENDING_SYNC'
        ? `Pending Sheet Sync (${sm.pendingCount})`
        : 'Sheet Not Linked';

  let bodyHtml = '';
  if (state.tab === 'dashboard') bodyHtml = renderDashboard();
  else if (state.tab === 'issue') bodyHtml = renderIssueReturn();
  else if (state.tab === 'items') bodyHtml = renderItemMaster();
  else if (state.tab === 'slips') bodyHtml = renderSlips();
  else if (state.tab === 'audit') bodyHtml = renderAuditSignOff();
  else if (state.tab === 'admin' && isAdmin) bodyHtml = renderDualSyncAdmin();
  else bodyHtml = renderDashboard();

  const showBanner = p.config.mandatoryDualSync && sm.lastSyncStatus !== 'SYNCED';

  root.innerHTML = `
    <header class="topbar">
      <div class="brand-group">
        <img class="brand-logo" src="${LOGO_URL}" alt="BALSONS" />
        <div>
          <div class="brand-title">BALSONS ${esc(p.config.projectCode)} Store Portal</div>
          <div class="brand-sub">${esc(p.config.storeLocation)} • DB ${esc(p.databaseId)}</div>
        </div>
      </div>
      <div class="topbar-right">
        ${offlineCount > 0 ? `<button class="sync-pill pending" id="btn-replay-offline"><span class="dot"></span> Offline Queue (${offlineCount}) — Replay</button>` : ''}
        <button class="sync-pill ${syncClass}" id="btn-header-sync" title="Click to trigger Dual Sync with Google Sheets">
          <span class="dot"></span> ${syncLabel}
        </button>
        <span class="role-pill">${esc(p.user.name)} (${p.user.role === 'ADMIN' ? 'Admin' : 'Store Keeper'})</span>
        <button class="btn btn-outline btn-sm" id="btn-logout">Sign Out</button>
      </div>
    </header>

    ${showBanner ? `
      <div class="mandatory-banner ${sm.lastSyncStatus === 'NOT_LINKED' ? 'danger' : ''}">
        <div>
          <strong>Mandatory Dual Sync Notice:</strong>
          ${sm.lastSyncStatus === 'NOT_LINKED'
            ? 'Google Sheet database is not linked yet. Connect your Google Apps Script URL or create a JTRWF Store Sheet so every record is dual-recorded.'
            : `${sm.pendingCount} transaction(s) are saved in the Portal DB and awaiting dual-recording in Google Sheets.`}
        </div>
        <div style="display:flex;gap:8px;">
          ${sm.lastSyncStatus === 'PENDING_SYNC' ? '<button class="btn btn-primary btn-sm" id="btn-banner-sync">Sync to Sheet Now</button>' : ''}
          ${isAdmin ? '<button class="btn btn-outline btn-sm" data-nav="admin">Open Dual Sync Settings</button>' : ''}
        </div>
      </div>
    ` : ''}

    <nav class="nav-tabs">
      <button class="nav-tab ${state.tab === 'dashboard' ? 'active' : ''}" data-nav="dashboard">Dashboard</button>
      <button class="nav-tab ${state.tab === 'issue' ? 'active' : ''}" data-nav="issue">Material Issue &amp; Return</button>
      <button class="nav-tab ${state.tab === 'items' ? 'active' : ''}" data-nav="items">Item Master &amp; GRN</button>
      <button class="nav-tab ${state.tab === 'slips' ? 'active' : ''}" data-nav="slips">Printable Store Slips</button>
      <button class="nav-tab ${state.tab === 'audit' ? 'active' : ''}" data-nav="audit">Stock Audit &amp; Sign-Off</button>
      ${isAdmin ? `<button class="nav-tab ${state.tab === 'admin' ? 'active' : ''}" data-nav="admin">Dual Sync &amp; Admin</button>` : ''}
    </nav>

    <main class="container">${bodyHtml}</main>
  `;

  bindPortalEvents();
}

// ---------------------------------------------------------------------------
// Event Binding
// ---------------------------------------------------------------------------
function bindAuthEvents() {
  const boot = document.getElementById('bootstrap-form');
  if (boot) {
    boot.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(boot));
      try {
        const res = await api('/api/auth/bootstrap', { method: 'POST', body: fd });
        state.token = res.token;
        localStorage.setItem(TOKEN_KEY, res.token);
        state.authStatus.bootstrapped = true;
        await refreshPortal();
        showToast('Store Portal initialized! Configure Google Sheets Dual Sync next.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const login = document.getElementById('login-form');
  if (login) {
    login.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(login));
      try {
        const res = await api('/api/auth/login', { method: 'POST', body: fd });
        state.token = res.token;
        localStorage.setItem(TOKEN_KEY, res.token);
        await refreshPortal();
        showToast(`Signed in as ${res.user.name}`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }
}

function bindPortalEvents() {
  document.querySelectorAll('[data-nav]').forEach((el) => {
    el.onclick = () => {
      state.tab = el.dataset.nav;
      render();
    };
  });

  const logout = document.getElementById('btn-logout');
  if (logout) {
    logout.onclick = () => {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      state.portal = null;
      render();
    };
  }

  const triggerSync = async () => {
    try {
      const res = await api('/api/sync/push', { method: 'POST', body: {} });
      await refreshPortal();
      showToast('Dual Sync to Google Sheet succeeded!', 'ok');
    } catch (err) {
      if (state.portal.user.role === 'ADMIN') {
        state.tab = 'admin';
        render();
      }
      showToast(err.message, 'warn');
    }
  };
  document.getElementById('btn-header-sync')?.addEventListener('click', triggerSync);
  document.getElementById('btn-banner-sync')?.addEventListener('click', triggerSync);
  document.getElementById('btn-replay-offline')?.addEventListener('click', replayOfflineQueue);

  document.querySelectorAll('[data-print-slip]').forEach((btn) => {
    btn.onclick = () => printSlip(btn.dataset.printSlip);
  });

  document.querySelectorAll('[data-select-slip]').forEach((row) => {
    row.onclick = () => {
      state.selectedSlipId = row.dataset.selectSlip;
      render();
    };
  });

  document.querySelectorAll('[data-open-return]').forEach((btn) => {
    btn.onclick = () => {
      state.returnModalSlip = btn.dataset.openReturn;
      render();
    };
  });
  document.getElementById('btn-cancel-return')?.addEventListener('click', () => {
    state.returnModalSlip = null;
    render();
  });

  // Forms
  const issueForm = document.getElementById('issue-form');
  if (issueForm) {
    issueForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(issueForm));
      const payload = {
        ...raw,
        qty: Number(raw.qty),
        isReturnable: issueForm.querySelector('[name="isReturnable"]').checked,
        localTxId: crypto.randomUUID()
      };
      if (!navigator.onLine) {
        enqueueOffline('ISSUE', payload);
        issueForm.reset();
        render();
        return showToast('Offline: Material Issue queued for automatic replay.', 'warn');
      }
      try {
        const res = await api('/api/transactions/issue', { method: 'POST', body: payload });
        issueForm.reset();
        await refreshPortal();
        const syncNote = res.dualSync?.ok ? 'Dual-synced to Google Sheet.' : 'Saved in Portal DB (Sheet sync pending).';
        showToast(`Issued ${res.transaction.slipNo}. ${syncNote}`, res.dualSync?.ok ? 'ok' : 'warn');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const retForm = document.getElementById('return-form');
  if (retForm) {
    retForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(retForm));
      const payload = { ...raw, qty: Number(raw.qty), localTxId: crypto.randomUUID() };
      if (!navigator.onLine) {
        enqueueOffline('RETURN', payload);
        state.returnModalSlip = null;
        render();
        return showToast('Offline: Return queued for automatic replay.', 'warn');
      }
      try {
        const res = await api('/api/transactions/return', { method: 'POST', body: payload });
        state.returnModalSlip = null;
        await refreshPortal();
        showToast(`Recorded Return ${res.transaction.slipNo}.`, res.dualSync?.ok ? 'ok' : 'warn');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const grnForm = document.getElementById('grn-form');
  if (grnForm) {
    grnForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(grnForm));
      const payload = { ...raw, qty: Number(raw.qty), localTxId: crypto.randomUUID() };
      if (!navigator.onLine) {
        enqueueOffline('GRN', payload);
        grnForm.reset();
        render();
        return showToast('Offline: GRN queued for automatic replay.', 'warn');
      }
      try {
        const res = await api('/api/transactions/grn', { method: 'POST', body: payload });
        grnForm.reset();
        await refreshPortal();
        showToast(`Recorded GRN ${res.transaction.slipNo}.`, res.dualSync?.ok ? 'ok' : 'warn');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const addItemForm = document.getElementById('add-item-form');
  if (addItemForm) {
    addItemForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(addItemForm));
      try {
        await api('/api/items/import', {
          method: 'POST',
          body: { items: [raw], append: true }
        });
        addItemForm.reset();
        await refreshPortal();
        showToast(`Added item ${raw.itemCode.toUpperCase()} to Item Master.`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const bulkForm = document.getElementById('bulk-import-form');
  if (bulkForm) {
    bulkForm.onsubmit = async (e) => {
      e.preventDefault();
      const text = String(new FormData(bulkForm).get('tsv') || '').trim();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const items = [];
      for (const line of lines) {
        const cols = line.split('\t').map((c) => c.trim());
        if (!cols[0] || /^item\s*code$/i.test(cols[0])) continue;
        items.push({
          itemCode: cols[0],
          itemName: cols[1] || '',
          category: cols[2] || 'Consumable',
          unit: cols[3] || 'Nos',
          binLocation: cols[4] || 'Rack A1',
          openingStock: Number(cols[5] || 0),
          minStockLevel: Number(cols[6] || 0),
          remarks: cols[7] || ''
        });
      }
      try {
        const res = await api('/api/items/import', { method: 'POST', body: { items, append: true } });
        bulkForm.reset();
        await refreshPortal();
        showToast(`Imported ${res.count} item(s) into Item Master.`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  // Filters
  const searchEl = document.getElementById('item-search');
  if (searchEl) {
    searchEl.oninput = (e) => {
      state.itemSearch = e.target.value;
      render();
      const next = document.getElementById('item-search');
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    };
  }
  document.getElementById('item-cat-filter')?.addEventListener('change', (e) => {
    state.itemCategory = e.target.value;
    render();
  });
  document.getElementById('slip-filter')?.addEventListener('change', (e) => {
    state.slipFilter = e.target.value;
    state.selectedSlipId = null;
    render();
  });

  // Audit & Sign-Off
  const auditForm = document.getElementById('audit-form');
  if (auditForm) {
    auditForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(auditForm));
      try {
        const res = await api('/api/audits/reconcile', {
          method: 'POST',
          body: {
            itemCode: raw.itemCode,
            physicalQty: Number(raw.physicalQty),
            applyAdjustment: auditForm.querySelector('[name="applyAdjustment"]').checked,
            reason: raw.reason
          }
        });
        auditForm.reset();
        await refreshPortal();
        showToast(`Audit ${res.audit.id} recorded (Variance: ${res.audit.variance}).`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  const signoffForm = document.getElementById('signoff-form');
  if (signoffForm) {
    signoffForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(signoffForm));
      try {
        await api('/api/signoff', { method: 'POST', body: raw });
        await refreshPortal();
        showToast('Digital handover sign-off recorded.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  // CSV Exports
  document.getElementById('btn-export-tx')?.addEventListener('click', () => {
    const p = state.portal;
    exportCsv(
      `BALSONS_Store_Transactions_${new Date().toISOString().slice(0, 10)}.csv`,
      'Store Transactions',
      ['Slip No', 'Type', 'Item Code', 'Item Name', 'Qty', 'Unit', 'Balance After', 'Party', 'Ref', 'Department', 'Timestamp', 'Operator', 'Sync Status', 'Remarks'],
      p.transactions.map((t) => [t.slipNo, t.type, t.itemCode, t.itemName, t.qty, t.unit, t.balanceAfter, t.counterparty, t.referenceCode, t.department, t.timestamp, t.operatorName, t.syncStatus, t.remarks])
    );
  });
  document.getElementById('btn-export-items')?.addEventListener('click', () => {
    const p = state.portal;
    exportCsv(
      `BALSONS_Item_Master_${new Date().toISOString().slice(0, 10)}.csv`,
      'Item Master',
      ['Item Code', 'Item Name', 'Category', 'Unit', 'Bin Location', 'Opening Stock', 'Current Stock', 'Min Stock Level', 'Remarks'],
      p.items.map((i) => [i.itemCode, i.itemName, i.category, i.unit, i.binLocation, i.openingStock, i.currentStock, i.minStockLevel, i.remarks])
    );
  });
  document.getElementById('btn-export-audit')?.addEventListener('click', () => {
    const p = state.portal;
    exportCsv(
      `BALSONS_Store_Audit_History_${new Date().toISOString().slice(0, 10)}.csv`,
      'Audit History',
      ['Audit ID', 'Timestamp', 'Actor', 'Role', 'Action', 'Target', 'Details'],
      p.auditLogs.map((a) => [a.id, a.timestamp, a.actorName, a.actorRole, a.action, a.targetId, a.details])
    );
  });

  // Admin & Dual Sync Actions
  const asForm = document.getElementById('apps-script-form');
  if (asForm) {
    asForm.onsubmit = async (e) => {
      e.preventDefault();
      const appsScriptUrl = String(new FormData(asForm).get('appsScriptUrl') || '').trim();
      try {
        await api('/api/sync/test-apps-script', { method: 'POST', body: { appsScriptUrl } });
        await refreshPortal();
        showToast('Apps Script Dual-Sync backend verified & connected!', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }
  document.getElementById('btn-push-apps-script')?.addEventListener('click', triggerSync);
  document.getElementById('btn-hydrate-sheet')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/sync/hydrate', { method: 'POST' });
      await refreshPortal();
      showToast(`Hydrated ${res.items} items & ${res.transactions} transactions from Google Sheet.`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
  document.getElementById('btn-view-codegs')?.addEventListener('click', async () => {
    try {
      state.appsScriptBundle = await api('/api/admin/apps-script-bundle');
      render();
    } catch (err) {
      showToast(err.message, 'err');
    }
  });
  document.getElementById('btn-copy-codegs')?.addEventListener('click', async () => {
    if (state.appsScriptBundle?.codeGs) {
      await navigator.clipboard.writeText(state.appsScriptBundle.codeGs);
      showToast('Copied Code.gs to clipboard!', 'ok');
    }
  });

  document.getElementById('btn-create-sheet')?.addEventListener('click', createNewGoogleStoreSheet);
  document.getElementById('btn-oauth-push')?.addEventListener('click', pushRegistersViaGoogleOAuth);
  document.getElementById('btn-oauth-pull-items')?.addEventListener('click', pullItemMasterViaGoogleOAuth);

  const cfgForm = document.getElementById('config-form');
  if (cfgForm) {
    cfgForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(cfgForm));
      try {
        await api('/api/admin/config', {
          method: 'PUT',
          body: {
            ...raw,
            overdueReturnHours: Number(raw.overdueReturnHours || 24),
            mandatoryDualSync: cfgForm.querySelector('[name="mandatoryDualSync"]').checked
          }
        });
        await refreshPortal();
        showToast('Store configuration saved.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }

  document.getElementById('btn-download-backup')?.addEventListener('click', async () => {
    try {
      const backup = await api('/api/admin/backup');
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `BALSONS_Store_Backup_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast('Backup JSON downloaded.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  document.getElementById('input-restore-backup')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await api('/api/admin/restore', { method: 'POST', body: parsed });
      await refreshPortal();
      showToast(`Restored ${res.items} items and ${res.transactions} transactions.`, 'ok');
    } catch (err) {
      showToast(`Restore failed: ${err.message}`, 'err');
    }
  });

  const passForm = document.getElementById('passcode-form');
  if (passForm) {
    passForm.onsubmit = async (e) => {
      e.preventDefault();
      const raw = Object.fromEntries(new FormData(passForm));
      try {
        await api('/api/auth/change-passcodes', { method: 'POST', body: raw });
        passForm.reset();
        showToast('Passcodes updated successfully.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    };
  }
}

init();
