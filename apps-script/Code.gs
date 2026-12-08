/**
 * BALSONS JTRWF Store Portal - Google Apps Script Production Backend
 * Implements LockService-protected dual recording, 7 Google Sheets registers,
 * Google Drive Evidence Folder, Idempotent Tx Tracking, and Full Snapshot Hydration.
 */

var PROJECT_CODE = 'JTRWF';
var EVIDENCE_FOLDER_NAME = 'BALSONS JTRWF Store Evidence';
var REQUIRED_SHEETS = [
  'Item_Master',
  'Stock_Transactions',
  'Returnable_Ledger',
  'Stock_Audits',
  'Audit_History',
  'SignOffs',
  'Processed_Local_Tx'
];

function getSpreadsheet_() {
  var propId = PropertiesService.getScriptProperties().getProperty('JTRWF_STORE_SPREADSHEET_ID');
  if (propId) {
    return SpreadsheetApp.openById(propId);
  }
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    PropertiesService.getScriptProperties().setProperty('JTRWF_STORE_SPREADSHEET_ID', active.getId());
    ensureSheetsExist_(active);
    return active;
  }
  var created = SpreadsheetApp.create('BALSONS JTRWF Store Registers');
  PropertiesService.getScriptProperties().setProperty('JTRWF_STORE_SPREADSHEET_ID', created.getId());
  ensureSheetsExist_(created);
  return created;
}

function ensureSheetsExist_(ss) {
  REQUIRED_SHEETS.forEach(function (name) {
    if (!ss.getSheetByName(name)) {
      ss.insertSheet(name);
    }
  });
}

