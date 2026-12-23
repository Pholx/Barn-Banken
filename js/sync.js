/**
 * Barn-Banken Storage & Google Apps Script Sync Layer
 * - Always saves immediately to localStorage for instant offline-first usage.
 * - Optional cloud sync via a user-owned Google Sheet + Apps Script Web App.
 * - Uses Content-Type: text/plain;charset=utf-8 on POST to avoid CORS preflight failures.
 */
(function (root) {
  'use strict';

  const STATE_KEY = 'barn_banken_state_v1';
  const SYNC_KEY = 'barn_banken_sync_cfg_v1';

  function loadLocalState() {
    try {
      const raw = root.localStorage.getItem(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveLocalState(state) {
    try {
      root.localStorage.setItem(STATE_KEY, JSON.stringify(state));
      return true;
    } catch (_) {
      return false;
    }
  }

  function clearLocalAll() {
    try {
      root.localStorage.removeItem(STATE_KEY);
      root.localStorage.removeItem(SYNC_KEY);
    } catch (_) {}
  }

  function loadSyncConfig() {
    try {
      const raw = root.localStorage.getItem(SYNC_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return {
        scriptUrl: parsed && typeof parsed.scriptUrl === 'string' ? parsed.scriptUrl.trim() : '',
        familyPin: parsed && typeof parsed.familyPin === 'string' ? parsed.familyPin : '',
        lastSyncedAt: parsed && typeof parsed.lastSyncedAt === 'number' ? parsed.lastSyncedAt : null
      };
    } catch (_) {
      return { scriptUrl: '', familyPin: '', lastSyncedAt: null };
    }
  }

  function saveSyncConfig(cfg) {
    try {
      const clean = {
        scriptUrl: String(cfg.scriptUrl || '').trim(),
        familyPin: String(cfg.familyPin || ''),
        lastSyncedAt: typeof cfg.lastSyncedAt === 'number' ? cfg.lastSyncedAt : null
      };
      root.localStorage.setItem(SYNC_KEY, JSON.stringify(clean));
      return clean;
    } catch (_) {
      return cfg;
    }
  }

  function isValidScriptUrl(url) {
    return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(?:\?.*)?$/.test(String(url || '').trim());
  }

  async function pullFromRemote(scriptUrl, pin) {
    const cleanUrl = String(scriptUrl || '').trim();
    if (!isValidScriptUrl(cleanUrl)) {
      throw new Error('Ogiltig Apps Script-länk.');
    }
    const sep = cleanUrl.indexOf('?') === -1 ? '?' : '&';
    const url = cleanUrl + sep + 'action=get&pin=' + encodeURIComponent(String(pin || ''));
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store'
    });
    if (!res.ok) {
      throw new Error('Kunde inte hämta saldo (HTTP ' + res.status + ').');
    }
    const data = await res.json();
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'Fel vid hämtning från Google Sheets.');
    }
    return data;
  }

  async function pushToRemote(scriptUrl, pin, state) {
    const cleanUrl = String(scriptUrl || '').trim();
    if (!isValidScriptUrl(cleanUrl)) {
      throw new Error('Ogiltig Apps Script-länk.');
    }
    // IMPORTANT: text/plain avoids CORS OPTIONS preflight which Apps Script rejects
    const res = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        action: 'save',
        pin: String(pin || ''),
        state: state
      })
    });
    if (!res.ok) {
      throw new Error('Kunde inte spara saldo (HTTP ' + res.status + ').');
    }
    const data = await res.json();
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'Fel vid sparning till Google Sheets.');
    }
    return data;
  }

  async function archiveAndResetRemote(scriptUrl, pin) {
    const cleanUrl = String(scriptUrl || '').trim();
    if (!isValidScriptUrl(cleanUrl)) {
      throw new Error('Ogiltig Apps Script-länk.');
    }
    // IMPORTANT: text/plain avoids CORS OPTIONS preflight which Apps Script rejects
    const res = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        action: 'archive_and_reset',
        pin: String(pin || '')
      })
    });
    if (!res.ok) {
      throw new Error('Kunde inte arkivera i Google Sheets (HTTP ' + res.status + ').');
    }
    const data = await res.json();
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'Fel vid arkivering i Google Sheets.');
    }
    return data;
  }

  function toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(b64u) {
    const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function buildShareLink(opts) {
    const payload = { u: String(opts.scriptUrl || '').trim() };
    if (opts.childName) payload.n = String(opts.childName).slice(0, 24);
    if (opts.birthDate) payload.b = String(opts.birthDate).slice(0, 10);
    else if (opts.age) payload.a = String(opts.age).slice(0, 6);
    if (opts.includePin && opts.pin) payload.p = String(opts.pin);
    const base = root.location.href.split('#')[0].split('?')[0];
    return base + '#setup=' + toBase64Url(JSON.stringify(payload));
  }

  function parseSharePayload(input) {
    const str = String(input || '').trim();
    if (!str) return null;
    try {
      const idx = str.indexOf('#setup=');
      const token = idx !== -1 ? str.slice(idx + 7).split('&')[0] : str;
      const decoded = JSON.parse(fromBase64Url(token));
      if (!decoded || typeof decoded.u !== 'string') return null;
      return {
        scriptUrl: decoded.u.trim(),
        childName: typeof decoded.n === 'string' ? decoded.n : '',
        birthDate: typeof decoded.b === 'string' ? decoded.b : '',
        age: typeof decoded.a === 'string' ? decoded.a : '',
        pin: typeof decoded.p === 'string' ? decoded.p : ''
      };
    } catch (_) {
      // Allow pasting raw Apps Script URL directly
      if (isValidScriptUrl(str)) {
        return { scriptUrl: str, childName: '', birthDate: '', age: '', pin: '' };
      }
      return null;
    }
  }

  function exportJsonBackup(state) {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const day = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = 'barn-banken-backup-' + day + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function readJsonBackup(file) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed || typeof parsed !== 'object' || !parsed.save) {
            reject(new Error('Filen verkar inte vara en giltig Barn-Banken-backup.'));
            return;
          }
          resolve(parsed);
        } catch (_) {
          reject(new Error('Kunde inte läsa JSON-filen.'));
        }
      };
      reader.onerror = function () {
        reject(new Error('Kunde inte öppna filen.'));
      };
      reader.readAsText(file);
    });
  }

  root.BarnBankenSync = {
    STATE_KEY,
    SYNC_KEY,
    loadLocalState,
    saveLocalState,
    clearLocalAll,
    loadSyncConfig,
    saveSyncConfig,
    isValidScriptUrl,
    pullFromRemote,
    pushToRemote,
    archiveAndResetRemote,
    buildShareLink,
    parseSharePayload,
    exportJsonBackup,
    readJsonBackup
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
