/**
 * Barn-Banken Main Application Controller
 * Pure vanilla JS, 100% offline-capable PWA. Swedish UI copy, English code/comments.
 */
(function () {
  'use strict';

  const Engine = window.BarnBankenEngine;
  const AudioFX = window.BarnBankenAudio;
  const QR = window.BarnBankenQR;
  const Sync = window.BarnBankenSync;

  const WEEKDAYS_SV = ['Söndag', 'Måndag', 'Tisdag', 'Onsdag', 'Torsdag', 'Fredag', 'Lördag'];
  const GOAL_EMOJIS = ['🧱', '🚲', '🧸', '🎨', '🎮', '🦄', '🛼', '🎢', '📚', '🎁'];
  const PURCHASE_EMOJIS = ['🍦', '🍬', '🧸', '🎬', '🚲', '🍕', '🛍️', '🎁'];

  /* ========================================================================
   * RUNTIME STATE
   * ======================================================================== */
  let state = null;
  let syncCfg = Sync.loadSyncConfig();
  let currentView = 'home';
  let parentUnlocked = false;
  let pinBuffer = '';
  let toastTimer = null;
  let extraIncomeMode = null; // 'chore' | 'gift'
  let selectedPurchaseEmoji = PURCHASE_EMOJIS[0];
  let selectedGoalEmoji = GOAL_EMOJIS[0];
  let pendingTransfer = null; // { dir, amount }
  let activeAdultChallenge = null;
  let autoJoinOnInit = false;
  let addingAnotherChild = false;
  let previousProfileId = null;
  let qrStream = null;
  let qrScanTimer = null;
  let pendingCloudPush = false;
  let lastAutoPullAt = 0;
  let cloudPullSeq = 0;
  let cloudPullInFlightProfile = null;

  // Active coin sorter session
  let sorter = {
    active: false,
    source: 'allowance',       // 'allowance' | 'chore' | 'gift'
    title: 'Veckopeng',
    emoji: '🪙',
    note: 'Veckopeng',
    pendingAllowanceId: null,
    remainingCoins: [],
    history: [],               // [{ kind: 'drop', coin, bucket } | { kind: 'split', from, parts }]
    spendTotal: 0,
    saveTotal: 0,
    selectedIndex: null,
    justSplitValue: null,
    committed: false
  };

  /* ========================================================================
   * DOM HELPERS
   * ======================================================================== */
  function $(id) {
    return document.getElementById(id);
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtKr(n) {
    const val = Math.round(Number(n) || 0);
    return val.toLocaleString('sv-SE') + ' kr';
  }

  function fmtDateShort(ts) {
    try {
      const d = new Date(ts);
      return d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });
    } catch (_) {
      return '';
    }
  }

  function fmtSlot(ts) {
    const d = new Date(ts);
    const dayName = WEEKDAYS_SV[d.getDay()];
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return dayName + ' ' + d.getDate() + '/' + (d.getMonth() + 1) + ' kl. ' + hh + ':' + mm;
  }

  function showToast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.add('hidden');
    }, ms || 2600);
  }

  function persistState(pushRemote) {
    Sync.saveLocalState(state);
    if (pushRemote !== false && syncCfg.scriptUrl && syncCfg.familyPin) {
      pushToCloudSilent();
    }
  }

  function setSyncPill(mode, text) {
    const pill = $('btn-sync-pill');
    pill.classList.remove('synced', 'syncing', 'error');
    if (mode === 'synced') pill.classList.add('synced');
    else if (mode === 'syncing') pill.classList.add('syncing');
    else if (mode === 'error') pill.classList.add('error');
    pill.textContent = text;
  }

  function adoptConflictServerState(serverState, toastMsg) {
    state = Engine.normalizeState(serverState);
    Engine.reconcileState(state);
    Sync.saveLocalState(state);
    pendingCloudPush = false;
    syncCfg.lastSyncedAt = Date.now();
    Sync.saveSyncConfig(syncCfg);
    setSyncPill('synced', 'Synkad');
    renderAll();
    if (!$('modal-parent').classList.contains('hidden')) {
      populateParentForms();
    }
    showToast(toastMsg || 'Nyare saldo hämtades från Google Sheets!', 3200);
  }

  async function pushToCloudSilent() {
    if (state.settings.simulationMode || (Number(state.simulatedOffsetDays) || 0) > 0) {
      setSyncPill('local', 'Testläge');
      return;
    }
    if (!Sync.isValidScriptUrl(syncCfg.scriptUrl) || !syncCfg.familyPin) {
      setSyncPill('local', 'Lokal');
      return;
    }
    const reqProfileId = Sync.listProfiles().activeId;
    setSyncPill('syncing', 'Synkar…');
    try {
      await Sync.pushToRemote(syncCfg.scriptUrl, syncCfg.familyPin, state);
      if (Sync.listProfiles().activeId !== reqProfileId || addingAnotherChild) return;
      pendingCloudPush = false;
      syncCfg.lastSyncedAt = Date.now();
      Sync.saveSyncConfig(syncCfg);
      setSyncPill('synced', 'Synkad');
    } catch (err) {
      if (Sync.listProfiles().activeId !== reqProfileId || addingAnotherChild) return;
      if (err && err.conflict && err.serverState) {
        adoptConflictServerState(err.serverState);
      } else {
        pendingCloudPush = true;
        setSyncPill('error', 'Offline');
      }
    }
  }

  async function pullFromCloud(silent, force) {
    if (!Sync.isValidScriptUrl(syncCfg.scriptUrl) || !syncCfg.familyPin) {
      setSyncPill('local', 'Lokal');
      return false;
    }
    const reqProfileId = Sync.listProfiles().activeId;
    if (cloudPullInFlightProfile && cloudPullInFlightProfile === reqProfileId) return false;
    const mySeq = ++cloudPullSeq;
    cloudPullInFlightProfile = reqProfileId;
    let shouldPushPending = false;
    setSyncPill('syncing', 'Hämtar…');
    try {
      const data = await Sync.pullFromRemote(syncCfg.scriptUrl, syncCfg.familyPin);
      if (Sync.listProfiles().activeId !== reqProfileId || addingAnotherChild || mySeq !== cloudPullSeq) {
        return false;
      }
      lastAutoPullAt = Date.now();
      if (data.state && typeof data.state === 'object') {
        const remoteState = Engine.normalizeState(data.state);
        const localTs = state ? (state.updatedAt || 0) : 0;
        const remoteTs = remoteState.updatedAt || 0;
        // Strict > for silent pulls so local-only lastViewedInterest/Bonus marks aren't overwritten
        if (force || !silent || remoteTs > localTs) {
          state = remoteState;
          Engine.reconcileState(state);
          Sync.saveLocalState(state);
          pendingCloudPush = false;
          renderAll();
          if (remoteTs > localTs && !$('modal-parent').classList.contains('hidden')) {
            populateParentForms();
          }
        } else if (silent && pendingCloudPush && localTs > remoteTs) {
          shouldPushPending = true;
        }
      }
      syncCfg.lastSyncedAt = Date.now();
      Sync.saveSyncConfig(syncCfg);
      setSyncPill('synced', 'Synkad');
      if (!silent) showToast('Saldo hämtat från Google Sheets!');
      return true;
    } catch (err) {
      if (Sync.listProfiles().activeId !== reqProfileId || addingAnotherChild || mySeq !== cloudPullSeq) {
        return false;
      }
      setSyncPill('error', 'Offline');
      if (!silent) showToast(err.message || 'Kunde inte hämta saldo.');
      return false;
    } finally {
      if (mySeq === cloudPullSeq) {
        cloudPullInFlightProfile = null;
      }
      if (shouldPushPending && Sync.listProfiles().activeId === reqProfileId && !addingAnotherChild) {
        pushToCloudSilent();
      }
    }
  }

  /* ========================================================================
   * NAVIGATION & RENDERING
   * ======================================================================== */
  function showView(name) {
    currentView = name;
    ['onboarding', 'home', 'save', 'sorter'].forEach(function (v) {
      $('view-' + v).classList.toggle('hidden', v !== name);
    });
    const showBack = name === 'save' || name === 'sorter' || (name === 'onboarding' && addingAnotherChild);
    $('btn-back').classList.toggle('hidden', !showBack);
    $('btn-parent').classList.toggle('hidden', name === 'onboarding');
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function renderTopbar() {
    const childName = state.profile.childName ? state.profile.childName.trim() : '';
    const birthdayCake = Engine.isBirthdayToday(state.profile.birthDate, Engine.getEffectiveNow(state)) ? ' 🎂' : '';
    if (childName) {
      const suffix = /s$/i.test(childName) ? '' : 's';
      $('app-title').textContent = childName + suffix + ' Barn-Banken' + birthdayCake;
    } else {
      $('app-title').textContent = 'Barn-Banken' + birthdayCake;
    }
    const profReg = Sync.listProfiles();
    $('btn-switch-child').classList.toggle('hidden', currentView === 'onboarding' || profReg.list.length <= 1);

    $('btn-sound').textContent = state.settings.soundEnabled ? '🔊' : '🔇';
    AudioFX.setEnabled(state.settings.soundEnabled);

    const offDays = Number(state.simulatedOffsetDays) || 0;
    const simBadge = $('sim-badge');
    if (offDays > 0) {
      simBadge.textContent = '🧪 Testtid +' + offDays + ' d';
      simBadge.classList.remove('hidden');
    } else if (state.settings.simulationMode) {
      simBadge.textContent = '🧪 Testläge';
      simBadge.classList.remove('hidden');
    } else {
      simBadge.classList.add('hidden');
    }

    if (state.settings.simulationMode) {
      setSyncPill('local', 'Testläge');
    } else if (Sync.isValidScriptUrl(syncCfg.scriptUrl) && syncCfg.familyPin) {
      if (syncCfg.lastSyncedAt) setSyncPill('synced', 'Synkad');
      else setSyncPill('local', 'Kopplad');
    } else {
      setSyncPill('local', 'Lokal');
    }
  }

  function renderHome() {
    // Scheduled allowance banner
    const banner = $('allowance-banner');
    const pending = state.pendingAllowances || [];
    if (pending.length > 0) {
      const first = pending[0];
      banner.classList.remove('hidden');
      $('allowance-banner-title').textContent = pending.length > 1
        ? 'Veckopeng väntar (' + pending.length + ' st)!'
        : 'Veckopengen är här!';
      $('allowance-banner-sub').textContent = '+' + first.amount + ' kr redo att dela upp';
    } else {
      banner.classList.add('hidden');
    }

    // Spend bucket
    const spendBal = Math.round(state.spendBalance || 0);
    $('home-spend-balance').textContent = spendBal.toLocaleString('sv-SE');
    const miniCoinsWrap = $('home-spend-coins');
    const coinVal = state.settings.coinValue || 10;
    const numVisualCoins = Math.min(12, Math.floor(spendBal / coinVal));
    let coinsHtml = '';
    for (let i = 0; i < numVisualCoins; i++) {
      coinsHtml += '<span class="mini-coin">' + esc(coinVal) + '</span>';
    }
    miniCoinsWrap.innerHTML = coinsHtml;

    // Save bucket
    const saveTotal = Engine.getSaveTotal(state);
    $('home-save-balance').textContent = saveTotal.toLocaleString('sv-SE');

    const unseen = Engine.getUnseenSaveGains(state);
    $('home-save-new-badge').classList.toggle('hidden', !unseen.hasAny);

    const pendingBonus = Engine.getPendingBonusTotal(state);
    const eggBadge = $('home-save-egg-badge');
    if (pendingBonus > 0) {
      eggBadge.textContent = '🥚 +' + pendingBonus + ' kr';
      eggBadge.classList.remove('hidden');
    } else {
      eggBadge.classList.add('hidden');
    }

    // Goal mini progress
    const goal = state.save.goal;
    const target = Math.max(1, Math.round(goal.targetAmount || 400));
    const pct = Math.min(100, Math.round((saveTotal / target) * 100));
    $('home-goal-title').textContent = goal.emoji + ' ' + goal.name;
    $('home-goal-progress-text').textContent = saveTotal + ' / ' + target + ' kr';
    $('home-goal-bar').style.width = pct + '%';

    // Next payout note
    const sched = state.settings.allowanceSchedule;
    if (sched && sched.enabled) {
      const nextTs = Engine.getNextScheduledSlot(sched.weekday, sched.time, Engine.getEffectiveNow(state));
      $('home-next-payout').textContent = 'Nästa: ' + fmtSlot(nextTs);
    } else {
      $('home-next-payout').textContent = '';
    }

    // Recent transactions (max 4 on Home; tap card to view all)
    const allTxs = state.transactions || [];
    const txs = allTxs.slice(0, 4);
    const list = $('home-history-list');
    const empty = $('home-history-empty');
    const more = $('home-history-more');
    const card = $('card-history');

    if (allTxs.length === 0) {
      list.innerHTML = '';
      empty.classList.remove('hidden');
      more.classList.add('hidden');
      card.classList.remove('clickable');
    } else {
      empty.classList.add('hidden');
      card.classList.add('clickable');
      list.innerHTML = renderTxItems(txs);
      if (allTxs.length > 4) {
        more.textContent = 'Visa alla ' + allTxs.length + ' händelser →';
        more.classList.remove('hidden');
      } else {
        more.textContent = 'Tryck för att visa alla händelser →';
        more.classList.remove('hidden');
      }
    }
  }

  function renderTxItems(txs) {
    return txs.map(function (tx) {
      const cls = tx.type === 'transfer' ? 'neu' : (tx.amount >= 0 ? 'pos' : 'neg');
      const prefix = tx.type === 'transfer' ? '' : (tx.amount >= 0 ? '+' : '');
      return (
        '<li class="tx-item">' +
          '<div class="tx-left">' +
            '<span class="tx-emoji" aria-hidden="true">' + esc(tx.emoji) + '</span>' +
            '<div class="tx-text">' +
              '<span class="tx-note">' + esc(tx.note) + '</span>' +
              '<span class="tx-date">' + esc(fmtDateShort(tx.date)) + '</span>' +
            '</div>' +
          '</div>' +
          '<span class="tx-amount ' + cls + '">' + esc(prefix + fmtKr(tx.amount)) + '</span>' +
        '</li>'
      );
    }).join('');
  }

  function openHistoryModal() {
    const allTxs = state.transactions || [];
    if (allTxs.length === 0) return;
    $('all-history-list').innerHTML = renderTxItems(allTxs);
    $('modal-history').classList.remove('hidden');
    AudioFX.playClick();
  }

  function renderSaveView(showFlash) {
    const saveTotal = Engine.getSaveTotal(state);
    const own = Math.round(state.save.ownSavings || 0);
    const bonus = Math.round(state.save.bonusEarned || 0);
    const interest = Math.round(state.save.interestEarned || 0);
    const bonusPct = Math.round((state.settings.bonusRate || 0) * 100);

    // Unseen flash celebration
    const flashEl = $('save-flash-banner');
    if (showFlash) {
      const unseen = Engine.getUnseenSaveGains(state);
      if (unseen.hasAny) {
        const lines = [];
        if (unseen.unseenBonus > 0) {
          lines.push('<strong>🐣 +' + unseen.unseenBonus + ' kr sparbonus kläcktes!</strong>');
        }
        if (unseen.unseenInterest > 0) {
          lines.push('<strong>⚡ +' + unseen.unseenInterest + ' kr i ränta sedan sist!</strong>');
        }
        lines.push('<span>Dina pengar växer när du väntar!</span>');
        $('save-flash-content').innerHTML = lines.join('');
        flashEl.classList.remove('hidden');
        if (unseen.unseenBonus > 0) AudioFX.playHatch();
        else AudioFX.playSparkle();
        Engine.markSaveViewed(state);
        persistState(false);
      } else {
        flashEl.classList.add('hidden');
      }
    }

    $('save-total-balance').textContent = saveTotal.toLocaleString('sv-SE');
    $('save-own-val').textContent = fmtKr(own);
    $('save-bonus-label').textContent = 'Bonus (' + bonusPct + ' %)';
    $('save-bonus-val').textContent = fmtKr(bonus);
    $('save-interest-val').textContent = fmtKr(interest);

    // 3-color bar
    if (saveTotal > 0) {
      const pOwn = (own / saveTotal) * 100;
      const pBonus = (bonus / saveTotal) * 100;
      const pInt = Math.max(0, 100 - pOwn - pBonus);
      $('seg-own').style.width = pOwn.toFixed(1) + '%';
      $('seg-bonus').style.width = pBonus.toFixed(1) + '%';
      $('seg-interest').style.width = pInt.toFixed(1) + '%';
    } else {
      $('seg-own').style.width = '100%';
      $('seg-bonus').style.width = '0%';
      $('seg-interest').style.width = '0%';
    }

    // Current monthly interest estimate
    const monthly = Engine.computeMonthlyInterest(saveTotal, state.settings.interestTiers);
    const tiers = state.settings.interestTiers;
    const tierDesc = tiers.map(function (t, idx) {
      const pct = Math.round(t.monthlyRate * 1000) / 10;
      if (t.upTo === null) return 'över ' + (tiers[idx - 1] ? tiers[idx - 1].upTo : 0) + ' kr: ' + pct + ' %';
      return (idx === 0 ? '0–' : (tiers[idx - 1].upTo + 1) + '–') + t.upTo + ' kr: ' + pct + ' %';
    }).join(' · ');
    $('save-rate-info').textContent =
      '⚡ Just nu växer ditt sparande med ca ' + Math.round(monthly) + ' kr/mån (' + tierDesc + ')';

    // Pending bonus eggs
    const effNow = Engine.getEffectiveNow(state);
    const pendingLots = (state.save.lots || []).filter(function (l) {
      return l.bonusStatus === 'pending' && l.pendingBonus > 0;
    });
    const eggsCard = $('card-pending-eggs');
    if (pendingLots.length === 0) {
      eggsCard.classList.add('hidden');
    } else {
      eggsCard.classList.remove('hidden');
      $('pending-eggs-total').textContent = '+' + Engine.getPendingBonusTotal(state) + ' kr';
      $('pending-eggs-list').innerHTML = pendingLots.map(function (lot) {
        const matDays = lot.maturityDays || state.settings.bonusMaturityDays;
        const elapsedDays = Math.max(0, (effNow - lot.depositedAt) / Engine.MS_PER_DAY);
        const daysLeft = Math.max(1, Math.ceil(matDays - elapsedDays));
        const pct = Math.min(100, Math.round((elapsedDays / matDays) * 100));
        const srcLabel = lot.source === 'chore' ? '🧹 Hemmajobb' : '🪙 Veckopeng';
        return (
          '<li class="egg-item">' +
            '<div class="egg-item-top">' +
              '<span>🥚 +' + esc(lot.pendingBonus) + ' kr (' + srcLabel + ' ' + esc(lot.remainingAmount) + ' kr)</span>' +
              '<span>om ' + daysLeft + ' ' + (daysLeft === 1 ? 'dag' : 'dagar') + '</span>' +
            '</div>' +
            '<div class="progress-track">' +
              '<div class="progress-fill" style="width:' + pct + '%;background:linear-gradient(90deg,#f2b705,#ff9800)"></div>' +
            '</div>' +
          '</li>'
        );
      }).join('');
    }

    // Savings goal showcase
    const goal = state.save.goal;
    const target = Math.max(1, Math.round(goal.targetAmount || 400));
    const goalPct = Math.min(100, Math.round((saveTotal / target) * 100));
    const left = Math.max(0, target - saveTotal);
    $('goal-display-emoji').textContent = goal.emoji;
    $('goal-display-name').textContent = goal.name;
    $('goal-display-nums').textContent = saveTotal + ' av ' + target + ' kr';
    $('goal-display-bar').style.width = goalPct + '%';
    $('goal-display-left').textContent = left > 0 ? left + ' kr kvar till målet!' : '🎉 Målet är nått!';
  }

  function renderAll() {
    renderTopbar();
    if (!state.profile.onboarded) {
      showView('onboarding');
      return;
    }
    renderHome();
    if (currentView === 'save') renderSaveView(false);
    if (currentView === 'onboarding') showView('home');
  }

  /* ========================================================================
   * GOAL EDITOR (NO PIN REQUIRED — LIVE PROGRESS METER)
   * ======================================================================== */
  function updateGoalLivePreview() {
    const saveTotal = Engine.getSaveTotal(state);
    const name = $('goal-input-name').value.trim() || 'Mitt sparmål';
    const target = Math.max(10, Math.round(Number($('goal-input-target').value) || 10));
    const pct = Math.min(100, Math.round((saveTotal / target) * 100));
    const left = Math.max(0, target - saveTotal);

    $('goal-prev-emoji').textContent = selectedGoalEmoji;
    $('goal-prev-name').textContent = name;
    $('goal-prev-nums').textContent = saveTotal + ' av ' + target + ' kr';
    $('goal-prev-bar').style.width = pct + '%';
    $('goal-prev-left').textContent = left > 0 ? left + ' kr kvar' : '🎉 Du har redan råd!';
  }

  function openGoalModal() {
    const goal = state.save.goal;
    selectedGoalEmoji = goal.emoji || '🧱';
    $('goal-input-name').value = goal.name || '';
    $('goal-input-target').value = goal.targetAmount || 400;
    $('goal-input-slider').value = Math.min(2000, Math.max(20, goal.targetAmount || 400));

    $('goal-emoji-grid').innerHTML = GOAL_EMOJIS.map(function (em) {
      return '<button type="button" class="emoji-opt' + (em === selectedGoalEmoji ? ' active' : '') + '" data-emoji="' + em + '">' + em + '</button>';
    }).join('');

    updateGoalLivePreview();
    $('modal-goal').classList.remove('hidden');
    AudioFX.playClick();
  }

  /* ========================================================================
   * COIN SORTER (DRAG-AND-DROP WITH POINTER EVENTS + TAP FALLBACK)
   * ======================================================================== */
  function startSorter(opts) {
    const coinVal = state.settings.coinValue || 10;
    const coins = Engine.makeCoins(opts.amount, coinVal);
    sorter = {
      active: true,
      source: opts.source || 'allowance',
      title: opts.title || 'Veckopeng',
      emoji: opts.emoji || '🪙',
      note: opts.note || opts.title || 'Veckopeng',
      pendingAllowanceId: opts.pendingAllowanceId || null,
      remainingCoins: coins,
      history: [],
      spendTotal: 0,
      saveTotal: 0,
      selectedIndex: null,
      justSplitValue: null,
      committed: false
    };

    const bonusEligible = sorter.source === 'allowance' || sorter.source === 'chore';
    const bonusPct = Math.round((state.settings.bonusRate || 0) * 100);
    $('sorter-emoji').textContent = sorter.emoji;
    $('sorter-title').textContent = sorter.title;
    $('sorter-sub').textContent = 'Dra pengar (eller tryck på knappen under hinken)';
    $('sorter-bonus-pct').textContent = bonusPct + ' %';
    $('sorter-bonus-hint').classList.toggle('hidden', !bonusEligible || bonusPct <= 0);

    // Ensure Parent Menu is locked when handing device to child
    parentUnlocked = false;
    $('modal-parent').classList.add('hidden');

    showView('sorter');
    renderSorter();
  }

  function spawnFloatPop(anchorEl, text) {
    const rect = anchorEl.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.className = 'float-pop';
    pop.textContent = text;
    pop.style.left = (rect.left + rect.width / 2) + 'px';
    pop.style.top = (rect.top + 8) + 'px';
    document.body.appendChild(pop);
    setTimeout(function () { pop.remove(); }, 1200);
  }

  function dropCoinAt(index, bucket) {
    if (!sorter.active || sorter.committed) return;
    if (index < 0 || index >= sorter.remainingCoins.length) return;

    const coin = sorter.remainingCoins.splice(index, 1)[0];
    sorter.history.push({ kind: 'drop', coin: coin, bucket: bucket });
    sorter.selectedIndex = null;

    if (bucket === 'spend') {
      sorter.spendTotal += coin;
      AudioFX.playCoin();
    } else {
      sorter.saveTotal += coin;
      const bonusEligible = sorter.source === 'allowance' || sorter.source === 'chore';
      const bonusVal = bonusEligible ? Math.round(coin * (state.settings.bonusRate || 0)) : 0;
      if (bonusVal > 0) {
        AudioFX.playBonusEgg();
        spawnFloatPop($('drop-save'), '🥚 +' + bonusVal + ' kr väntar!');
      } else {
        AudioFX.playCoin();
      }
    }

    if (sorter.remainingCoins.length === 0) {
      commitSorterResult();
    }
    renderSorter();
  }

  function commitSorterResult() {
    if (sorter.committed) return;
    sorter.committed = true;
    Engine.depositSplit(state, {
      spendAmount: sorter.spendTotal,
      saveAmount: sorter.saveTotal,
      source: sorter.source,
      note: sorter.note,
      emoji: sorter.emoji,
      pendingAllowanceId: sorter.pendingAllowanceId
    });
    persistState(true);
    AudioFX.playHatch();
  }

  function getSplittableBillIndex() {
    const coinVal = state.settings.coinValue || 10;
    if (sorter.selectedIndex !== null && sorter.selectedIndex < sorter.remainingCoins.length) {
      const selVal = sorter.remainingCoins[sorter.selectedIndex];
      if (Engine.splitBill(selVal, coinVal)) return sorter.selectedIndex;
    }
    // Otherwise pick the smallest splittable bill (50 -> 100 -> 500)
    let bestIdx = -1;
    let bestVal = Infinity;
    for (let i = 0; i < sorter.remainingCoins.length; i++) {
      const v = sorter.remainingCoins[i];
      if (v >= 50 && v < bestVal && Engine.splitBill(v, coinVal)) {
        bestVal = v;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  function renderSorter() {
    const remainingKr = sorter.remainingCoins.reduce(function (a, b) { return a + b; }, 0);
    $('sorter-remaining-kr').textContent = fmtKr(remainingKr);
    $('sorter-spend-total').textContent = '+' + fmtKr(sorter.spendTotal);
    $('sorter-save-total').textContent = '+' + fmtKr(sorter.saveTotal);
    $('btn-sorter-undo').disabled = sorter.history.length === 0 || sorter.committed;

    // Show dynamic "Växla" button when a bill can be broken down
    const splitBtn = $('btn-sorter-split');
    const splitIdx = !sorter.committed && sorter.remainingCoins.length <= 16
      ? getSplittableBillIndex()
      : -1;
    if (splitIdx !== -1) {
      const val = sorter.remainingCoins[splitIdx];
      const parts = Engine.splitBill(val, state.settings.coinValue || 10);
      splitBtn.textContent = '💱 Växla ' + val + ' → ' + parts.length + '×' + parts[0] + ' kr';
      splitBtn.classList.remove('hidden');
    } else {
      splitBtn.classList.add('hidden');
    }

    const bonusEligible = sorter.source === 'allowance' || sorter.source === 'chore';
    const eggTotal = bonusEligible ? Math.round(sorter.saveTotal * (state.settings.bonusRate || 0)) : 0;
    const eggEl = $('sorter-save-egg-total');
    if (eggTotal > 0) {
      eggEl.textContent = '🥚 +' + eggTotal + ' kr väntar';
      eggEl.classList.remove('hidden');
    } else {
      eggEl.classList.add('hidden');
    }

    const tray = $('coin-tray');
    const doneBox = $('sorter-done-box');

    if (sorter.remainingCoins.length === 0) {
      tray.classList.add('hidden');
      doneBox.classList.remove('hidden');
      const bonusNote = eggTotal > 0
        ? ' Dessutom väntar 🥚 +' + eggTotal + ' kr i sparbonus om ' + state.settings.bonusMaturityDays + ' dagar!'
        : '';
      $('sorter-done-summary').textContent =
        'Spendera fick +' + sorter.spendTotal + ' kr och Spara fick +' + sorter.saveTotal + ' kr.' + bonusNote;
      $('btn-tap-spend').disabled = true;
      $('btn-tap-save').disabled = true;
    } else {
      tray.classList.remove('hidden');
      doneBox.classList.add('hidden');
      $('btn-tap-spend').disabled = false;
      $('btn-tap-save').disabled = false;

      tray.innerHTML = sorter.remainingCoins.map(function (val, idx) {
        const isBill = val >= 50;
        const billClass = isBill
          ? (' bill ' + (val >= 500 ? 'bill-500' : (val >= 100 ? 'bill-100' : 'bill-50')))
          : '';
        const splitPop = sorter.justSplitValue === val ? ' just-split' : '';
        const cls = 'coin' + billClass + splitPop + (idx === sorter.selectedIndex ? ' selected' : '');
        const label = (isBill ? 'Sedel ' : 'Mynt ') + val + ' kronor';
        return '<div class="' + cls + '" data-idx="' + idx + '" role="button" tabindex="0" aria-label="' + label + '">' + val + ' kr</div>';
      }).join('');
      sorter.justSplitValue = null;

      tray.querySelectorAll('.coin').forEach(bindCoinPointer);
    }
  }

  function bindCoinPointer(el) {
    el.addEventListener('pointerdown', function (e) {
      if (sorter.committed) return;
      e.preventDefault();
      const idx = Number(el.dataset.idx);
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      let ghost = null;

      try { el.setPointerCapture(e.pointerId); } catch (_) {}

      function moveHandler(ev) {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!dragging && Math.hypot(dx, dy) > 8) {
          dragging = true;
          ghost = el.cloneNode(true);
          ghost.classList.add('dragging');
          ghost.style.width = el.offsetWidth + 'px';
          ghost.style.height = el.offsetHeight + 'px';
          document.body.appendChild(ghost);
          el.style.opacity = '0.25';
        }
        if (dragging && ghost) {
          ghost.style.left = (ev.clientX - el.offsetWidth / 2) + 'px';
          ghost.style.top = (ev.clientY - el.offsetHeight / 2) + 'px';
          highlightDropZone(ev.clientX, ev.clientY);
        }
      }

      function upHandler(ev) {
        el.removeEventListener('pointermove', moveHandler);
        el.removeEventListener('pointerup', upHandler);
        el.removeEventListener('pointercancel', upHandler);
        if (ghost) ghost.remove();
        el.style.opacity = '';

        const targetBucket = dragging ? getDropZoneAt(ev.clientX, ev.clientY) : null;
        $('drop-spend').classList.remove('drag-over');
        $('drop-save').classList.remove('drag-over');

        if (targetBucket) {
          dropCoinAt(idx, targetBucket);
        } else if (!dragging) {
          // Simple tap selects coin for button placement
          sorter.selectedIndex = sorter.selectedIndex === idx ? null : idx;
          AudioFX.playClick();
          renderSorter();
        }
      }

      el.addEventListener('pointermove', moveHandler);
      el.addEventListener('pointerup', upHandler);
      el.addEventListener('pointercancel', upHandler);
    });
  }

  function getDropZoneAt(x, y) {
    const zones = [$('drop-spend'), $('drop-save')];
    for (const z of zones) {
      const r = z.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return z.dataset.bucket;
      }
    }
    return null;
  }

  function highlightDropZone(x, y) {
    const hit = getDropZoneAt(x, y);
    $('drop-spend').classList.toggle('drag-over', hit === 'spend');
    $('drop-save').classList.toggle('drag-over', hit === 'save');
  }

  /* ========================================================================
   * PIN KEYPAD & PARENT MENU
   * ======================================================================== */
  function openPinModal() {
    pinBuffer = '';
    updatePinDots();
    $('pin-error').classList.add('hidden');
    $('modal-pin').classList.remove('hidden');
  }

  function updatePinDots() {
    const dots = $('pin-dots').querySelectorAll('span');
    dots.forEach(function (dot, idx) {
      dot.classList.toggle('filled', idx < pinBuffer.length);
    });
  }

  function submitPinDigit(d) {
    if (pinBuffer.length >= 4) return;
    pinBuffer += d;
    AudioFX.playClick();
    updatePinDots();
    if (pinBuffer.length === 4) {
      if (Engine.hashPin(pinBuffer) === state.settings.pinHash) {
        syncCfg.familyPin = pinBuffer;
        Sync.saveSyncConfig(syncCfg);
        $('modal-pin').classList.add('hidden');
        parentUnlocked = true;
        openParentMenu();
      } else {
        $('pin-error').classList.remove('hidden');
        setTimeout(function () {
          pinBuffer = '';
          updatePinDots();
        }, 380);
      }
    }
  }

  function openParentMenu() {
    populateParentForms();
    renderQrPreview();
    $('modal-parent').classList.remove('hidden');
    if (
      state && state.profile.onboarded &&
      !state.settings.simulationMode &&
      Sync.isValidScriptUrl(syncCfg.scriptUrl) &&
      syncCfg.familyPin &&
      !pendingCloudPush &&
      (Date.now() - lastAutoPullAt > 4000)
    ) {
      pullFromCloud(true);
    }
  }

  function populateParentForms() {
    const childLabel = state.profile.childName ? state.profile.childName.trim() : 'Aktivt barn';
    $('parent-active-child').textContent = 'Aktiv profil: ' + childLabel;

    const schedQuick = state.settings.allowanceSchedule;
    $('lbl-quick-allowance').textContent = schedQuick && schedQuick.enabled
      ? 'Auto · ' + WEEKDAYS_SV[schedQuick.weekday].slice(0, 3) + ' ' + (schedQuick.time || '09:00')
      : 'Pausad · Ställ in';

    // Purchase emojis
    $('purchase-emoji-grid').innerHTML = PURCHASE_EMOJIS.map(function (em) {
      return '<button type="button" class="emoji-opt' + (em === selectedPurchaseEmoji ? ' active' : '') + '" data-emoji="' + em + '">' + em + '</button>';
    }).join('');
    updatePurchaseWarning();
    updateTransferWarning();

    // Settings
    $('set-name').value = state.profile.childName || '';
    $('set-birthdate').value = state.profile.birthDate || '';
    updateAgeCalcLabel();
    $('set-allowance').value = state.settings.weeklyAllowance;
    $('set-coin').value = state.settings.coinValue;

    const sched = state.settings.allowanceSchedule;
    $('set-sched-enabled').checked = Boolean(sched.enabled);
    $('set-sched-weekday').value = String(sched.weekday);
    $('set-sched-time').value = sched.time || '09:00';
    const nextTs = Engine.getNextScheduledSlot(sched.weekday, sched.time, Engine.getEffectiveNow(state));
    $('set-sched-next').textContent = sched.enabled
      ? 'Nästa automatiska utdelning: ' + fmtSlot(nextTs)
      : 'Automatisk veckopeng är pausad.';

    $('set-bonus-pct').value = Math.round((state.settings.bonusRate || 0) * 100);
    $('set-bonus-days').value = state.settings.bonusMaturityDays;

    const tiers = state.settings.interestTiers;
    $('set-t1-cap').value = tiers[0] ? tiers[0].upTo : 200;
    $('set-t1-rate').value = tiers[0] ? Math.round(tiers[0].monthlyRate * 1000) / 10 : 10;
    $('set-t2-cap').value = tiers[1] ? tiers[1].upTo : 1000;
    $('set-t2-rate').value = tiers[1] ? Math.round(tiers[1].monthlyRate * 1000) / 10 : 5;
    $('set-t3-rate').value = tiers[2] ? Math.round(tiers[2].monthlyRate * 1000) / 10 : 2;
    $('set-new-pin').value = '';

    const hasSheetForPin = Sync.isValidScriptUrl(syncCfg.scriptUrl);
    const pinCb = $('set-pin-enabled');
    if (hasSheetForPin) {
      pinCb.checked = true;
      pinCb.disabled = true;
      $('set-pin-note').textContent = 'Alltid aktiv när Google Sheets-synk används.';
    } else {
      pinCb.checked = Boolean(state.settings.pinEnabled);
      pinCb.disabled = false;
      $('set-pin-note').textContent = pinCb.checked
        ? 'Skyddar föräldramenyn med din 4-siffriga PIN.'
        : 'PIN är avstängd — föräldramenyn öppnas direkt i lokalt läge.';
    }

    // Sync & Simulator (hard-disabled when Google Sheets is connected or not opted in)
    $('sync-script-url').value = syncCfg.scriptUrl || '';
    $('sim-status-text').innerHTML = '<strong>Simulerad förskjutning:</strong> ' + (state.simulatedOffsetDays || 0) + ' dagar';
    const hasSheetUrl = Sync.isValidScriptUrl(syncCfg.scriptUrl);
    const canSimulate = Boolean(state.settings.simulationMode) && !hasSheetUrl;
    $('sim-panel').classList.toggle('hidden', !canSimulate);
    $('sim-locked-msg').classList.toggle('hidden', canSimulate);
    if (canSimulate) {
      $('sync-status-msg').textContent = 'Simuleringsläge är aktivt — Google Sheets-synk är spärrad.';
    } else if (syncCfg.lastSyncedAt) {
      const d = new Date(syncCfg.lastSyncedAt);
      $('sync-status-msg').textContent = 'Senast synkad: ' + d.toLocaleString('sv-SE');
    } else {
      $('sync-status-msg').textContent = syncCfg.scriptUrl ? 'Redo att synka.' : 'Kör lokalt i webbläsaren.';
    }
  }

  function updateAgeCalcLabel() {
    const val = $('set-birthdate').value;
    const yrs = Engine.getAgeYears(val, Engine.getEffectiveNow(state));
    $('set-age-calc').textContent = yrs !== null ? '(' + yrs + ' år)' : '';
  }

  function openResetConfirmModal() {
    const spend = Math.round(state.spendBalance || 0);
    const save = Engine.getSaveTotal(state);
    const txCount = (state.transactions || []).length;
    $('reset-summary').innerHTML =
      'Spendera: ' + esc(fmtKr(spend)) + ' · Spara: ' + esc(fmtKr(save)) +
      '<br/>Antal sparade händelser: ' + txCount;

    const hasSheet = Sync.isValidScriptUrl(syncCfg.scriptUrl);
    if (hasSheet) {
      $('reset-archive-info').textContent =
        'Ditt Google Kalkylark arkiveras först till en ny flik döpt till "Borttaget_ÅÅÅÅ-MM-DD_HHMM" — ingen historik raderas permanent. Om du är offline avbryts nollställningen.';
      $('reset-local-backup-wrap').classList.add('hidden');
    } else {
      $('reset-archive-info').textContent =
        'Du kör lokalt utan Google Sheets. Du kan spara en JSON-backup innan allt rensas.';
      $('reset-local-backup-wrap').classList.remove('hidden');
    }

    const needPin = Boolean(state.settings.pinEnabled) || Sync.isValidScriptUrl(syncCfg.scriptUrl);
    $('reset-pin-field').classList.toggle('hidden', !needPin);
    $('chk-reset-backup').checked = true;
    $('chk-reset-understand').checked = false;
    $('reset-pin-input').value = '';
    $('reset-error').classList.add('hidden');
    $('btn-reset-confirm').textContent = 'Bekräfta nollställning';
    $('btn-reset-confirm').disabled = true;
    $('modal-reset-confirm').classList.remove('hidden');
  }

  function updateResetConfirmButton() {
    const needPin = Boolean(state.settings.pinEnabled) || Sync.isValidScriptUrl(syncCfg.scriptUrl);
    const ok = $('chk-reset-understand').checked && (!needPin || /^\d{4}$/.test($('reset-pin-input').value.trim()));
    $('btn-reset-confirm').disabled = !ok;
  }

  function refreshAdultChallenge() {
    activeAdultChallenge = Engine.generateAdultChallenge();
    $('forgot-math-question').textContent = activeAdultChallenge.question;
    $('forgot-math-answer').value = '';
  }

  function openProfilesModal() {
    const reg = Sync.listProfiles();
    const listEl = $('profiles-list');
    if (reg.list.length === 0) {
      listEl.innerHTML = '<li class="muted small-text">Inga sparade barn ännu.</li>';
    } else {
      listEl.innerHTML = reg.list.map(function (p) {
        const isActive = p.id === reg.activeId;
        const icon = Sync.isValidScriptUrl(p.scriptUrl) ? '☁️' : '📱';
        const nm = p.childName || 'Barn';
        return (
          '<li>' +
            '<button type="button" class="profile-item' + (isActive ? ' active' : '') + '" data-pid="' + esc(p.id) + '">' +
              '<span>' + icon + ' ' + esc(nm) + '</span>' +
              '<span>' + (isActive ? 'Aktiv ✓' : 'Byt →') + '</span>' +
            '</button>' +
          '</li>'
        );
      }).join('');
    }
    $('modal-profiles').classList.remove('hidden');
    AudioFX.playClick();
  }

  function switchToProfile(id) {
    if (!Sync.setActiveProfile(id)) return;
    addingAnotherChild = false;
    previousProfileId = null;
    pendingCloudPush = false;
    lastAutoPullAt = 0;
    syncCfg = Sync.loadSyncConfig();
    const saved = Sync.loadLocalState();
    state = saved ? Engine.normalizeState(saved) : Engine.createDefaultState();
    if (state.profile.onboarded) {
      Engine.reconcileState(state);
      Sync.saveLocalState(state);
      showView('home');
    } else {
      showView('onboarding');
    }
    parentUnlocked = false;
    $('modal-profiles').classList.add('hidden');
    $('modal-parent').classList.add('hidden');
    renderAll();
    if (state.profile.onboarded && Sync.isValidScriptUrl(syncCfg.scriptUrl) && syncCfg.familyPin) {
      pullFromCloud(true);
    }
  }

  function openForgotPinModal() {
    $('modal-pin').classList.add('hidden');
    $('forgot-error').classList.add('hidden');
    const hasSheet = Sync.isValidScriptUrl(syncCfg.scriptUrl);
    $('forgot-cloud-box').classList.toggle('hidden', !hasSheet);
    $('forgot-local-box').classList.toggle('hidden', hasSheet);
    if (hasSheet) {
      $('forgot-cloud-pin').value = '';
    } else {
      $('forgot-local-new-pin').value = '';
      refreshAdultChallenge();
    }
    $('modal-forgot-pin').classList.remove('hidden');
    AudioFX.playClick();
  }

  function updatePurchaseWarning() {
    const bucket = document.querySelector('input[name="p-bucket"]:checked').value;
    const amt = Math.round(Number($('purchase-amount').value) || 0);
    const box = $('purchase-warning');
    if (bucket !== 'save' || amt <= 0) {
      box.classList.add('hidden');
      return;
    }
    const prev = Engine.previewSaveWithdrawal(state, amt);
    if (!prev.valid) {
      box.textContent = 'Det finns bara ' + fmtKr(prev.total) + ' i Spara-hinken.';
      box.classList.remove('hidden');
    } else if (prev.lostPendingBonus > 0) {
      box.textContent = '⚠️ Om du tar ut detta nu tas ' + fmtKr(prev.lostPendingBonus) + ' i väntande bonus bort.';
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }

  function updateTransferWarning() {
    const dir = document.querySelector('input[name="t-dir"]:checked').value;
    const amt = Math.round(Number($('transfer-amount').value) || 0);
    const box = $('transfer-warning');
    if (dir !== 'save-to-spend' || amt <= 0) {
      box.classList.add('hidden');
      return;
    }
    const prev = Engine.previewSaveWithdrawal(state, amt);
    if (!prev.valid) {
      box.textContent = 'Det finns bara ' + fmtKr(prev.total) + ' i Spara-hinken.';
      box.classList.remove('hidden');
    } else if (prev.lostPendingBonus > 0) {
      box.textContent = '⚠️ Flytt innan mognadstid tar bort ' + fmtKr(prev.lostPendingBonus) + ' i väntande bonus.';
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }

  function renderQrPreview() {
    const box = $('qr-container');
    if (!Sync.isValidScriptUrl(syncCfg.scriptUrl)) {
      box.innerHTML = '<span class="muted small-text">Klistra in en giltig Apps Script-URL ovan för att skapa QR-kod.</span>';
      return;
    }
    try {
      const includePin = $('chk-share-pin').checked;
      const link = Sync.buildShareLink({
        scriptUrl: syncCfg.scriptUrl,
        childName: state.profile.childName,
        birthDate: state.profile.birthDate,
        includePin: includePin,
        pin: syncCfg.familyPin
      });
      box.innerHTML = QR.toSvg(link, { size: 200, margin: 4 });
      if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
        box.innerHTML += '<div class="qr-local-warn">⚠️ Du kör på localhost — öppna via GitHub Pages innan du skannar QR-koden med mobilen (eller klistra in Apps Script-URL:en direkt).</div>';
      }
    } catch (err) {
      box.innerHTML = '<span class="muted small-text">Länken är för lång för QR-kod. Använd kopiera-knappen nedan.</span>';
    }
  }

  function setOnboardingMode(mode) {
    const isJoin = mode === 'join';
    $('btn-ob-mode-new').classList.toggle('active', !isJoin);
    $('btn-ob-mode-new').setAttribute('aria-selected', String(!isJoin));
    $('btn-ob-mode-join').classList.toggle('active', isJoin);
    $('btn-ob-mode-join').setAttribute('aria-selected', String(isJoin));
    $('form-onboarding').classList.toggle('hidden', isJoin);
    $('form-onboarding-join').classList.toggle('hidden', !isJoin);
    if (!isJoin) stopQrScanner();
  }

  function stopQrScanner() {
    clearTimeout(qrScanTimer);
    qrScanTimer = null;
    if (qrStream) {
      qrStream.getTracks().forEach(function (t) { t.stop(); });
      qrStream = null;
    }
    const video = $('qr-video');
    if (video) video.srcObject = null;
    const box = $('qr-scanner-box');
    if (box) box.classList.add('hidden');
  }

  async function startQrScanner() {
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Skanna QR-koden med mobilens vanliga kamera-app, eller klistra in delningslänken.', 3800);
      return;
    }
    try {
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      qrStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false
      });
      const video = $('qr-video');
      video.srcObject = qrStream;
      await video.play();
      $('qr-scanner-box').classList.remove('hidden');

      async function scanFrame() {
        if (!qrStream) return;
        try {
          const codes = await detector.detect(video);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            const raw = codes[0].rawValue.trim();
            const parsed = Sync.parseSharePayload(raw);
            if (parsed && Sync.isValidScriptUrl(parsed.scriptUrl)) {
              $('join-link').value = parsed.scriptUrl;
              if (parsed.pin && /^\d{4}$/.test(parsed.pin)) {
                $('join-pin').value = parsed.pin;
              }
            } else {
              $('join-link').value = raw;
            }
            stopQrScanner();
            AudioFX.playCoin();
            showToast('QR-kod läst!');
            return;
          }
        } catch (_) {}
        qrScanTimer = setTimeout(scanFrame, 260);
      }
      scanFrame();
    } catch (_) {
      stopQrScanner();
      showToast('Kunde inte öppna kameran. Klistra in delningslänken manuellt.');
    }
  }

  async function performJoinFamily(rawLink, rawPin) {
    const errEl = $('join-error');
    const submitBtn = $('btn-join-submit');
    errEl.classList.add('hidden');

    const parsed = Sync.parseSharePayload(rawLink);
    if (!parsed || !Sync.isValidScriptUrl(parsed.scriptUrl)) {
      errEl.textContent = 'Ogiltig delningslänk eller Apps Script-URL (ska sluta på /exec).';
      errEl.classList.remove('hidden');
      return false;
    }
    const pin = (rawPin && /^\d{4}$/.test(rawPin)) ? rawPin : (parsed.pin || '');
    if (!/^\d{4}$/.test(pin)) {
      errEl.textContent = 'Skriv in din 4-siffriga föräldra-PIN.';
      errEl.classList.remove('hidden');
      return false;
    }

    stopQrScanner();
    submitBtn.disabled = true;
    submitBtn.textContent = 'Hämtar från Google Sheets…';

    try {
      const data = await Sync.pullFromRemote(parsed.scriptUrl, pin);
      if (!data.state || !data.state.profile || !data.state.profile.onboarded) {
        errEl.textContent = "Hittade inget sparat barn i detta Google Kalkylark ännu. Kontrollera att du tryckt 'Spara & synka' på första enheten.";
        errEl.classList.remove('hidden');
        return false;
      }

      state = Engine.normalizeState(data.state);
      state.settings.simulationMode = false;
      Engine.reconcileState(state);

      const existingProfile = Sync.listProfiles().list.find(function (p) {
        return p.scriptUrl && p.scriptUrl === parsed.scriptUrl;
      });
      if (existingProfile) {
        Sync.setActiveProfile(existingProfile.id);
      } else if (addingAnotherChild || !Sync.listProfiles().activeId) {
        Sync.createNewProfile({
          childName: state.profile.childName || '',
          scriptUrl: parsed.scriptUrl,
          familyPin: pin,
          lastSyncedAt: Date.now()
        });
      }
      addingAnotherChild = false;
      previousProfileId = null;
      syncCfg = Sync.saveSyncConfig({
        scriptUrl: parsed.scriptUrl,
        familyPin: pin,
        lastSyncedAt: Date.now()
      });
      Sync.saveLocalState(state);

      AudioFX.playHatch();
      showView('home');
      renderAll();
      const childLabel = state.profile.childName ? state.profile.childName.trim() : 'Barn';
      const suffix = /s$/i.test(childLabel) ? '' : 's';
      showToast('Kopplad till ' + childLabel + suffix + ' Barn-Banken!');
      return true;
    } catch (err) {
      errEl.textContent = err.message || 'Kunde inte hämta data från Google Sheets.';
      errEl.classList.remove('hidden');
      return false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Hämta barnets saldo →';
    }
  }

  function openTransferConfirmModal(dir, amount) {
    const isSaveToSpend = dir === 'save-to-spend';
    const saveBefore = Engine.getSaveTotal(state);
    const spendBefore = Math.round(state.spendBalance || 0);

    if (isSaveToSpend && amount > saveBefore) {
      showToast('Det finns bara ' + fmtKr(saveBefore) + ' i Spara-hinken.');
      return;
    }
    if (!isSaveToSpend && amount > spendBefore) {
      showToast('Det finns bara ' + fmtKr(spendBefore) + ' i Spendera-hinken.');
      return;
    }

    pendingTransfer = { dir: dir, amount: amount };

    const saveAfter = isSaveToSpend ? saveBefore - amount : saveBefore + amount;
    const monthlyBefore = Engine.computeMonthlyInterest(saveBefore, state.settings.interestTiers);
    const monthlyAfter = Engine.computeMonthlyInterest(saveAfter, state.settings.interestTiers);
    const monthlyDiff = Math.abs(monthlyAfter - monthlyBefore);
    const diffRounded = Math.round(monthlyDiff);
    const diffLabel = diffRounded >= 1 ? diffRounded + ' kr' : 'under 1 kr';

    const goal = state.save.goal;
    const target = Math.max(1, Math.round(goal.targetAmount || 400));
    const leftBefore = Math.max(0, target - saveBefore);
    const leftAfter = Math.max(0, target - saveAfter);
    const pctAfter = Math.min(100, Math.round((saveAfter / target) * 100));

    const hero = $('transfer-confirm-amount');
    const title = $('transfer-confirm-title');
    const impactsEl = $('transfer-confirm-impacts');
    const confirmBtn = $('btn-transfer-confirm');
    const barEl = $('transfer-goal-bar');

    hero.classList.remove('is-warn', 'is-good');
    confirmBtn.classList.remove('btn-danger', 'btn-primary');

    if (isSaveToSpend) {
      const prev = Engine.previewSaveWithdrawal(state, amount);
      title.textContent = 'Flytta från Spara → Spendera?';
      hero.textContent = '🏦 ' + fmtKr(amount) + ' → 🍦 Spendera';
      hero.classList.add('is-warn');

      const items = [];
      if (prev.lostPendingBonus > 0) {
        items.push('<li class="impact-item warn">🥚 Du går miste om <strong>' + esc(fmtKr(prev.lostPendingBonus)) + '</strong> i väntande sparbonus närmaste månaden!</li>');
      } else {
        items.push('<li class="impact-item info">🥚 Ingen väntande sparbonus påverkas just nu.</li>');
      }
      if (monthlyDiff > 0) {
        items.push('<li class="impact-item warn">⚡ Sparräntan minskar med ca <strong>' + esc(diffLabel) + '</strong> närmaste månaden.</li>');
      }
      items.push(
        '<li class="impact-item warn">🎯 Du halkar <strong>' + esc(fmtKr(amount)) + '</strong> längre ifrån ' +
        esc(goal.emoji + ' ' + goal.name) + ' (' +
        (leftAfter > 0 ? esc(fmtKr(leftAfter)) + ' kvar' : 'målet nås fortfarande') + ').</li>'
      );
      impactsEl.innerHTML = items.join('');

      barEl.style.background = 'linear-gradient(90deg, #f2b705 0%, #ff9800 100%)';
      $('transfer-goal-delta').textContent = leftAfter > 0
        ? 'Nu blir det ' + fmtKr(leftAfter) + ' kvar (+' + fmtKr(Math.max(0, leftAfter - leftBefore)) + ' längre)'
        : 'Målet är fortfarande nått!';
      confirmBtn.textContent = 'Flytta till Spendera';
      confirmBtn.classList.add('btn-danger');
    } else {
      title.textContent = 'Flytta från Spendera → Spara?';
      hero.textContent = '🍦 ' + fmtKr(amount) + ' → 🏦 Spara';
      hero.classList.add('is-good');

      const bonusPct = Math.round((state.settings.bonusRate || 0) * 100);
      const items = [];
      if (monthlyDiff > 0) {
        items.push('<li class="impact-item good">⚡ Pengarna börjar växa direkt! Ca <strong>+' + esc(diffLabel) + '</strong> extra i ränta närmaste månaden.</li>');
      }
      if (leftAfter === 0 && leftBefore > 0) {
        items.push('<li class="impact-item good">🎉 Du når ditt sparmål <strong>' + esc(goal.emoji + ' ' + goal.name) + '</strong> direkt!</li>');
      } else {
        items.push(
          '<li class="impact-item good">🎯 Du kommer <strong>' + esc(fmtKr(amount)) + '</strong> närmare ' +
          esc(goal.emoji + ' ' + goal.name) + ' (' +
          (leftAfter > 0 ? 'bara ' + esc(fmtKr(leftAfter)) + ' kvar!' : 'målet är redan nått!') + ').</li>'
        );
      }
      items.push(
        '<li class="impact-item info">ℹ️ Flyttade pengar ger ränta direkt (' + bonusPct + ' %-bonusen gäller bara ny veckopeng &amp; hemmajobb).</li>'
      );
      impactsEl.innerHTML = items.join('');

      barEl.style.background = 'linear-gradient(90deg, #22a06b 0%, #56d39c 100%)';
      $('transfer-goal-delta').textContent = leftAfter > 0
        ? 'Nu blir det bara ' + fmtKr(leftAfter) + ' kvar!'
        : '🎉 Du har nått ditt sparmål!';
      confirmBtn.textContent = 'Flytta till Spara';
      confirmBtn.classList.add('btn-primary');
    }

    $('transfer-goal-label').textContent = goal.emoji + ' ' + goal.name;
    $('transfer-goal-nums').textContent = saveAfter + ' / ' + target + ' kr';
    barEl.style.width = pctAfter + '%';

    $('modal-transfer-confirm').classList.remove('hidden');
    AudioFX.playClick();
  }

  function closeTransferConfirmModal() {
    pendingTransfer = null;
    $('modal-transfer-confirm').classList.add('hidden');
  }

  function simulateDaysForward(days) {
    state.simulatedOffsetDays = (Number(state.simulatedOffsetDays) || 0) + days;
    const res = Engine.reconcileState(state);
    persistState(false);
    renderAll();
    populateParentForms();
    const parts = [];
    if (res.interestCredited > 0) parts.push('+' + res.interestCredited + ' kr ränta');
    if (res.bonusMatured > 0) parts.push('+' + res.bonusMatured + ' kr bonus kläckt');
    if (res.allowancesAdded > 0) parts.push(res.allowancesAdded + ' veckopeng');
    showToast('+' + days + ' d: ' + (parts.length ? parts.join(', ') : 'inga nya poster'));
  }

  /* ========================================================================
   * EVENT BINDING
   * ======================================================================== */
  function bindEvents() {
    // Auto-sync when returning to foreground or regaining connectivity
    function syncOnResumeOrOnline() {
      if (
        !state || !state.profile.onboarded ||
        addingAnotherChild ||
        state.settings.simulationMode ||
        (Number(state.simulatedOffsetDays) || 0) > 0 ||
        !Sync.isValidScriptUrl(syncCfg.scriptUrl) ||
        !syncCfg.familyPin
      ) {
        return;
      }
      if (pendingCloudPush) {
        pushToCloudSilent();
      } else if (Date.now() - lastAutoPullAt > 4000) {
        pullFromCloud(true);
      }
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        syncOnResumeOrOnline();
      }
    });
    window.addEventListener('online', syncOnResumeOrOnline);

    // Topbar
    $('btn-back').addEventListener('click', function () {
      if (currentView === 'onboarding' && addingAnotherChild) {
        stopQrScanner();
        addingAnotherChild = false;
        if (previousProfileId) {
          switchToProfile(previousProfileId);
        }
        return;
      }
      if (currentView === 'sorter' && !sorter.committed && sorter.history.length > 0) {
        if (!confirm('Vill du avbryta sorteringen? Inga pengar läggs till ännu.')) return;
      }
      showView('home');
      renderHome();
    });

    $('btn-switch-child').addEventListener('click', openProfilesModal);
    $('btn-parent-profiles').addEventListener('click', openProfilesModal);
    $('btn-profiles-close').addEventListener('click', function () {
      $('modal-profiles').classList.add('hidden');
    });
    $('modal-profiles').addEventListener('click', function (e) {
      if (e.target === $('modal-profiles')) $('modal-profiles').classList.add('hidden');
    });
    $('profiles-list').addEventListener('click', function (e) {
      const btn = e.target.closest('.profile-item');
      if (!btn) return;
      switchToProfile(btn.dataset.pid);
    });
    $('btn-add-another-child').addEventListener('click', function () {
      previousProfileId = Sync.listProfiles().activeId;
      addingAnotherChild = true;
      parentUnlocked = false;
      pendingCloudPush = false;
      lastAutoPullAt = 0;
      $('modal-profiles').classList.add('hidden');
      $('modal-parent').classList.add('hidden');
      syncCfg = { scriptUrl: '', familyPin: '', lastSyncedAt: null };
      state = Engine.createDefaultState();
      $('ob-name').value = '';
      $('ob-birthdate').value = '';
      $('ob-pin').value = '';
      $('join-link').value = '';
      $('join-pin').value = '';
      setOnboardingMode('new');
      renderTopbar();
      showView('onboarding');
    });

    $('btn-sound').addEventListener('click', function () {
      state.settings.soundEnabled = !state.settings.soundEnabled;
      AudioFX.setEnabled(state.settings.soundEnabled);
      if (state.settings.soundEnabled) AudioFX.playClick();
      persistState(false);
      renderTopbar();
    });

    $('btn-sync-pill').addEventListener('click', function () {
      if (Sync.isValidScriptUrl(syncCfg.scriptUrl) && syncCfg.familyPin) {
        pullFromCloud(false);
      } else {
        showToast('Kör lokalt. Koppla Google Sheets i föräldramenyn 🔒');
      }
    });

    $('btn-parent').addEventListener('click', function () {
      if (!state.settings.pinEnabled && !Sync.isValidScriptUrl(syncCfg.scriptUrl)) {
        parentUnlocked = true;
        openParentMenu();
      } else {
        openPinModal();
      }
    });

    // Home navigation
    $('card-save-nav').addEventListener('click', function () {
      showView('save');
      renderSaveView(true);
    });
    $('card-save-nav').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        showView('save');
        renderSaveView(true);
      }
    });

    $('allowance-banner').addEventListener('click', function () {
      const pending = state.pendingAllowances[0];
      if (!pending) return;
      startSorter({
        source: 'allowance',
        title: 'Veckopeng',
        emoji: '🪙',
        note: 'Veckopeng',
        amount: pending.amount,
        pendingAllowanceId: pending.id
      });
    });

    // History modal (tap Recent History card to view all)
    $('card-history').addEventListener('click', openHistoryModal);
    $('card-history').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openHistoryModal();
      }
    });
    $('btn-history-close').addEventListener('click', function () {
      $('modal-history').classList.add('hidden');
    });
    $('modal-history').addEventListener('click', function (e) {
      if (e.target === $('modal-history')) $('modal-history').classList.add('hidden');
    });

    // Transfer confirmation modal
    $('btn-transfer-cancel').addEventListener('click', closeTransferConfirmModal);
    $('btn-transfer-x').addEventListener('click', closeTransferConfirmModal);
    $('modal-transfer-confirm').addEventListener('click', function (e) {
      if (e.target === $('modal-transfer-confirm')) closeTransferConfirmModal();
    });
    $('btn-transfer-confirm').addEventListener('click', function () {
      if (!pendingTransfer) return;
      const dir = pendingTransfer.dir;
      const amt = pendingTransfer.amount;
      try {
        if (dir === 'spend-to-save') {
          Engine.transferSpendToSave(state, { amount: amt });
        } else {
          Engine.withdrawFromSave(state, { amount: amt, isTransferToSpend: true });
        }
        persistState(true);
        AudioFX.playCoin();
        $('transfer-amount').value = '';
        updateTransferWarning();
        closeTransferConfirmModal();
        populateParentForms();
        renderAll();
        showToast('Flyttade ' + fmtKr(amt) + '!');
      } catch (err) {
        closeTransferConfirmModal();
        showToast(err.message);
      }
    });

    // Onboarding mode switcher & QR scanner
    $('btn-ob-mode-new').addEventListener('click', function () {
      setOnboardingMode('new');
      AudioFX.playClick();
    });
    $('btn-ob-mode-join').addEventListener('click', function () {
      setOnboardingMode('join');
      AudioFX.playClick();
    });
    $('btn-scan-qr').addEventListener('click', startQrScanner);
    $('btn-scan-stop').addEventListener('click', stopQrScanner);

    // Join existing child submit (pull-only, never overwrites remote!)
    $('form-onboarding-join').addEventListener('submit', async function (e) {
      e.preventDefault();
      await performJoinFamily($('join-link').value.trim(), $('join-pin').value.trim());
    });

    // Toggle optional PIN field in onboarding
    $('ob-pin-enabled').addEventListener('change', function () {
      const enabled = $('ob-pin-enabled').checked;
      $('ob-pin-field').classList.toggle('hidden', !enabled);
      $('ob-pin').required = enabled;
    });

    // Onboarding submit (new child only)
    $('form-onboarding').addEventListener('submit', function (e) {
      e.preventDefault();
      const errEl = $('ob-error');
      errEl.classList.add('hidden');
      const name = $('ob-name').value.trim();
      const birthDate = $('ob-birthdate').value.trim();
      const pinEnabled = $('ob-pin-enabled').checked;
      const pin = $('ob-pin').value.trim();
      const allowance = Math.max(1, Math.round(Number($('ob-allowance').value) || 30));
      const weekday = Number($('ob-weekday').value);
      const time = $('ob-time').value || '09:00';
      const wantSim = $('ob-sim-mode').checked;

      if (!name) {
        errEl.textContent = 'Skriv in barnets namn.';
        errEl.classList.remove('hidden');
        return;
      }
      if (pinEnabled && !/^\d{4}$/.test(pin)) {
        errEl.textContent = 'PIN-koden måste vara exakt 4 siffror.';
        errEl.classList.remove('hidden');
        return;
      }

      if (addingAnotherChild || !Sync.listProfiles().activeId) {
        Sync.createNewProfile({
          childName: name,
          scriptUrl: '',
          familyPin: pinEnabled ? pin : ''
        });
      }
      addingAnotherChild = false;
      previousProfileId = null;

      state.profile.childName = name;
      state.profile.birthDate = birthDate;
      state.profile.onboarded = true;
      state.settings.pinEnabled = pinEnabled;
      state.settings.pinHash = pinEnabled ? Engine.hashPin(pin) : '';
      state.settings.simulationMode = wantSim;
      state.settings.weeklyAllowance = allowance;
      state.settings.allowanceSchedule.enabled = true;
      state.settings.allowanceSchedule.weekday = weekday;
      state.settings.allowanceSchedule.time = time;
      state.save.lastInterestDate = Engine.getEffectiveNow(state);
      Engine.initializeScheduleAnchor(state);

      syncCfg.familyPin = pinEnabled ? pin : '';
      Sync.saveSyncConfig(syncCfg);
      persistState(false);
      AudioFX.playHatch();
      showView('home');
      renderAll();
    });

    // Save goal modal
    $('btn-edit-goal').addEventListener('click', openGoalModal);
    $('btn-goal-close').addEventListener('click', function () {
      $('modal-goal').classList.add('hidden');
    });
    $('goal-emoji-grid').addEventListener('click', function (e) {
      const btn = e.target.closest('.emoji-opt');
      if (!btn) return;
      selectedGoalEmoji = btn.dataset.emoji;
      $('goal-emoji-grid').querySelectorAll('.emoji-opt').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      AudioFX.playClick();
      updateGoalLivePreview();
    });
    $('goal-input-name').addEventListener('input', updateGoalLivePreview);
    $('goal-input-target').addEventListener('input', function () {
      const v = Math.min(2000, Math.max(20, Number($('goal-input-target').value) || 20));
      $('goal-input-slider').value = v;
      updateGoalLivePreview();
    });
    $('goal-input-slider').addEventListener('input', function () {
      $('goal-input-target').value = $('goal-input-slider').value;
      updateGoalLivePreview();
    });
    $('btn-goal-minus').addEventListener('click', function () {
      const next = Math.max(10, (Number($('goal-input-target').value) || 50) - 50);
      $('goal-input-target').value = next;
      $('goal-input-slider').value = Math.min(2000, next);
      updateGoalLivePreview();
    });
    $('btn-goal-plus').addEventListener('click', function () {
      const next = Math.min(50000, (Number($('goal-input-target').value) || 0) + 50);
      $('goal-input-target').value = next;
      $('goal-input-slider').value = Math.min(2000, next);
      updateGoalLivePreview();
    });
    $('btn-goal-save').addEventListener('click', function () {
      state.save.goal = {
        emoji: selectedGoalEmoji,
        name: $('goal-input-name').value.trim() || 'Mitt sparmål',
        targetAmount: Math.max(10, Math.round(Number($('goal-input-target').value) || 400))
      };
      state.updatedAt = Date.now();
      persistState(true);
      $('modal-goal').classList.add('hidden');
      AudioFX.playCoin();
      renderAll();
      renderSaveView(false);
      showToast('Sparmål sparat!');
    });

    // Sorter buttons
    $('btn-tap-spend').addEventListener('click', function () {
      const idx = sorter.selectedIndex !== null ? sorter.selectedIndex : 0;
      dropCoinAt(idx, 'spend');
    });
    $('btn-tap-save').addEventListener('click', function () {
      const idx = sorter.selectedIndex !== null ? sorter.selectedIndex : 0;
      dropCoinAt(idx, 'save');
    });
    $('btn-sorter-split').addEventListener('click', function () {
      if (sorter.committed || sorter.remainingCoins.length > 16) return;
      const idx = getSplittableBillIndex();
      if (idx === -1) return;
      const val = sorter.remainingCoins[idx];
      const parts = Engine.splitBill(val, state.settings.coinValue || 10);
      if (!parts) return;

      sorter.remainingCoins.splice(idx, 1, ...parts);
      sorter.remainingCoins.sort(function (a, b) { return b - a; });
      sorter.history.push({ kind: 'split', from: val, parts: parts.slice() });
      sorter.selectedIndex = null;
      sorter.justSplitValue = parts[0];

      AudioFX.playCoin();
      setTimeout(function () { AudioFX.playCoin(); }, 85);
      showToast('Växlade ' + val + ' kr → ' + parts.length + '×' + parts[0] + ' kr', 1800);
      renderSorter();
    });
    $('btn-sorter-undo').addEventListener('click', function () {
      if (sorter.committed || sorter.history.length === 0) return;
      const last = sorter.history.pop();
      if (last.kind === 'split') {
        for (const p of last.parts) {
          const i = sorter.remainingCoins.indexOf(p);
          if (i !== -1) sorter.remainingCoins.splice(i, 1);
        }
        sorter.remainingCoins.push(last.from);
      } else {
        sorter.remainingCoins.push(last.coin);
        if (last.bucket === 'spend') sorter.spendTotal -= last.coin;
        else sorter.saveTotal -= last.coin;
      }
      sorter.remainingCoins.sort(function (a, b) { return b - a; });
      sorter.selectedIndex = null;
      AudioFX.playClick();
      renderSorter();
    });
    $('btn-sorter-cancel').addEventListener('click', function () {
      if (!sorter.committed && sorter.history.length > 0) {
        if (!confirm('Avbryta sorteringen utan att spara?')) return;
      }
      showView('home');
      renderHome();
    });
    $('btn-sorter-finish').addEventListener('click', function () {
      showView('home');
      renderAll();
    });

    // PIN Keypad
    $('btn-pin-close').addEventListener('click', function () {
      $('modal-pin').classList.add('hidden');
    });
    $('pin-keypad').addEventListener('click', function (e) {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.digit) submitPinDigit(btn.dataset.digit);
      else if (btn.dataset.action === 'clear') {
        pinBuffer = '';
        updatePinDots();
      } else if (btn.dataset.action === 'back') {
        pinBuffer = pinBuffer.slice(0, -1);
        updatePinDots();
      }
    });
    // Forgot PIN modal
    $('btn-forgot-pin').addEventListener('click', openForgotPinModal);
    $('btn-forgot-close').addEventListener('click', function () {
      $('modal-forgot-pin').classList.add('hidden');
    });
    $('modal-forgot-pin').addEventListener('click', function (e) {
      if (e.target === $('modal-forgot-pin')) $('modal-forgot-pin').classList.add('hidden');
    });
    $('btn-forgot-new-q').addEventListener('click', function () {
      refreshAdultChallenge();
      AudioFX.playClick();
    });
    $('forgot-cloud-box').addEventListener('submit', async function (e) {
      e.preventDefault();
      const errEl = $('forgot-error');
      errEl.classList.add('hidden');
      const candidate = $('forgot-cloud-pin').value.trim();
      if (!/^\d{4}$/.test(candidate)) {
        errEl.textContent = 'Skriv in 4 siffror.';
        errEl.classList.remove('hidden');
        return;
      }
      const btn = $('btn-forgot-cloud-verify');
      btn.disabled = true;
      btn.textContent = 'Verifierar…';
      try {
        const remote = await Sync.pullFromRemote(syncCfg.scriptUrl, candidate);
        if (remote && remote.state && (remote.state.updatedAt || 0) > (state.updatedAt || 0)) {
          state = Engine.normalizeState(remote.state);
          Engine.reconcileState(state);
        }
        state.settings.pinEnabled = true;
        state.settings.pinHash = Engine.hashPin(candidate);
        state.updatedAt = Date.now();
        syncCfg.familyPin = candidate;
        Sync.saveSyncConfig(syncCfg);
        persistState(true);
        $('modal-forgot-pin').classList.add('hidden');
        parentUnlocked = true;
        openParentMenu();
        showToast('PIN verifierad och uppdaterad!');
      } catch (err) {
        errEl.textContent = err.message || 'Fel FAMILY_PIN mot Google Sheets.';
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Verifiera mot Google Sheets & lås upp';
      }
    });
    $('forgot-local-box').addEventListener('submit', function (e) {
      e.preventDefault();
      const errEl = $('forgot-error');
      errEl.classList.add('hidden');
      if (Sync.isValidScriptUrl(syncCfg.scriptUrl)) return;
      const ans = parseInt($('forgot-math-answer').value.trim(), 10);
      const newPin = $('forgot-local-new-pin').value.trim();
      if (!activeAdultChallenge || Number.isNaN(ans) || ans !== activeAdultChallenge.answer) {
        errEl.textContent = 'Fel svar — ny fråga genererad.';
        errEl.classList.remove('hidden');
        refreshAdultChallenge();
        return;
      }
      if (!/^\d{4}$/.test(newPin)) {
        errEl.textContent = 'Ny PIN måste vara exakt 4 siffror.';
        errEl.classList.remove('hidden');
        return;
      }
      state.settings.pinEnabled = true;
      state.settings.pinHash = Engine.hashPin(newPin);
      state.updatedAt = Date.now();
      syncCfg.familyPin = newPin;
      Sync.saveSyncConfig(syncCfg);
      persistState(false);
      $('modal-forgot-pin').classList.add('hidden');
      parentUnlocked = true;
      openParentMenu();
      showToast('Ny PIN sparad!');
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!$('modal-profiles').classList.contains('hidden')) {
          $('modal-profiles').classList.add('hidden');
          return;
        }
        if (!$('modal-forgot-pin').classList.contains('hidden')) {
          $('modal-forgot-pin').classList.add('hidden');
          return;
        }
        if (!$('modal-sheets-guide').classList.contains('hidden')) {
          $('modal-sheets-guide').classList.add('hidden');
          return;
        }
        if (!$('modal-reset-confirm').classList.contains('hidden')) {
          $('modal-reset-confirm').classList.add('hidden');
          return;
        }
        if (!$('modal-transfer-confirm').classList.contains('hidden')) {
          closeTransferConfirmModal();
          return;
        }
        if (!$('modal-history').classList.contains('hidden')) {
          $('modal-history').classList.add('hidden');
          return;
        }
      }
      if ($('modal-pin').classList.contains('hidden')) return;
      if (/^[0-9]$/.test(e.key)) submitPinDigit(e.key);
      else if (e.key === 'Backspace') {
        pinBuffer = pinBuffer.slice(0, -1);
        updatePinDots();
      } else if (e.key === 'Escape') {
        $('modal-pin').classList.add('hidden');
      }
    });

    // Parent Menu close & tabs
    $('btn-parent-close').addEventListener('click', function () {
      parentUnlocked = false;
      $('modal-parent').classList.add('hidden');
    });
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('.tab-panel').forEach(function (p) { p.classList.remove('active'); });
        btn.classList.add('active');
        $('tab-' + btn.dataset.tab).classList.add('active');
        if (btn.dataset.tab === 'sync') renderQrPreview();
      });
    });

    // Parent Quick Add Income
    // Weekly allowance is automatic: clicking tile opens its schedule settings
    $('btn-add-allowance').addEventListener('click', function () {
      document.querySelectorAll('.tab-btn').forEach(function (b) {
        b.classList.toggle('active', b.dataset.tab === 'settings');
      });
      document.querySelectorAll('.tab-panel').forEach(function (p) {
        p.classList.toggle('active', p.id === 'tab-settings');
      });
      const section = $('settings-allowance-section');
      if (section) {
        section.open = true;
        section.scrollIntoView({ behavior: 'smooth', block: 'center' });
        section.classList.remove('highlight-pulse');
        void section.offsetWidth; // restart animation
        section.classList.add('highlight-pulse');
      }
      AudioFX.playClick();
    });
    $('btn-manual-allowance-once').addEventListener('click', function () {
      startSorter({
        source: 'allowance',
        title: 'Veckopeng',
        emoji: '🪙',
        note: 'Veckopeng',
        amount: state.settings.weeklyAllowance
      });
    });
    $('btn-add-chore').addEventListener('click', function () {
      extraIncomeMode = 'chore';
      $('lbl-extra-amount').textContent = 'Ersättning (kr)';
      $('lbl-extra-note').textContent = 'Vilket hemmajobb?';
      $('extra-note').placeholder = 'T.ex. Städat rummet';
      $('extra-amount').value = '';
      $('extra-note').value = '';
      $('form-extra-income').classList.remove('hidden');
    });
    $('btn-add-gift').addEventListener('click', function () {
      extraIncomeMode = 'gift';
      $('lbl-extra-amount').textContent = 'Presentbelopp (kr)';
      $('lbl-extra-note').textContent = 'Från vem?';
      $('extra-note').placeholder = 'T.ex. Födelsedag';
      $('extra-amount').value = '';
      $('extra-note').value = '';
      $('form-extra-income').classList.remove('hidden');
    });
    $('btn-extra-cancel').addEventListener('click', function () {
      $('form-extra-income').classList.add('hidden');
      extraIncomeMode = null;
    });
    $('form-extra-income').addEventListener('submit', function (e) {
      e.preventDefault();
      const amount = Math.round(Number($('extra-amount').value) || 0);
      if (amount <= 0) return;
      const isChore = extraIncomeMode === 'chore';
      const note = $('extra-note').value.trim() || (isChore ? 'Hemmajobb' : 'Present');
      $('form-extra-income').classList.add('hidden');
      startSorter({
        source: isChore ? 'chore' : 'gift',
        title: note,
        emoji: isChore ? '🧹' : '🎁',
        note: note,
        amount: amount
      });
    });

    // Purchase form
    $('purchase-emoji-grid').addEventListener('click', function (e) {
      const btn = e.target.closest('.emoji-opt');
      if (!btn) return;
      selectedPurchaseEmoji = btn.dataset.emoji;
      $('purchase-emoji-grid').querySelectorAll('.emoji-opt').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
    });
    document.querySelectorAll('input[name="p-bucket"]').forEach(function (el) {
      el.addEventListener('change', updatePurchaseWarning);
    });
    $('purchase-amount').addEventListener('input', updatePurchaseWarning);
    $('form-purchase').addEventListener('submit', function (e) {
      e.preventDefault();
      const bucket = document.querySelector('input[name="p-bucket"]:checked').value;
      const amt = Math.round(Number($('purchase-amount').value) || 0);
      const note = $('purchase-note').value.trim() || 'Köp';
      if (amt <= 0) return;
      try {
        if (bucket === 'spend') {
          Engine.withdrawFromSpend(state, { amount: amt, emoji: selectedPurchaseEmoji, note: note });
        } else {
          Engine.withdrawFromSave(state, { amount: amt, emoji: selectedPurchaseEmoji, note: note, isTransferToSpend: false });
        }
        persistState(true);
        $('purchase-amount').value = '';
        $('purchase-note').value = '';
        updatePurchaseWarning();
        renderAll();
        showToast('Drog av ' + fmtKr(amt) + ' (' + note + ')');
      } catch (err) {
        showToast(err.message);
      }
    });

    // Transfer form
    document.querySelectorAll('input[name="t-dir"]').forEach(function (el) {
      el.addEventListener('change', updateTransferWarning);
    });
    $('transfer-amount').addEventListener('input', updateTransferWarning);
    $('form-transfer').addEventListener('submit', function (e) {
      e.preventDefault();
      const dir = document.querySelector('input[name="t-dir"]:checked').value;
      const amt = Math.round(Number($('transfer-amount').value) || 0);
      if (amt <= 0) return;
      openTransferConfirmModal(dir, amt);
    });

    // Settings form (auto-open collapsed accordion on invalid HTML5 field)
    $('form-settings').addEventListener('invalid', function (e) {
      const det = e.target && e.target.closest ? e.target.closest('details') : null;
      if (det) det.open = true;
    }, true);
    $('form-settings').addEventListener('submit', function (e) {
      e.preventDefault();
      const newPin = $('set-new-pin').value.trim();
      if (newPin && !/^\d{4}$/.test(newPin)) {
        showToast('Ny PIN måste vara 4 siffror.');
        return;
      }

      const prevSched = state.settings.allowanceSchedule;
      const nextEnabled = $('set-sched-enabled').checked;
      const nextWeekday = Number($('set-sched-weekday').value);
      const nextTime = $('set-sched-time').value || '09:00';
      const scheduleChanged = (
        prevSched.weekday !== nextWeekday ||
        prevSched.time !== nextTime ||
        (!prevSched.enabled && nextEnabled)
      );

      state.profile.childName = $('set-name').value.trim() || state.profile.childName;
      state.profile.birthDate = $('set-birthdate').value.trim();
      state.settings.weeklyAllowance = Math.max(1, Math.round(Number($('set-allowance').value) || 30));
      state.settings.coinValue = Math.max(1, Math.round(Number($('set-coin').value) || 10));
      state.settings.bonusRate = Math.max(0, (Number($('set-bonus-pct').value) || 0) / 100);
      state.settings.bonusMaturityDays = Math.max(1, Math.round(Number($('set-bonus-days').value) || 30));

      const t1Cap = Math.max(1, Math.round(Number($('set-t1-cap').value) || 200));
      const t2Cap = Math.max(t1Cap + 1, Math.round(Number($('set-t2-cap').value) || 1000));
      state.settings.interestTiers = [
        { upTo: t1Cap, monthlyRate: Math.max(0, (Number($('set-t1-rate').value) || 0) / 100) },
        { upTo: t2Cap, monthlyRate: Math.max(0, (Number($('set-t2-rate').value) || 0) / 100) },
        { upTo: null, monthlyRate: Math.max(0, (Number($('set-t3-rate').value) || 0) / 100) }
      ];

      state.settings.allowanceSchedule.enabled = nextEnabled;
      state.settings.allowanceSchedule.weekday = nextWeekday;
      state.settings.allowanceSchedule.time = nextTime;
      if (scheduleChanged) {
        Engine.initializeScheduleAnchor(state);
      }

      if (newPin) {
        state.settings.pinHash = Engine.hashPin(newPin);
        syncCfg.familyPin = newPin;
        Sync.saveSyncConfig(syncCfg);
        $('set-new-pin').value = '';
      }
      const hasSheetNow = Sync.isValidScriptUrl(syncCfg.scriptUrl);
      const wantPinEnabled = hasSheetNow ? true : $('set-pin-enabled').checked;
      if (wantPinEnabled && !state.settings.pinHash) {
        showToast('Skriv in en 4-siffrig PIN för att aktivera PIN-skydd.');
        return;
      }
      state.settings.pinEnabled = wantPinEnabled;

      state.updatedAt = Date.now();
      persistState(true);
      populateParentForms();
      renderAll();
      showToast('Inställningar sparade!');
    });

    // Google Sheets & Privacy Guide modal
    function openSheetsGuideModal() {
      $('modal-sheets-guide').classList.remove('hidden');
      AudioFX.playClick();
    }
    $('btn-open-sheets-guide').addEventListener('click', openSheetsGuideModal);
    $('btn-ob-sheets-guide').addEventListener('click', openSheetsGuideModal);
    $('btn-guide-close').addEventListener('click', function () {
      $('modal-sheets-guide').classList.add('hidden');
    });
    $('btn-guide-done').addEventListener('click', function () {
      $('modal-sheets-guide').classList.add('hidden');
    });
    $('modal-sheets-guide').addEventListener('click', function (e) {
      if (e.target === $('modal-sheets-guide')) $('modal-sheets-guide').classList.add('hidden');
    });
    $('btn-copy-codegs').addEventListener('click', async function () {
      try {
        const res = await fetch('./apps-script/Code.gs');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const code = await res.text();
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(code);
          showToast('Apps Script-kod (Code.gs) kopierad!');
          return;
        }
        throw new Error('Clipboard unavailable');
      } catch (_) {
        window.open('./apps-script/Code.gs', '_blank', 'noopener');
        showToast('Öppnade Code.gs — markera och kopiera koden där.', 3200);
      }
    });

    // Live calculated age label in settings
    $('set-birthdate').addEventListener('input', updateAgeCalcLabel);
    $('set-birthdate').addEventListener('change', updateAgeCalcLabel);

    // Sync & Share
    $('btn-sync-save').addEventListener('click', async function () {
      const url = $('sync-script-url').value.trim();
      if (!url) {
        syncCfg.scriptUrl = '';
        Sync.saveSyncConfig(syncCfg);
        renderQrPreview();
        populateParentForms();
        renderTopbar();
        showToast('Synk bortkopplad. Kör lokalt.');
        return;
      }
      if (state.settings.simulationMode || (Number(state.simulatedOffsetDays) || 0) > 0) {
        showToast('Simuleringsläge är aktivt. Nollställ appdata och starta i skarpt läge för Google Sheets-synk.');
        return;
      }
      if (!Sync.isValidScriptUrl(url)) {
        showToast('URL:en ska sluta på /exec från script.google.com.');
        return;
      }
      if (!state.settings.pinEnabled || !/^\d{4}$/.test(syncCfg.familyPin || '')) {
        showToast('Aktivera en 4-siffrig föräldra-PIN i Inställningar innan du kopplar Google Sheets.');
        return;
      }
      syncCfg.scriptUrl = url;
      Sync.saveSyncConfig(syncCfg);
      renderQrPreview();
      try {
        await Sync.pushToRemote(syncCfg.scriptUrl, syncCfg.familyPin, state);
        pendingCloudPush = false;
        syncCfg.lastSyncedAt = Date.now();
        Sync.saveSyncConfig(syncCfg);
        populateParentForms();
        renderTopbar();
        showToast('Kopplad och synkad med Google Sheets!');
      } catch (err) {
        if (err && err.conflict && err.serverState) {
          adoptConflictServerState(err.serverState, 'Nyare saldo fanns redan i Google Sheets och hämtades!');
          $('sync-status-msg').textContent = 'Kopplad! Hämtade nyare saldo från Google Sheets.';
        } else {
          $('sync-status-msg').textContent = 'Fel: ' + err.message;
          showToast(err.message);
        }
      }
    });

    $('btn-sync-pull').addEventListener('click', function () {
      pullFromCloud(false);
    });
    $('acc-share').addEventListener('toggle', function () {
      if ($('acc-share').open) renderQrPreview();
    });
    $('chk-share-pin').addEventListener('change', renderQrPreview);
    $('btn-copy-share').addEventListener('click', function () {
      if (!Sync.isValidScriptUrl(syncCfg.scriptUrl)) {
        showToast('Klistra in din Apps Script-URL först.');
        return;
      }
      const link = Sync.buildShareLink({
        scriptUrl: syncCfg.scriptUrl,
        childName: state.profile.childName,
        birthDate: state.profile.birthDate,
        includePin: $('chk-share-pin').checked,
        pin: syncCfg.familyPin
      });
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function () {
          showToast('Delningslänk kopierad!');
        }).catch(function () {
          prompt('Kopiera länken:', link);
        });
      } else {
        prompt('Kopiera länken:', link);
      }
    });

    // Test Simulator
    $('btn-sim-1').addEventListener('click', function () { simulateDaysForward(1); });
    $('btn-sim-7').addEventListener('click', function () { simulateDaysForward(7); });
    $('btn-sim-30').addEventListener('click', function () { simulateDaysForward(30); });
    $('btn-sim-reset').addEventListener('click', function () {
      Engine.resetSimulatedTime(state);
      persistState(false);
      populateParentForms();
      renderAll();
      showToast('Testtid återställd.');
    });

    // Backup & Reset
    $('btn-export-json').addEventListener('click', function () {
      Sync.exportJsonBackup(state);
      showToast('Backup exporterad!');
    });
    $('input-import-json').addEventListener('change', async function (e) {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const imported = await Sync.readJsonBackup(file);
        state = Engine.normalizeState(imported);
        Engine.reconcileState(state);
        state.updatedAt = Date.now();
        persistState(true);
        populateParentForms();
        renderAll();
        showToast('Backup återställd!');
      } catch (err) {
        showToast(err.message);
      }
      e.target.value = '';
    });
    $('btn-reset-all').addEventListener('click', openResetConfirmModal);
    $('btn-reset-x').addEventListener('click', function () {
      $('modal-reset-confirm').classList.add('hidden');
    });
    $('btn-reset-cancel').addEventListener('click', function () {
      $('modal-reset-confirm').classList.add('hidden');
    });
    $('modal-reset-confirm').addEventListener('click', function (e) {
      if (e.target === $('modal-reset-confirm')) $('modal-reset-confirm').classList.add('hidden');
    });
    $('chk-reset-understand').addEventListener('change', updateResetConfirmButton);
    $('reset-pin-input').addEventListener('input', updateResetConfirmButton);
    $('btn-reset-confirm').addEventListener('click', async function () {
      const errEl = $('reset-error');
      errEl.classList.add('hidden');
      const needPin = Boolean(state.settings.pinEnabled) || Sync.isValidScriptUrl(syncCfg.scriptUrl);
      const pin = $('reset-pin-input').value.trim();
      if (needPin && Engine.hashPin(pin) !== state.settings.pinHash) {
        errEl.textContent = 'Fel föräldra-PIN. Försök igen.';
        errEl.classList.remove('hidden');
        return;
      }

      let archiveMsg = 'Appdata nollställd.';
      if (Sync.isValidScriptUrl(syncCfg.scriptUrl)) {
        const btn = $('btn-reset-confirm');
        btn.disabled = true;
        btn.textContent = 'Arkiverar…';
        try {
          const res = await Sync.archiveAndResetRemote(syncCfg.scriptUrl, pin);
          if (res && res.archiveSheet) {
            archiveMsg = 'Arkiverad i fliken "' + res.archiveSheet + '" och nollställd!';
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Bekräfta nollställning';
          errEl.textContent = 'Kunde inte arkivera i Google Sheets (offline?). Nollställning avbröts så ingen data förloras.';
          errEl.classList.remove('hidden');
          return;
        }
      } else if ($('chk-reset-backup').checked) {
        Sync.exportJsonBackup(state);
      }

      const removed = Sync.removeActiveProfile();
      pendingCloudPush = false;
      lastAutoPullAt = 0;
      syncCfg = Sync.loadSyncConfig();
      const nextSaved = Sync.loadLocalState();
      state = nextSaved ? Engine.normalizeState(nextSaved) : Engine.createDefaultState();
      parentUnlocked = false;
      $('modal-reset-confirm').classList.add('hidden');
      $('modal-parent').classList.add('hidden');
      if (removed.remaining > 0 && state.profile.onboarded) {
        Engine.reconcileState(state);
        showView('home');
      } else {
        showView('onboarding');
      }
      renderAll();
      showToast(archiveMsg, 4000);
    });
  }

  /* ========================================================================
   * BOOTSTRAP
   * ======================================================================== */
  function applyHashSetupIfPresent() {
    if (!window.location.hash || window.location.hash.indexOf('#setup=') === -1) return;
    const parsed = Sync.parseSharePayload(window.location.hash);
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (_) {}
    if (!parsed || !Sync.isValidScriptUrl(parsed.scriptUrl)) return;

    const existing = Sync.listProfiles().list.find(function (p) {
      return p.scriptUrl && p.scriptUrl === parsed.scriptUrl;
    });
    if (existing) {
      Sync.setActiveProfile(existing.id);
      syncCfg = Sync.loadSyncConfig();
      const loaded = Sync.loadLocalState();
      state = loaded ? Engine.normalizeState(loaded) : Engine.createDefaultState();
      if (parsed.pin && /^\d{4}$/.test(parsed.pin) && !syncCfg.familyPin) {
        syncCfg.familyPin = parsed.pin;
        Sync.saveSyncConfig(syncCfg);
      }
      if (state.profile.onboarded) return;
    } else if (state.profile.onboarded) {
      // Another child is already on this device: switch to in-memory add-child onboarding
      // without touching localStorage so Child #1 stays untouched if cancelled.
      previousProfileId = Sync.listProfiles().activeId;
      addingAnotherChild = true;
      state = Engine.createDefaultState();
      syncCfg = { scriptUrl: '', familyPin: '', lastSyncedAt: null };
    }

    setOnboardingMode('join');
    $('join-link').value = parsed.scriptUrl;
    $('join-pin').value = (parsed.pin && /^\d{4}$/.test(parsed.pin)) ? parsed.pin : '';
    autoJoinOnInit = Boolean(Sync.isValidScriptUrl(parsed.scriptUrl) && /^\d{4}$/.test(parsed.pin || ''));
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./service-worker.js').catch(function () {});
    }
  }

  function init() {
    const saved = Sync.loadLocalState();
    state = saved ? Engine.normalizeState(saved) : Engine.createDefaultState();
    applyHashSetupIfPresent();
    bindEvents();

    if (state.profile.onboarded) {
      const rec = Engine.reconcileState(state);
      if (rec.changed) Sync.saveLocalState(state);
      showView('home');
      renderAll();
      if (Sync.isValidScriptUrl(syncCfg.scriptUrl) && syncCfg.familyPin) {
        pullFromCloud(true);
      }
    } else {
      showView('onboarding');
      renderTopbar();
      if (autoJoinOnInit) {
        autoJoinOnInit = false;
        performJoinFamily($('join-link').value.trim(), $('join-pin').value.trim());
      }
    }

    registerServiceWorker();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
