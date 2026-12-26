/**
 * Barn-Banken Google Apps Script Backend (Step 2)
 *
 * Setup instructions:
 * 1. Create a new Google Sheet in your Google Drive (e.g., "Barn-Banken").
 * 2. Open Extensions -> Apps Script, delete any default code, paste this file,
 *    and click the floppy-disk Save icon (Ctrl+S).
 * 3. Open Project Settings (gear icon in left sidebar) -> Script Properties -> Add:
 *      Property: FAMILY_PIN
 *      Value:    <your 4-digit PIN chosen in the app>
 *    Click "Save script properties".
 * 4. Click the blue Deploy button (top right) -> New deployment.
 *    Click the gear icon next to "Select type" (top left of dialog) -> Web app.
 *      Execute as: Me
 *      Who has access: Anyone
 *    Click Deploy.
 * 5. Click Authorize access -> choose your account. If Google shows
 *    "Google hasn't verified this app" (normal for private scripts), click
 *    Advanced -> Go to <project name> (unsafe) -> Allow.
 * 6. Copy the resulting Web app URL (ending in /exec) and paste it into
 *    Barn-Banken -> Parent Menu (lock icon) -> "Synk & Test".
 */

var STATE_SHEET_NAME = 'State';
var HISTORY_SHEET_NAME = 'Historik';
var BACKUP_LOG_SHEET_NAME = 'BackupLogg';
var DAILY_BACKUP_SHEET_NAME = 'DagligBackup';

function getConfiguredPin_() {
  return String(PropertiesService.getScriptProperties().getProperty('FAMILY_PIN') || '').trim();
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function ensureSheets_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var stateSheet = ss.getSheetByName(STATE_SHEET_NAME);
  if (!stateSheet) {
    stateSheet = ss.insertSheet(STATE_SHEET_NAME);
    stateSheet.getRange(1, 1, 1, 3).setValues([['UpdatedAt', 'ChildName', 'StateJSON']]);
  }

  var histSheet = ss.getSheetByName(HISTORY_SHEET_NAME);
  if (!histSheet) {
    histSheet = ss.insertSheet(HISTORY_SHEET_NAME);
    histSheet.getRange(1, 1, 1, 7).setValues([[
      'Datum',
      'Hink',
      'Typ',
      'Belopp (kr)',
      'Beskrivning',
      'Spendera-saldo',
      'Spara-saldo'
    ]]);
    histSheet.getRange(1, 1, 1, 7).setFontWeight('bold');
  }

  return { stateSheet: stateSheet, histSheet: histSheet };
}

function verifyPin_(providedPin) {
  var expected = getConfiguredPin_();
  if (!expected) {
    return { ok: false, error: 'FAMILY_PIN saknas i Script Properties.' };
  }
  if (String(providedPin || '').trim() !== expected) {
    return { ok: false, error: 'Fel PIN-kod mot Google Sheets.' };
  }
  return { ok: true };
}

