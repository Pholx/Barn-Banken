/**
 * Barn-Banken Calculation & State Engine
 * Dual-environment module (browser global window.BarnBankenEngine & Node CommonJS).
 * Zero DOM dependencies. All monetary balances shown to the user are integer SEK (kr).
 * Fractional daily interest accumulates silently and credits in whole kr.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BarnBankenEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ========================================================================
   * TUNABLE PARAMETERS
   * All defaults can be overridden per family in the Parent Menu settings.
   * ======================================================================== */
  const MS_PER_DAY = 86400000;
  const DEFAULT_WEEKLY_ALLOWANCE = 30;
  const DEFAULT_COIN_VALUE = 10;
  const DEFAULT_BONUS_RATE = 0.50;          // 50% matching bonus on eligible savings
  const DEFAULT_BONUS_MATURITY_DAYS = 30;   // Days funds must stay in Save before bonus hatches
  const DEFAULT_DAYS_PER_MONTH = 30;        // Standard month length for daily interest accrual
  const DEFAULT_SCHEDULE_WEEKDAY = 6;       // 0=Sun, 1=Mon, ..., 6=Sat
  const DEFAULT_SCHEDULE_TIME = '09:00';    // Local time HH:MM
  const MAX_QUEUED_ALLOWANCES = 12;         // Cap queued payouts if app is unopened for months
  const MAX_TRANSACTIONS = 200;             // Keep transaction history bounded for Sheets/localStorage

  const DEFAULT_INTEREST_TIERS = [
    { upTo: 200, monthlyRate: 0.10 },       // 0 - 200 kr: 10% / month
    { upTo: 1000, monthlyRate: 0.05 },      // 201 - 1000 kr: 5% / month
    { upTo: null, monthlyRate: 0.02 }       // Over 1000 kr: 2% / month
  ];

  const DEFAULT_GOAL = {
    name: 'Mitt sparmål',
    emoji: '🧱',
    targetAmount: 400
  };

  /* ========================================================================
   * HELPERS
   * ======================================================================== */
  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function makeId(prefix) {
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function toInt(val, fallback) {
    const n = Math.round(Number(val));
    return Number.isFinite(n) ? n : (fallback || 0);
  }

  /**
   * Synchronous deterministic PIN hash (works identically on file://, http://, and https://).
   * Not meant for high-security cryptography — protects a casual kid-friendly parent menu.
   */
  function hashPin(pin) {
    const str = 'barn-banken::v1::' + String(pin || '');
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function parseTimeStr(timeStr) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || DEFAULT_SCHEDULE_TIME));
    if (!match) return { hours: 9, minutes: 0 };
    const hours = Math.min(23, Math.max(0, parseInt(match[1], 10)));
    const minutes = Math.min(59, Math.max(0, parseInt(match[2], 10)));
    return { hours, minutes };
  }

  function parseBirthDate(birthDateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(birthDateStr || '').trim());
    if (!m) return null;
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    const day = parseInt(m[3], 10);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const check = new Date(year, month - 1, day);
    if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) return null;
    return { year, month, day };
  }

  function getAgeYears(birthDateStr, nowTs) {
    const bd = parseBirthDate(birthDateStr);
    if (!bd) return null;
    const now = new Date(typeof nowTs === 'number' ? nowTs : Date.now());
    let age = now.getFullYear() - bd.year;
    const mNow = now.getMonth() + 1;
    const dNow = now.getDate();
    if (mNow < bd.month || (mNow === bd.month && dNow < bd.day)) {
      age -= 1;
    }
    return age >= 0 ? age : 0;
  }

  function isBirthdayToday(birthDateStr, nowTs) {
    const bd = parseBirthDate(birthDateStr);
    if (!bd) return false;
    const now = new Date(typeof nowTs === 'number' ? nowTs : Date.now());
    return (now.getMonth() + 1) === bd.month && now.getDate() === bd.day;
  }

  function resetSimulatedTime(state, realNow) {
    const now = typeof realNow === 'number' ? realNow : Date.now();
    state.simulatedOffsetDays = 0;
    state.save.lastInterestDate = now;
    if (Array.isArray(state.save.lots)) {
      for (const lot of state.save.lots) {
        if (typeof lot.depositedAt === 'number' && lot.depositedAt > now) {
          lot.depositedAt = now;
        }
      }
    }
    initializeScheduleAnchor(state, now);
    state.updatedAt = now;
    return state;
  }

  /**
   * Generate a linear equation ax + b = c with an integer solution x in [11..29].
   * Used strictly as a local-only adult check when forgetting a local PIN (disabled when Google Sheets is connected).
   */
  function generateAdultChallenge() {
    const a = Math.floor(Math.random() * 7) + 3;    // 3..9
    const x = Math.floor(Math.random() * 19) + 11;  // 11..29
    const b = Math.floor(Math.random() * 35) + 13;  // 13..47
    const c = a * x + b;
    return {
      a: a,
      b: b,
      c: c,
      answer: x,
      question: 'Lös för x: ' + a + 'x + ' + b + ' = ' + c
    };
  }

  function getEffectiveNow(state, realNow) {
    const base = typeof realNow === 'number' ? realNow : Date.now();
    const offsetDays = Number(state && state.simulatedOffsetDays) || 0;
    return base + Math.round(offsetDays * MS_PER_DAY);
  }

  function getSaveTotal(state) {
    if (!state || !state.save) return 0;
    return toInt(state.save.ownSavings) + toInt(state.save.bonusEarned) + toInt(state.save.interestEarned);
  }

  function getPendingBonusTotal(state) {
    if (!state || !state.save || !Array.isArray(state.save.lots)) return 0;
    let total = 0;
    for (const lot of state.save.lots) {
      if (lot.bonusStatus === 'pending') {
        total += toInt(lot.pendingBonus);
      }
    }
    return total;
  }

  function getUnseenSaveGains(state) {
    const unseenInterest = Math.max(0, toInt(state.save.interestEarned) - toInt(state.save.lastViewedInterest));
    const unseenBonus = Math.max(0, toInt(state.save.bonusEarned) - toInt(state.save.lastViewedBonus));
    return { unseenInterest, unseenBonus, hasAny: unseenInterest > 0 || unseenBonus > 0 };
  }

  function markSaveViewed(state) {
    state.save.lastViewedInterest = toInt(state.save.interestEarned);
    state.save.lastViewedBonus = toInt(state.save.bonusEarned);
    return state;
  }

  function addTransaction(state, tx) {
    if (!Array.isArray(state.transactions)) state.transactions = [];
    state.transactions.unshift({
      id: tx.id || makeId('tx'),
      date: typeof tx.date === 'number' ? tx.date : Date.now(),
      bucket: tx.bucket || 'spend', // 'spend' | 'save' | 'both'
      type: tx.type || 'info',      // 'allowance' | 'chore' | 'gift' | 'purchase' | 'interest' | 'bonus' | 'transfer'
      amount: toInt(tx.amount),
      emoji: tx.emoji || '💰',
      note: String(tx.note || '').slice(0, 80)
    });
    if (state.transactions.length > MAX_TRANSACTIONS) {
      state.transactions.length = MAX_TRANSACTIONS;
    }
  }

  /* ========================================================================
   * STATE CREATION & NORMALIZATION
   * ======================================================================== */
  function createDefaultState(now) {
    const ts = typeof now === 'number' ? now : Date.now();
    return {
      schemaVersion: 1,
      updatedAt: ts,
      simulatedOffsetDays: 0,
      profile: {
        childName: '',
        birthDate: '',
        onboarded: false
      },
      settings: {
        pinHash: '',
        pinEnabled: true,
        soundEnabled: true,
        simulationMode: false,
        weeklyAllowance: DEFAULT_WEEKLY_ALLOWANCE,
        coinValue: DEFAULT_COIN_VALUE,
        bonusRate: DEFAULT_BONUS_RATE,
        bonusMaturityDays: DEFAULT_BONUS_MATURITY_DAYS,
        interestTiers: clone(DEFAULT_INTEREST_TIERS),
        allowanceSchedule: {
          enabled: true,
          weekday: DEFAULT_SCHEDULE_WEEKDAY,
          time: DEFAULT_SCHEDULE_TIME,
          lastIssuedSlot: null
        }
      },
      spendBalance: 0,
      save: {
        ownSavings: 0,
        bonusEarned: 0,
        interestEarned: 0,
        interestFraction: 0,
        lastInterestDate: ts,
        lastViewedInterest: 0,
        lastViewedBonus: 0,
        goal: clone(DEFAULT_GOAL),
        lots: []
      },
      pendingAllowances: [],
      transactions: []
    };
  }

  function normalizeTiers(tiers) {
    if (!Array.isArray(tiers) || tiers.length === 0) return clone(DEFAULT_INTEREST_TIERS);
    const cleaned = tiers.map((t, idx) => ({
      upTo: t.upTo === null || t.upTo === '' || typeof t.upTo === 'undefined' || idx === tiers.length - 1
        ? null
        : Math.max(1, toInt(t.upTo, 200)),
      monthlyRate: Math.max(0, Math.min(2, Number(t.monthlyRate) || 0))
    }));
    // Ensure ascending caps for finite tiers
    const finite = cleaned.filter(t => t.upTo !== null).sort((a, b) => a.upTo - b.upTo);
    const open = cleaned.find(t => t.upTo === null) || { upTo: null, monthlyRate: 0.02 };
    return finite.concat([{ upTo: null, monthlyRate: open.monthlyRate }]);
  }

  function normalizeState(raw, now) {
    const base = createDefaultState(now);
    if (!raw || typeof raw !== 'object') return base;
    const s = clone(raw);
    const merged = {
      schemaVersion: 1,
      updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : base.updatedAt,
      simulatedOffsetDays: Number(s.simulatedOffsetDays) || 0,
      profile: Object.assign({}, base.profile, s.profile || {}),
      settings: Object.assign({}, base.settings, s.settings || {}),
      spendBalance: Math.max(0, toInt(s.spendBalance, 0)),
      save: Object.assign({}, base.save, s.save || {}),
      pendingAllowances: Array.isArray(s.pendingAllowances) ? s.pendingAllowances : [],
      transactions: Array.isArray(s.transactions) ? s.transactions : []
    };
    merged.settings.allowanceSchedule = Object.assign(
      {},
      base.settings.allowanceSchedule,
      (s.settings && s.settings.allowanceSchedule) || {}
    );
    merged.settings.interestTiers = normalizeTiers(merged.settings.interestTiers);
    merged.settings.weeklyAllowance = Math.max(1, toInt(merged.settings.weeklyAllowance, DEFAULT_WEEKLY_ALLOWANCE));
    merged.settings.coinValue = Math.max(1, toInt(merged.settings.coinValue, DEFAULT_COIN_VALUE));
    merged.settings.bonusRate = Math.max(0, Math.min(5, Number(merged.settings.bonusRate)));
    if (!Number.isFinite(merged.settings.bonusRate)) merged.settings.bonusRate = DEFAULT_BONUS_RATE;
    merged.settings.bonusMaturityDays = Math.max(1, toInt(merged.settings.bonusMaturityDays, DEFAULT_BONUS_MATURITY_DAYS));
    merged.settings.simulationMode = Boolean(merged.settings.simulationMode);
    if (typeof merged.settings.pinEnabled !== 'boolean') merged.settings.pinEnabled = true;
    if (typeof merged.profile.birthDate !== 'string') merged.profile.birthDate = '';

    merged.save.ownSavings = Math.max(0, toInt(merged.save.ownSavings, 0));
    merged.save.bonusEarned = Math.max(0, toInt(merged.save.bonusEarned, 0));
    merged.save.interestEarned = Math.max(0, toInt(merged.save.interestEarned, 0));
    merged.save.interestFraction = Math.max(0, Number(merged.save.interestFraction) || 0);
    merged.save.goal = Object.assign({}, base.save.goal, (s.save && s.save.goal) || {});
    merged.save.goal.targetAmount = Math.max(10, toInt(merged.save.goal.targetAmount, 400));
    merged.save.lots = Array.isArray(merged.save.lots) ? merged.save.lots : [];
    return merged;
  }

  /* ========================================================================
   * INTEREST CALCULATION (MARGINAL 3-TIER MONTHLY -> DAILY)
   * ======================================================================== */
  function computeMonthlyInterest(balance, tiers) {
    const bal = Math.max(0, Number(balance) || 0);
    if (bal <= 0) return 0;
    const activeTiers = normalizeTiers(tiers);
    let remaining = bal;
    let prevCap = 0;
    let monthlyInterest = 0;

    for (const tier of activeTiers) {
      if (remaining <= 0) break;
      const slice = tier.upTo === null
        ? remaining
        : Math.min(remaining, Math.max(0, tier.upTo - prevCap));
      monthlyInterest += slice * tier.monthlyRate;
      remaining -= slice;
      if (tier.upTo !== null) prevCap = tier.upTo;
    }
    return monthlyInterest;
  }

  function computeDailyInterest(balance, tiers) {
    return computeMonthlyInterest(balance, tiers) / DEFAULT_DAYS_PER_MONTH;
  }

  /* ========================================================================
   * SCHEDULED WEEKLY ALLOWANCE HELPERS (LOCAL TIME)
   * ======================================================================== */
  function getPreviousScheduledSlot(weekday, timeStr, fromTs) {
    const d = new Date(typeof fromTs === 'number' ? fromTs : Date.now());
    const { hours, minutes } = parseTimeStr(timeStr);
    const targetDay = ((toInt(weekday, DEFAULT_SCHEDULE_WEEKDAY) % 7) + 7) % 7;

    const candidate = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours, minutes, 0, 0);
    let diff = candidate.getDay() - targetDay;
    if (diff < 0) diff += 7;
    candidate.setDate(candidate.getDate() - diff);

    // If this week's slot is still in the future relative to fromTs, step back 7 days
    if (candidate.getTime() > d.getTime()) {
      candidate.setDate(candidate.getDate() - 7);
    }
    return candidate.getTime();
  }

  function getNextScheduledSlot(weekday, timeStr, fromTs) {
    const prev = getPreviousScheduledSlot(weekday, timeStr, fromTs);
    const nextDate = new Date(prev);
    nextDate.setDate(nextDate.getDate() + 7);
    return nextDate.getTime();
  }

  function initializeScheduleAnchor(state, realNow) {
    const effNow = getEffectiveNow(state, realNow);
    const sched = state.settings.allowanceSchedule;
    sched.lastIssuedSlot = getPreviousScheduledSlot(sched.weekday, sched.time, effNow);
    return state;
  }

  /* ========================================================================
   * RECONCILIATION (DAILY INTEREST, BONUS MATURITY, SCHEDULED ALLOWANCE)
   * ======================================================================== */
  function matureEligibleLots(state, upToTs) {
    let totalMaturedBonus = 0;
    let maturedCount = 0;
    for (const lot of state.save.lots) {
      if (lot.bonusStatus !== 'pending') continue;
      if (toInt(lot.remainingAmount) <= 0) {
        lot.bonusStatus = 'forfeited';
        lot.pendingBonus = 0;
        continue;
      }
      const maturityDays = Math.max(1, toInt(lot.maturityDays, state.settings.bonusMaturityDays));
      const maturesAt = lot.depositedAt + maturityDays * MS_PER_DAY;
      if (maturesAt <= upToTs) {
        const bonus = Math.round(toInt(lot.remainingAmount) * (Number(lot.bonusRate) || 0));
        if (bonus > 0) {
          state.save.bonusEarned = toInt(state.save.bonusEarned) + bonus;
          totalMaturedBonus += bonus;
          maturedCount += 1;
          addTransaction(state, {
            date: maturesAt,
            bucket: 'save',
            type: 'bonus',
            amount: bonus,
            emoji: '🐣',
            note: 'Sparbonus upplåst!'
          });
        }
        lot.bonusStatus = 'matured';
        lot.pendingBonus = 0;
        lot.maturedAt = maturesAt;
      }
    }
    return { totalMaturedBonus, maturedCount };
  }

  function reconcileState(state, realNow) {
    const effNow = getEffectiveNow(state, realNow);
    let interestCredited = 0;
    let bonusMatured = 0;
    let allowancesAdded = 0;

    if (typeof state.save.lastInterestDate !== 'number' || state.save.lastInterestDate > effNow) {
      state.save.lastInterestDate = effNow;
    }

    // 1. Step day-by-day so bonus maturity and compound interest happen in exact chronological order
    const elapsedDays = Math.floor((effNow - state.save.lastInterestDate) / MS_PER_DAY);
    for (let i = 1; i <= elapsedDays; i++) {
      const dayTs = state.save.lastInterestDate + i * MS_PER_DAY;
      const matured = matureEligibleLots(state, dayTs);
      bonusMatured += matured.totalMaturedBonus;

      const balance = getSaveTotal(state);
      if (balance > 0) {
        const daily = computeDailyInterest(balance, state.settings.interestTiers);
        state.save.interestFraction = (Number(state.save.interestFraction) || 0) + daily;
        const wholeKr = Math.floor(state.save.interestFraction + 1e-9);
        if (wholeKr >= 1) {
          state.save.interestEarned = toInt(state.save.interestEarned) + wholeKr;
          state.save.interestFraction = Math.max(0, state.save.interestFraction - wholeKr);
          interestCredited += wholeKr;
        }
      }
    }

    if (elapsedDays > 0) {
      // Preserve sub-day remainder so next daily tick fires accurately
      state.save.lastInterestDate += elapsedDays * MS_PER_DAY;
    }

    if (interestCredited > 0) {
      addTransaction(state, {
        date: effNow,
        bucket: 'save',
        type: 'interest',
        amount: interestCredited,
        emoji: '⚡',
        note: elapsedDays === 1 ? 'Sparränta' : `Sparränta (${elapsedDays} d)`
      });
    }

    // 2. Also check any lot maturing intraday
    const intradayMatured = matureEligibleLots(state, effNow);
    bonusMatured += intradayMatured.totalMaturedBonus;

    // 3. Check scheduled weekly allowance payouts
    const sched = state.settings.allowanceSchedule;
    if (sched && sched.enabled && state.profile.onboarded) {
      if (typeof sched.lastIssuedSlot !== 'number') {
        initializeScheduleAnchor(state, realNow);
      } else {
        let nextSlot = new Date(sched.lastIssuedSlot);
        nextSlot.setDate(nextSlot.getDate() + 7);
        const { hours, minutes } = parseTimeStr(sched.time);
        nextSlot.setHours(hours, minutes, 0, 0);

        let guard = 0;
        while (nextSlot.getTime() <= effNow && guard < 104) {
          const slotTs = nextSlot.getTime();
          if (state.pendingAllowances.length < MAX_QUEUED_ALLOWANCES) {
            state.pendingAllowances.push({
              id: makeId('allow'),
              dueAt: slotTs,
              amount: Math.max(1, toInt(state.settings.weeklyAllowance, DEFAULT_WEEKLY_ALLOWANCE)),
              source: 'allowance',
              label: 'Veckopeng'
            });
            allowancesAdded += 1;
          }
          sched.lastIssuedSlot = slotTs;
          nextSlot = new Date(slotTs);
          nextSlot.setDate(nextSlot.getDate() + 7);
          nextSlot.setHours(hours, minutes, 0, 0);
          guard += 1;
        }
      }
    }

    return {
      interestCredited,
      bonusMatured,
      allowancesAdded,
      elapsedDays,
      changed: interestCredited > 0 || bonusMatured > 0 || allowancesAdded > 0 || elapsedDays > 0
    };
  }

  /* ========================================================================
   * COIN SPLITTER
   * ======================================================================== */
  function makeCoins(amount, coinValue) {
    const total = Math.max(0, toInt(amount, 0));
    const denom = Math.max(1, toInt(coinValue, DEFAULT_COIN_VALUE));
    if (total === 0) return [];

    // Keep exact coin-only behavior up to 10 coins (e.g. <= 100 kr at 10 kr/coin)
    if (total <= 10 * denom) {
      const coins = [];
      let rem = total;
      while (rem >= denom) {
        coins.push(denom);
        rem -= denom;
      }
      if (rem > 0) coins.push(rem);
      return coins;
    }

    // Scale larger sums into Swedish-style 50, 100, and 500 kr banknotes + base coins
    const candidateBills = total > 1000
      ? [500, 100, 50]
      : (total > 350 ? [100, 50] : [50]);
    const denoms = candidateBills.filter(b => b > denom).concat([denom]);

    const items = [];
    let rem = total;
    for (const d of denoms) {
      while (rem >= d) {
        items.push(d);
        rem -= d;
      }
    }
    if (rem > 0) items.push(rem);

    // Smart change split so large round sums are easy to split between Spendera & Spara
    const divisible50 = 50 % denom === 0;
    if (total > 1000 && items.indexOf(500) !== -1 && items.indexOf(100) === -1 && items.indexOf(50) === -1 && items.indexOf(denom) === -1) {
      if (items.length + 4 <= 12) {
        items.splice(items.lastIndexOf(500), 1, 100, 100, 100, 100, 100);
      }
    }
    if (total > 350 && total <= 1000 && items.indexOf(100) !== -1 && items.indexOf(50) === -1 && items.indexOf(denom) === -1) {
      if (items.length + 1 <= 12) {
        items.splice(items.lastIndexOf(100), 1, 50, 50);
      }
    }
    if (denom <= 10 && divisible50 && items.indexOf(50) !== -1 && items.indexOf(denom) === -1) {
      const count = 50 / denom;
      if (items.length + (count - 1) <= 11) {
        const split = new Array(count).fill(denom);
        items.splice(items.lastIndexOf(50), 1, ...split);
      }
    }

    items.sort((a, b) => b - a);
    return items;
  }

  /**
   * Break a single banknote into smaller SEK bills or base coins on demand.
   * Returns null if the value cannot be split further.
   */
  function splitBill(value, coinValue) {
    const val = toInt(value, 0);
    const denom = Math.max(1, toInt(coinValue, DEFAULT_COIN_VALUE));
    if (val === 500) return [100, 100, 100, 100, 100];
    if (val === 100) return [50, 50];
    if (val === 50) {
      if (denom < 50 && 50 % denom === 0 && 50 / denom <= 10) {
        return new Array(50 / denom).fill(denom);
      }
      if (denom < 50) return [10, 10, 10, 10, 10];
      return null;
    }
    return null;
  }

  /* ========================================================================
   * DEPOSITS, WITHDRAWALS & TRANSFERS
   * ======================================================================== */
  function depositSplit(state, opts) {
    const spendAmount = Math.max(0, toInt(opts.spendAmount, 0));
    const saveAmount = Math.max(0, toInt(opts.saveAmount, 0));
    const source = opts.source || 'allowance'; // 'allowance' | 'chore' | 'gift'
    const now = typeof opts.now === 'number' ? opts.now : getEffectiveNow(state);
    const defaultEmoji = source === 'chore' ? '🧹' : (source === 'gift' ? '🎁' : '🪙');
    const defaultNote = source === 'chore' ? 'Hemmajobb' : (source === 'gift' ? 'Present' : 'Veckopeng');
    const emoji = opts.emoji || defaultEmoji;
    const note = opts.note || defaultNote;

    if (spendAmount > 0) {
      state.spendBalance = toInt(state.spendBalance) + spendAmount;
      addTransaction(state, {
        date: now,
        bucket: 'spend',
        type: source,
        amount: spendAmount,
        emoji,
        note: note + ' → Spendera'
      });
    }

    let createdLot = null;
    if (saveAmount > 0) {
      state.save.ownSavings = toInt(state.save.ownSavings) + saveAmount;
      const bonusEligible = source === 'allowance' || source === 'chore';
      const bonusRate = Number(state.settings.bonusRate) || 0;
      const maturityDays = Math.max(1, toInt(state.settings.bonusMaturityDays, DEFAULT_BONUS_MATURITY_DAYS));
      const pendingBonus = bonusEligible ? Math.round(saveAmount * bonusRate) : 0;

      createdLot = {
        id: makeId('lot'),
        depositedAt: now,
        originalAmount: saveAmount,
        remainingAmount: saveAmount,
        source,
        bonusEligible,
        bonusRate,
        maturityDays,
        pendingBonus,
        bonusStatus: bonusEligible && pendingBonus > 0 ? 'pending' : 'none'
      };
      state.save.lots.push(createdLot);

      addTransaction(state, {
        date: now,
        bucket: 'save',
        type: source,
        amount: saveAmount,
        emoji,
        note: note + ' → Spara'
      });
    }

    if (opts.pendingAllowanceId) {
      state.pendingAllowances = state.pendingAllowances.filter(p => p.id !== opts.pendingAllowanceId);
    }

    state.updatedAt = Date.now();
    return { spendAmount, saveAmount, createdLot };
  }

  /**
   * Distribute an integer withdrawal across [ownSavings, bonusEarned, interestEarned]
   * using largest-remainder integer rounding so exact invariants always hold.
   */
  function allocateSaveWithdrawal(state, amount) {
    const own = toInt(state.save.ownSavings);
    const bonus = toInt(state.save.bonusEarned);
    const interest = toInt(state.save.interestEarned);
    const total = own + bonus + interest;

    if (amount >= total) {
      return { ownDeduct: own, bonusDeduct: bonus, interestDeduct: interest };
    }

    const parts = [
      { key: 'ownDeduct', balance: own, exact: (own / total) * amount },
      { key: 'bonusDeduct', balance: bonus, exact: (bonus / total) * amount },
      { key: 'interestDeduct', balance: interest, exact: (interest / total) * amount }
    ];

    const result = { ownDeduct: 0, bonusDeduct: 0, interestDeduct: 0 };
    let used = 0;
    for (const p of parts) {
      const base = Math.min(p.balance, Math.floor(p.exact));
      result[p.key] = base;
      p.rem = p.exact - Math.floor(p.exact);
      used += base;
    }

    let left = amount - used;
    parts.sort((a, b) => b.rem - a.rem);
    for (const p of parts) {
      if (left <= 0) break;
      if (result[p.key] < p.balance) {
        result[p.key] += 1;
        left -= 1;
      }
    }
    return result;
  }

  /**
   * Compute LIFO lot reductions for an ownSavings deduction.
   * Targets newest immature bonus-eligible lots first, then remaining lots newest-first.
   */
  function planLotReductions(lots, ownDeduct) {
    let remaining = toInt(ownDeduct);
    const reductions = [];
    let lostPendingBonus = 0;

    // Pass 1: newest pending-bonus lots (LIFO)
    const pendingIndexes = [];
    const otherIndexes = [];
    for (let i = lots.length - 1; i >= 0; i--) {
      if (toInt(lots[i].remainingAmount) <= 0) continue;
      if (lots[i].bonusStatus === 'pending') pendingIndexes.push(i);
      else otherIndexes.push(i);
    }

    const order = pendingIndexes.concat(otherIndexes);
    for (const idx of order) {
      if (remaining <= 0) break;
      const lot = lots[idx];
      const avail = toInt(lot.remainingAmount);
      const take = Math.min(avail, remaining);
      const newRem = avail - take;
      let newPendingBonus = toInt(lot.pendingBonus);
      let forfeited = 0;
      if (lot.bonusStatus === 'pending') {
        newPendingBonus = Math.round(newRem * (Number(lot.bonusRate) || 0));
        forfeited = toInt(lot.pendingBonus) - newPendingBonus;
        lostPendingBonus += forfeited;
      }
      reductions.push({ idx, take, newRem, newPendingBonus, forfeited });
      remaining -= take;
    }

    return { reductions, lostPendingBonus };
  }

  function previewSaveWithdrawal(state, amount) {
    const amt = Math.max(0, toInt(amount, 0));
    const total = getSaveTotal(state);
    if (amt <= 0 || amt > total) {
      return { valid: false, total, lostPendingBonus: 0, affectedLotsCount: 0, allocation: null };
    }
    const allocation = allocateSaveWithdrawal(state, amt);
    const plan = planLotReductions(state.save.lots, allocation.ownDeduct);
    return {
      valid: true,
      total,
      lostPendingBonus: plan.lostPendingBonus,
      affectedLotsCount: plan.reductions.filter(r => r.forfeited > 0).length,
      allocation
    };
  }

  function withdrawFromSave(state, opts) {
    const amount = Math.max(0, toInt(opts.amount, 0));
    const total = getSaveTotal(state);
    if (amount <= 0 || amount > total) {
      throw new Error('Ogiltigt uttagsbelopp från Spara.');
    }
    const now = typeof opts.now === 'number' ? opts.now : getEffectiveNow(state);
    const allocation = allocateSaveWithdrawal(state, amount);
    const plan = planLotReductions(state.save.lots, allocation.ownDeduct);

    // Apply lot reductions
    for (const r of plan.reductions) {
      const lot = state.save.lots[r.idx];
      lot.remainingAmount = r.newRem;
      if (lot.bonusStatus === 'pending') {
        lot.pendingBonus = r.newPendingBonus;
        if (lot.remainingAmount <= 0) {
          lot.bonusStatus = 'forfeited';
          lot.pendingBonus = 0;
        } else if (lot.pendingBonus <= 0) {
          lot.bonusStatus = 'none';
          lot.pendingBonus = 0;
        }
      }
    }
    // Remove fully empty non-pending lots to keep storage lean
    state.save.lots = state.save.lots.filter(l => toInt(l.remainingAmount) > 0);

    // Apply balance deductions
    state.save.ownSavings = toInt(state.save.ownSavings) - allocation.ownDeduct;
    state.save.bonusEarned = toInt(state.save.bonusEarned) - allocation.bonusDeduct;
    state.save.interestEarned = toInt(state.save.interestEarned) - allocation.interestDeduct;

    // Keep lastViewed markers bounded so future gains flash properly
    state.save.lastViewedBonus = Math.min(toInt(state.save.lastViewedBonus), toInt(state.save.bonusEarned));
    state.save.lastViewedInterest = Math.min(toInt(state.save.lastViewedInterest), toInt(state.save.interestEarned));

    if (opts.isTransferToSpend) {
      state.spendBalance = toInt(state.spendBalance) + amount;
      addTransaction(state, {
        date: now,
        bucket: 'both',
        type: 'transfer',
        amount,
        emoji: '🔄',
        note: opts.note || 'Flytt: Spara → Spendera'
      });
    } else {
      addTransaction(state, {
        date: now,
        bucket: 'save',
        type: 'purchase',
        amount: -amount,
        emoji: opts.emoji || '🛍️',
        note: opts.note || 'Köp från Spara'
      });
    }

    state.updatedAt = Date.now();
    return {
      amount,
      allocation,
      lostPendingBonus: plan.lostPendingBonus
    };
  }

  function withdrawFromSpend(state, opts) {
    const amount = Math.max(0, toInt(opts.amount, 0));
    if (amount <= 0 || amount > toInt(state.spendBalance)) {
      throw new Error('Ogiltigt uttagsbelopp från Spendera.');
    }
    const now = typeof opts.now === 'number' ? opts.now : getEffectiveNow(state);
    state.spendBalance = toInt(state.spendBalance) - amount;
    addTransaction(state, {
      date: now,
      bucket: 'spend',
      type: 'purchase',
      amount: -amount,
      emoji: opts.emoji || '🛍️',
      note: opts.note || 'Köp från Spendera'
    });
    state.updatedAt = Date.now();
    return { amount };
  }

  function transferSpendToSave(state, opts) {
    const amount = Math.max(0, toInt(opts.amount, 0));
    if (amount <= 0 || amount > toInt(state.spendBalance)) {
      throw new Error('Ogiltigt belopp för flytt.');
    }
    const now = typeof opts.now === 'number' ? opts.now : getEffectiveNow(state);
    state.spendBalance = toInt(state.spendBalance) - amount;
    state.save.ownSavings = toInt(state.save.ownSavings) + amount;
    state.save.lots.push({
      id: makeId('lot'),
      depositedAt: now,
      originalAmount: amount,
      remainingAmount: amount,
      source: 'transfer',
      bonusEligible: false,
      bonusRate: 0,
      maturityDays: state.settings.bonusMaturityDays,
      pendingBonus: 0,
      bonusStatus: 'none'
    });
    addTransaction(state, {
      date: now,
      bucket: 'both',
      type: 'transfer',
      amount,
      emoji: '🔄',
      note: opts.note || 'Flytt: Spendera → Spara'
    });
    state.updatedAt = Date.now();
    return { amount };
  }

  return {
    MS_PER_DAY,
    DEFAULT_WEEKLY_ALLOWANCE,
    DEFAULT_COIN_VALUE,
    DEFAULT_BONUS_RATE,
    DEFAULT_BONUS_MATURITY_DAYS,
    DEFAULT_DAYS_PER_MONTH,
    DEFAULT_SCHEDULE_WEEKDAY,
    DEFAULT_SCHEDULE_TIME,
    DEFAULT_INTEREST_TIERS,
    MAX_QUEUED_ALLOWANCES,
    createDefaultState,
    normalizeState,
    normalizeTiers,
    hashPin,
    generateAdultChallenge,
    getAgeYears,
    isBirthdayToday,
    resetSimulatedTime,
    getEffectiveNow,
    getSaveTotal,
    getPendingBonusTotal,
    getUnseenSaveGains,
    markSaveViewed,
    computeMonthlyInterest,
    computeDailyInterest,
    getPreviousScheduledSlot,
    getNextScheduledSlot,
    initializeScheduleAnchor,
    reconcileState,
    makeCoins,
    splitBill,
    depositSplit,
    previewSaveWithdrawal,
    withdrawFromSave,
    withdrawFromSpend,
    transferSpendToSave
  };
});
