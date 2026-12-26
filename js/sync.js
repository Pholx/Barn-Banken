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
  const PROFILES_KEY = 'barn_banken_profiles_v1';
  const STATE_PREFIX = 'barn_banken_state_';

  function makeProfileId() {
    return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  }

  function readProfilesRaw() {
    try {
      const raw = root.localStorage.getItem(PROFILES_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && Array.isArray(parsed.list)) {
        return {
          activeId: typeof parsed.activeId === 'string' ? parsed.activeId : null,
          list: parsed.list
        };
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function writeProfilesRaw(reg) {
    try {
      root.localStorage.setItem(PROFILES_KEY, JSON.stringify(reg));
    } catch (_) {}
  }

  function ensureProfilesInit() {
    let reg = readProfilesRaw();
    if (reg) return reg;

    reg = { activeId: null, list: [] };
    // Automatic zero-loss migration from legacy single-child keys
    try {
      const legacyStateRaw = root.localStorage.getItem(STATE_KEY);
      const legacySyncRaw = root.localStorage.getItem(SYNC_KEY);
      if (legacyStateRaw) {
        const legacyState = JSON.parse(legacyStateRaw);
        const legacySync = legacySyncRaw ? JSON.parse(legacySyncRaw) : {};
        const pid = 'p_legacy';
        root.localStorage.setItem(STATE_PREFIX + pid, legacyStateRaw);
        reg.activeId = pid;
        reg.list.push({
          id: pid,
          childName: (legacyState && legacyState.profile && legacyState.profile.childName) ? String(legacyState.profile.childName) : '',
          scriptUrl: (legacySync && typeof legacySync.scriptUrl === 'string') ? legacySync.scriptUrl.trim() : '',
          familyPin: (legacySync && typeof legacySync.familyPin === 'string') ? legacySync.familyPin : '',
          lastSyncedAt: (legacySync && typeof legacySync.lastSyncedAt === 'number') ? legacySync.lastSyncedAt : null
        });
      }
    } catch (_) {}

    writeProfilesRaw(reg);
    return reg;
  }

  function listProfiles() {
    const reg = ensureProfilesInit();
    return {
      activeId: reg.activeId,
      list: reg.list.map(function (p) { return Object.assign({}, p); })
    };
  }

  function getActiveProfileEntry() {
    const reg = ensureProfilesInit();
    if (!reg.activeId) return null;
    return reg.list.find(function (p) { return p.id === reg.activeId; }) || null;
  }

  function setActiveProfile(id) {
    const reg = ensureProfilesInit();
    const exists = reg.list.some(function (p) { return p.id === id; });
    if (!exists) return false;
    reg.activeId = id;
    writeProfilesRaw(reg);
    return true;
  }

  function createNewProfile(meta) {
    const reg = ensureProfilesInit();
    const m = meta || {};
    const entry = {
      id: makeProfileId(),
      childName: String(m.childName || ''),
      scriptUrl: String(m.scriptUrl || '').trim(),
      familyPin: String(m.familyPin || ''),
      lastSyncedAt: typeof m.lastSyncedAt === 'number' ? m.lastSyncedAt : null
    };
    reg.list.push(entry);
    reg.activeId = entry.id;
    writeProfilesRaw(reg);
    return Object.assign({}, entry);
  }

  function updateActiveProfileMeta(partial) {
    const reg = ensureProfilesInit();
    const idx = reg.list.findIndex(function (p) { return p.id === reg.activeId; });
    if (idx === -1) return null;
    const cur = reg.list[idx];
    if (typeof partial.childName === 'string') cur.childName = partial.childName;
    if (typeof partial.scriptUrl === 'string') cur.scriptUrl = partial.scriptUrl.trim();
    if (typeof partial.familyPin === 'string') cur.familyPin = partial.familyPin;
    if (typeof partial.lastSyncedAt === 'number' || partial.lastSyncedAt === null) {
      cur.lastSyncedAt = partial.lastSyncedAt;
    }
    writeProfilesRaw(reg);
    return Object.assign({}, cur);
  }

  function removeActiveProfile() {
    const reg = ensureProfilesInit();
    if (!reg.activeId) return { remaining: 0, activeId: null };
    const oldId = reg.activeId;
    try {
      root.localStorage.removeItem(STATE_PREFIX + oldId);
    } catch (_) {}
    reg.list = reg.list.filter(function (p) { return p.id !== oldId; });
    reg.activeId = reg.list.length > 0 ? reg.list[0].id : null;
    writeProfilesRaw(reg);
    if (reg.list.length === 0) {
      try {
        root.localStorage.removeItem(STATE_KEY);
        root.localStorage.removeItem(SYNC_KEY);
      } catch (_) {}
    }
    return { remaining: reg.list.length, activeId: reg.activeId };
  }

  function loadLocalState() {
    try {
      const entry = getActiveProfileEntry();
      if (!entry) return null;
      const raw = root.localStorage.getItem(STATE_PREFIX + entry.id);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveLocalState(state) {
    try {
      let reg = ensureProfilesInit();
      let entry = reg.list.find(function (p) { return p.id === reg.activeId; });
      if (!entry) {
        const created = createNewProfile({
          childName: (state && state.profile && state.profile.childName) || ''
        });
        entry = created;
      } else if (state && state.profile && typeof state.profile.childName === 'string' && entry.childName !== state.profile.childName) {
        updateActiveProfileMeta({ childName: state.profile.childName });
      }
      root.localStorage.setItem(STATE_PREFIX + entry.id, JSON.stringify(state));
      return true;
    } catch (_) {
      return false;
    }
  }

  function clearLocalAll() {
    return removeActiveProfile();
  }

  function loadSyncConfig() {
    const entry = getActiveProfileEntry();
    if (!entry) return { scriptUrl: '', familyPin: '', lastSyncedAt: null };
    return {
      scriptUrl: typeof entry.scriptUrl === 'string' ? entry.scriptUrl.trim() : '',
      familyPin: typeof entry.familyPin === 'string' ? entry.familyPin : '',
      lastSyncedAt: typeof entry.lastSyncedAt === 'number' ? entry.lastSyncedAt : null
    };
  }

  function saveSyncConfig(cfg) {
    const clean = {
      scriptUrl: String(cfg.scriptUrl || '').trim(),
      familyPin: String(cfg.familyPin || ''),
      lastSyncedAt: typeof cfg.lastSyncedAt === 'number' ? cfg.lastSyncedAt : null
    };
    const entry = getActiveProfileEntry();
    if (!entry) {
      createNewProfile(clean);
    } else {
      updateActiveProfileMeta(clean);
    }
    return clean;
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
      const err = new Error((data && data.error) || 'Fel vid sparning till Google Sheets.');
      if (data && data.conflict) {
        err.conflict = true;
        err.serverState = data.state || null;
        err.serverUpdatedAt = data.serverUpdatedAt || 0;
      }
      throw err;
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
    PROFILES_KEY,
    listProfiles,
    setActiveProfile,
    createNewProfile,
    updateActiveProfileMeta,
    removeActiveProfile,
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