function appendBackupLog_(ss, txs, spendBal, saveTotal, tz) {
  var backupSheet = ss.getSheetByName(BACKUP_LOG_SHEET_NAME);
  if (!backupSheet) {
    backupSheet = ss.insertSheet(BACKUP_LOG_SHEET_NAME);
    backupSheet.getRange(1, 1, 1, 8).setValues([[
      'Datum',
      'Hink',
      'Typ',
      'Belopp (kr)',
      'Beskrivning',
      'Spendera-saldo',
      'Spara-saldo',
      'TxID'
    ]]);
    backupSheet.getRange(1, 1, 1, 8).setFontWeight('bold');
  }

  if (!Array.isArray(txs) || txs.length === 0) return;

  var lastRow = backupSheet.getLastRow();
  var seen = {};
  if (lastRow > 1) {
    var existingIds = backupSheet.getRange(2, 8, lastRow - 1, 1).getValues();
    for (var r = 0; r < existingIds.length; r++) {
      var eid = String(existingIds[r][0] || '').trim();
      if (eid) seen[eid] = true;
    }
  }

  var newRows = [];
  // Iterate oldest -> newest so rows append strictly top-to-bottom
  for (var i = txs.length - 1; i >= 0; i--) {
    var tx = txs[i] || {};
    var txId = tx.id
      ? String(tx.id).trim()
      : (String(tx.date || '') + '|' + String(tx.type || '') + '|' + String(tx.amount || '') + '|' + String(tx.note || ''));
    if (seen[txId]) continue;
    seen[txId] = true;

    var dt = tx.date ? new Date(tx.date) : new Date();
    var formatted = Utilities.formatDate(dt, tz, 'yyyy-MM-dd HH:mm');
    var bucketLabel = tx.bucket === 'save' ? 'Spara' : (tx.bucket === 'spend' ? 'Spendera' : 'Båda');
    newRows.push([
      formatted,
      bucketLabel,
      String(tx.type || ''),
      Math.round(Number(tx.amount) || 0),
      (tx.emoji ? tx.emoji + ' ' : '') + String(tx.note || ''),
      i === 0 ? spendBal : '',
      i === 0 ? saveTotal : '',
      txId
    ]);
  }

  if (newRows.length > 0) {
    backupSheet.getRange(lastRow + 1, 1, newRows.length, 8).setValues(newRows);
  }
}