function getOrCreateEvidenceFolder_() {
  var folderId = PropertiesService.getScriptProperties().getProperty('JTRWF_STORE_EVIDENCE_FOLDER_ID');
  if (folderId) {
    try {
      var existing = DriveApp.getFolderById(folderId);
      if (existing && !existing.isTrashed()) return existing;
    } catch (e) {}
  }
  var folders = DriveApp.getFoldersByName(EVIDENCE_FOLDER_NAME);
  if (folders.hasNext()) {
    var f = folders.next();
    PropertiesService.getScriptProperties().setProperty('JTRWF_STORE_EVIDENCE_FOLDER_ID', f.getId());
    return f;
  }
  var created = DriveApp.createFolder(EVIDENCE_FOLDER_NAME);
  PropertiesService.getScriptProperties().setProperty('JTRWF_STORE_EVIDENCE_FOLDER_ID', created.getId());
  return created;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) ? e.parameter.action : 'health';
  var ss = getSpreadsheet_();
  ensureSheetsExist_(ss);

  if (action === 'health') {
    return jsonResponse_({
      ok: true,
      service: 'BALSONS JTRWF Apps Script Store Backend',
      projectCode: PROJECT_CODE,
      dualSyncMode: 'MANDATORY',
      spreadsheetId: ss.getId(),
      spreadsheetUrl: ss.getUrl(),
      timestamp: new Date().toISOString()
    });
  }

  if (action === 'getRegisters') {
    return jsonResponse_({
      ok: true,
      spreadsheetId: ss.getId(),
      spreadsheetUrl: ss.getUrl(),
      items: ss.getSheetByName('Item_Master').getDataRange().getValues(),
      transactions: ss.getSheetByName('Stock_Transactions').getDataRange().getValues(),
      returnables: ss.getSheetByName('Returnable_Ledger').getDataRange().getValues(),
      stockAudits: ss.getSheetByName('Stock_Audits').getDataRange().getValues(),
      auditHistory: ss.getSheetByName('Audit_History').getDataRange().getValues(),
      signOffs: ss.getSheetByName('SignOffs').getDataRange().getValues(),
      processedLocalTx: ss.getSheetByName('Processed_Local_Tx').getDataRange().getValues()
    });
  }

  return jsonResponse_({ ok: false, error: 'Unknown GET action: ' + action });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : '{}');
    var action = payload.action || '';
    var ss = getSpreadsheet_();
    ensureSheetsExist_(ss);

    if (action === 'syncStoreSnapshot') {
      var items = Array.isArray(payload.items) ? payload.items : [];
      var transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
      var returnables = Array.isArray(payload.returnables) ? payload.returnables : [];
      var stockAudits = Array.isArray(payload.stockAudits) ? payload.stockAudits : [];
      var auditLogs = Array.isArray(payload.auditLogs) ? payload.auditLogs : [];
      var signOffs = Array.isArray(payload.signOffs) ? payload.signOffs : [];
      var processedLocalTx = Array.isArray(payload.processedLocalTx) ? payload.processedLocalTx : [];

      writeTable_(ss.getSheetByName('Item_Master'), [
        ['Item Code', 'Item Name', 'Category', 'Unit', 'Bin Location', 'Opening Stock', 'Current Stock', 'Min Stock Level', 'Reorder Status', 'Active', 'Remarks']
      ].concat(items.map(function (it) {
        var cur = Number(it.currentStock || 0);
        var min = Number(it.minStockLevel || 0);
        var status = cur <= 0 ? 'OUT_OF_STOCK' : (cur <= min ? 'LOW_STOCK' : 'OK');
        return [
          it.itemCode || '',
          it.itemName || '',
          it.category || 'Consumable',
          it.unit || 'Nos',
          it.binLocation || '',
          Number(it.openingStock || 0),
          cur,
          min,
          status,
          it.active === false ? 'NO' : 'YES',
          it.remarks || ''
        ];
      })));

      writeTable_(ss.getSheetByName('Stock_Transactions'), [
        ['Tx ID', 'Local Tx ID', 'Type', 'Item Code', 'Item Name', 'Qty', 'Unit', 'Balance After', 'Recipient / Vendor', 'Emp Code / Ref', 'Department / Site', 'Slip No', 'Timestamp', 'Operator', 'Sync Status', 'Remarks']
      ].concat(transactions.map(function (t) {
        return [
          t.id || '',
          t.localTxId || '',
          t.type || '',
          t.itemCode || '',
          t.itemName || '',
          Number(t.qty || 0),
          t.unit || '',
          Number(t.balanceAfter || 0),
          t.counterparty || '',
          t.referenceCode || '',
          t.department || '',
          t.slipNo || '',
          t.timestamp || '',
          t.operatorName || '',
          'SYNCED',
          t.remarks || ''
        ];
      })));

      writeTable_(ss.getSheetByName('Returnable_Ledger'), [
        ['Issue Slip No', 'Local Tx ID', 'Item Code', 'Item Name', 'Issued Qty', 'Returned Qty', 'Pending Qty', 'Issued To', 'Emp Code', 'Department', 'Issued At', 'Expected Return', 'Returned At', 'Condition', 'Status', 'Operator', 'Remarks']
      ].concat(returnables.map(function (r) {
        return [
          r.slipNo || '',
          r.localTxId || '',
          r.itemCode || '',
          r.itemName || '',
          Number(r.issuedQty || 0),
          Number(r.returnedQty || 0),
          Number(r.pendingQty || 0),
          r.issuedTo || '',
          r.empCode || '',
          r.department || '',
          r.issuedAt || '',
          r.expectedReturnDate || '',
          r.returnedAt || '',
          r.condition || 'ISSUED',
          r.status || 'OPEN',
          r.operatorName || '',
          r.remarks || ''
        ];
      })));

      writeTable_(ss.getSheetByName('Stock_Audits'), [
        ['Audit ID', 'Audit Date', 'Item Code', 'Item Name', 'System Qty', 'Physical Qty', 'Variance', 'Adjustment Applied', 'Reason', 'Audited By', 'Status']
      ].concat(stockAudits.map(function (a) {
        return [
          a.id || '',
          a.auditDate || '',
          a.itemCode || '',
          a.itemName || '',
          Number(a.systemQty || 0),
          Number(a.physicalQty || 0),
          Number(a.variance || 0),
          a.adjustmentApplied ? 'YES' : 'NO',
          a.reason || '',
          a.auditedBy || '',
          a.status || 'RECONCILED'
        ];
      })));

      writeTable_(ss.getSheetByName('Audit_History'), [
        ['Audit ID', 'Timestamp', 'Actor', 'Role', 'Action', 'Target', 'Details']
      ].concat(auditLogs.map(function (a) {
        return [a.id || '', a.timestamp || '', a.actorName || '', a.actorRole || '', a.action || '', a.targetId || '', a.details || ''];
      })));

      writeTable_(ss.getSheetByName('SignOffs'), [
        ['Role', 'Signed By', 'Email', 'Signed At', 'Remarks']
      ].concat(signOffs.map(function (s) {
        return [s.role || '', s.signedByName || '', s.signedByEmail || '', s.signedAt || '', s.remarks || ''];
      })));

      writeTable_(ss.getSheetByName('Processed_Local_Tx'), [
        ['Local Tx ID', 'Processed At']
      ].concat(processedLocalTx.map(function (tx) {
        return [typeof tx === 'string' ? tx : (tx.localTxId || ''), typeof tx === 'string' ? '' : (tx.processedAt || '')];
      })));

      return jsonResponse_({
        ok: true,
        spreadsheetId: ss.getId(),
        spreadsheetUrl: ss.getUrl(),
        syncedItems: items.length,
        syncedTransactions: transactions.length,
        syncedReturnables: returnables.length,
        syncedStockAudits: stockAudits.length,
        syncedAt: new Date().toISOString()
      });
    }

    if (action === 'uploadEvidence') {
      var folder = getOrCreateEvidenceFolder_();
      var base64Data = String(payload.base64Data || '');
      var fileName = String(payload.fileName || ('store-evidence-' + Date.now() + '.jpg'));
      var mimeType = String(payload.mimeType || 'image/jpeg');
      var decoded = Utilities.base64Decode(base64Data);
      var blob = Utilities.newBlob(decoded, mimeType, fileName);
      var file = folder.createFile(blob);
      return jsonResponse_({
        ok: true,
        fileId: file.getId(),
        webViewLink: file.getUrl()
      });
    }

    return jsonResponse_({ ok: false, error: 'Unsupported action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}

function writeTable_(sheet, rows) {
  sheet.clearContents();
  if (!rows || rows.length === 0) return;
  sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  sheet.getRange(1, 1, 1, rows[0].length).setFontWeight('bold');
}