function appendDailyBackup_(ss, childName, spendBal, saveTotal, stateJson, tz) {
  var dailySheet = ss.getSheetByName(DAILY_BACKUP_SHEET_NAME);
  if (!dailySheet) {
    dailySheet = ss.insertSheet(DAILY_BACKUP_SHEET_NAME);
    dailySheet.getRange(1, 1, 1, 5).setValues([[
      'Datum',
      'Barn',
      'Spendera (kr)',
      'Spara (kr)',
      'StateJSON'
    ]]);
    dailySheet.getRange(1, 1, 1, 5).setFontWeight('bold');
  }

  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var lastRow = dailySheet.getLastRow();
  var lastKey = '';
  if (lastRow > 1) {
    var lastVal = dailySheet.getRange(lastRow, 1).getValue();
    lastKey = (lastVal instanceof Date)
      ? Utilities.formatDate(lastVal, tz, 'yyyy-MM-dd')
      : String(lastVal || '').trim().slice(0, 10);
  }

  if (lastKey !== todayKey) {
    dailySheet.getRange(lastRow + 1, 1, 1, 5).setValues([[
      todayKey,
      childName,
      spendBal,
      saveTotal,
      stateJson
    ]]);
  }
}

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var auth = verifyPin_(params.pin);
    if (!auth.ok) return jsonOut_(auth);

    var sheets = ensureSheets_();
    var jsonCell = sheets.stateSheet.getRange(2, 3).getValue();
    var updatedAt = sheets.stateSheet.getRange(2, 1).getValue();
    var parsedState = jsonCell ? JSON.parse(String(jsonCell)) : null;

    return jsonOut_({
      ok: true,
      updatedAt: updatedAt || null,
      state: parsedState
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var auth = verifyPin_(body.pin);
    if (!auth.ok) return jsonOut_(auth);

    var sheets = ensureSheets_();
    var tz = Session.getScriptTimeZone() || 'Europe/Stockholm';

    // Archive existing data to a new "Borttaget_YYYY-MM-DD_HHmm" sheet before clearing active tabs
    if (body.action === 'archive_and_reset') {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var baseName = 'Borttaget_' + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd_HHmm');
      var archiveName = baseName;
      var suffix = 2;
      while (ss.getSheetByName(archiveName)) {
        archiveName = baseName + '_' + suffix;
        suffix++;
      }

      var archiveSheet = ss.insertSheet(archiveName);
      var histLastRow = sheets.histSheet.getLastRow();
      var copyRow = 1;
      if (histLastRow >= 1) {
        var histValues = sheets.histSheet.getRange(1, 1, histLastRow, 7).getValues();
        archiveSheet.getRange(1, 1, histValues.length, 7).setValues(histValues);
        archiveSheet.getRange(1, 1, 1, 7).setFontWeight('bold');
        copyRow = histValues.length + 2;
      }

      var stateSnapshot = sheets.stateSheet.getRange(2, 1, 1, 3).getValues()[0];
      if (stateSnapshot && (stateSnapshot[0] || stateSnapshot[2])) {
        archiveSheet.getRange(copyRow, 1, 1, 3).setValues([['Arkiverad State-snapshot', stateSnapshot[0] || '', stateSnapshot[2] || '']]);
      }

      // Clear active rows while keeping headers intact
      sheets.stateSheet.getRange(2, 1, 1, 3).clearContent();
      if (histLastRow > 1) {
        sheets.histSheet.getRange(2, 1, histLastRow - 1, 7).clearContent();
      }

      return jsonOut_({ ok: true, archiveSheet: archiveName });
    }

    if (!body.state || typeof body.state !== 'object') {
      return jsonOut_({ ok: false, error: 'Saknar state-objekt.' });
    }

    var state = body.state;
    var incomingTs = Number(state.updatedAt) || 0;
    var existingJson = sheets.stateSheet.getRange(2, 3).getValue();
    var existingState = null;
    if (existingJson) {
      try {
        existingState = JSON.parse(String(existingJson));
      } catch (_parseErr) {
        existingState = null;
      }
    }
    var existingTs = (existingState && typeof existingState.updatedAt === 'number') ? existingState.updatedAt : 0;
    if (existingTs > incomingTs && !body.force) {
      return jsonOut_({
        ok: false,
        conflict: true,
        error: 'Nyare saldo finns redan i Google Sheets.',
        state: existingState,
        serverUpdatedAt: existingTs
      });
    }

    var stateJson = JSON.stringify(state);
    var nowIso = new Date().toISOString();
    var childName = (state.profile && state.profile.childName) ? String(state.profile.childName) : '';

    // Persist canonical JSON snapshot
    sheets.stateSheet.getRange(2, 1, 1, 3).setValues([[
      nowIso,
      childName,
      stateJson
    ]]);

    // Refresh human-readable Historik tab
    var txs = Array.isArray(state.transactions) ? state.transactions : [];
    var spendBal = Math.round(Number(state.spendBalance) || 0);
    var saveObj = state.save || {};
    var saveTotal = Math.round(
      (Number(saveObj.ownSavings) || 0) +
      (Number(saveObj.bonusEarned) || 0) +
      (Number(saveObj.interestEarned) || 0)
    );

    var hist = sheets.histSheet;
    var lastRow = hist.getLastRow();
    if (lastRow > 1) {
      hist.getRange(2, 1, lastRow - 1, 7).clearContent();
    }

    if (txs.length > 0) {
      var rows = txs.map(function (tx, idx) {
        var dt = tx.date ? new Date(tx.date) : new Date();
        var formatted = Utilities.formatDate(dt, Session.getScriptTimeZone() || 'Europe/Stockholm', 'yyyy-MM-dd HH:mm');
        return [
          formatted,
          tx.bucket === 'save' ? 'Spara' : (tx.bucket === 'spend' ? 'Spendera' : 'Båda'),
          String(tx.type || ''),
          Math.round(Number(tx.amount) || 0),
          (tx.emoji ? tx.emoji + ' ' : '') + String(tx.note || ''),
          idx === 0 ? spendBal : '',
          idx === 0 ? saveTotal : ''
        ];
      });
      hist.getRange(2, 1, rows.length, 7).setValues(rows);
    }

    try {
      var ssBackup = SpreadsheetApp.getActiveSpreadsheet();
      appendBackupLog_(ssBackup, txs, spendBal, saveTotal, tz);
      appendDailyBackup_(ssBackup, childName, spendBal, saveTotal, stateJson, tz);
    } catch (_backupErr) {
      // Backup tabs must never break primary State/Historik sync
    }

    return jsonOut_({ ok: true, updatedAt: nowIso });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}
