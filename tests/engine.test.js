'use strict';

const assert = require('assert');
const Engine = require('../js/engine.js');
const QR = require('../js/qr.js');

function assertApprox(actual, expected, eps, msg) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    (msg || 'Expected approx') + ': got ' + actual + ', expected ' + expected
  );
}

// 1. Test marginal 3-tier monthly & daily interest (no cliffs)
(function testInterestTiers() {
  assertApprox(Engine.computeMonthlyInterest(0), 0, 1e-9, '0 kr');
  assertApprox(Engine.computeMonthlyInterest(100), 10, 1e-9, '100 kr @ 10%');
  assertApprox(Engine.computeMonthlyInterest(200), 20, 1e-9, '200 kr @ 10%');
  assertApprox(Engine.computeMonthlyInterest(250), 22.5, 1e-9, '250 kr marginal');
  assertApprox(Engine.computeMonthlyInterest(1000), 60, 1e-9, '1000 kr marginal');
  assertApprox(Engine.computeMonthlyInterest(2000), 80, 1e-9, '2000 kr marginal');
  assertApprox(Engine.computeDailyInterest(1000), 2, 1e-9, '1000 kr daily');
  assert.ok(
    Engine.computeMonthlyInterest(201) > Engine.computeMonthlyInterest(200),
    'No cliff at 200 -> 201'
  );
  assert.ok(
    Engine.computeMonthlyInterest(1001) > Engine.computeMonthlyInterest(1000),
    'No cliff at 1000 -> 1001'
  );
})();

// 2. Test fractional daily interest accumulates to whole kr
(function testFractionalCarryover() {
  const t0 = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const s = Engine.createDefaultState(t0);
  s.profile.onboarded = true;
  s.settings.allowanceSchedule.enabled = false;
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 100, source: 'gift', now: t0 });

  // After 2 days: 100 * 0.10 / 30 * 2 = 0.666... -> 0 whole kr yet
  const r2 = Engine.reconcileState(s, t0 + 2 * Engine.MS_PER_DAY);
  assert.strictEqual(r2.interestCredited, 0, 'Should not credit sub-1 kr');
  assert.strictEqual(s.save.interestEarned, 0);

  // After 3rd day: total = 1.0 kr -> credits 1 whole kr!
  const r3 = Engine.reconcileState(s, t0 + 3 * Engine.MS_PER_DAY);
  assert.strictEqual(r3.interestCredited, 1, 'Should credit 1 whole kr after 3 days');
  assert.strictEqual(s.save.interestEarned, 1);
  assert.strictEqual(Engine.getUnseenSaveGains(s).unseenInterest, 1);
  Engine.markSaveViewed(s);
  assert.strictEqual(Engine.getUnseenSaveGains(s).unseenInterest, 0);
})();

// 3. Test 30-day bonus hatching for allowance & chore, NONE for gift/transfer
(function testBonusMaturity() {
  const t0 = new Date(2026, 0, 1, 12, 0, 0).getTime();
  const s = Engine.createDefaultState(t0);
  s.profile.onboarded = true;
  s.settings.allowanceSchedule.enabled = false;

  Engine.depositSplit(s, { spendAmount: 20, saveAmount: 40, source: 'allowance', now: t0 });
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 20, source: 'chore', now: t0 });
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 100, source: 'gift', now: t0 });
  Engine.transferSpendToSave(s, { amount: 10, now: t0 });

  assert.strictEqual(s.spendBalance, 10);
  assert.strictEqual(s.save.ownSavings, 170);
  assert.strictEqual(Engine.getPendingBonusTotal(s), 30, 'Only 40+20 eligible -> 30 kr bonus');

  // Day 29: still pending
  Engine.reconcileState(s, t0 + 29 * Engine.MS_PER_DAY);
  assert.strictEqual(s.save.bonusEarned, 0, 'Not matured on day 29');
  assert.strictEqual(Engine.getPendingBonusTotal(s), 30);

  // Day 30: hatches +30 kr!
  const r30 = Engine.reconcileState(s, t0 + 30 * Engine.MS_PER_DAY);
  assert.strictEqual(r30.bonusMatured, 30, 'Bonus hatches on day 30');
  assert.strictEqual(s.save.bonusEarned, 30);
  assert.strictEqual(Engine.getPendingBonusTotal(s), 0);
  assert.strictEqual(Engine.getUnseenSaveGains(s).unseenBonus, 30);
})();

// 4. Test LIFO withdrawal before 30 days & exact integer invariants
(function testLifoAndInvariants() {
  const t0 = new Date(2026, 0, 1, 9, 0, 0).getTime();
  const s = Engine.createDefaultState(t0);
  s.profile.onboarded = true;
  s.settings.allowanceSchedule.enabled = false;

  // Deposit 100 allowance (matured after 30 days -> +50 bonus)
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 100, source: 'allowance', now: t0 });
  Engine.reconcileState(s, t0 + 30 * Engine.MS_PER_DAY);
  assert.strictEqual(s.save.bonusEarned, 50);

  // Deposit 40 new chore on day 31 (pending +20 bonus)
  const t31 = t0 + 31 * Engine.MS_PER_DAY;
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 40, source: 'chore', now: t31 });
  assert.strictEqual(Engine.getPendingBonusTotal(s), 20);

  const totalBefore = Engine.getSaveTotal(s);
  const preview = Engine.previewSaveWithdrawal(s, 30);
  assert.strictEqual(preview.valid, true);
  assert.ok(preview.lostPendingBonus > 0, 'Early withdrawal forfeits pending bonus');

  const wd = Engine.withdrawFromSave(s, { amount: 30, isTransferToSpend: true, now: t31 });
  assert.strictEqual(Engine.getSaveTotal(s), totalBefore - 30, 'Exact total invariant');
  assert.strictEqual(s.spendBalance, 30, 'Transfer added to spendBalance');
  const sumLots = s.save.lots.reduce((acc, l) => acc + l.remainingAmount, 0);
  assert.strictEqual(sumLots, s.save.ownSavings, 'sum(lots) === ownSavings invariant');
  assert.strictEqual(wd.lostPendingBonus, preview.lostPendingBonus, 'Preview matches actual');

  // Full drain zeros all three components
  const rest = Engine.getSaveTotal(s);
  Engine.withdrawFromSave(s, { amount: rest, now: t31 });
  assert.strictEqual(s.save.ownSavings, 0);
  assert.strictEqual(s.save.bonusEarned, 0);
  assert.strictEqual(s.save.interestEarned, 0);
  assert.strictEqual(s.save.lots.length, 0);
})();

// 5. Test scheduled weekly allowance (no retroactive burst, no double-fire, queues missed weeks)
(function testScheduledAllowance() {
  // Friday 2026-01-02 18:00 local time
  const fri = new Date(2026, 0, 2, 18, 0, 0).getTime();
  const s = Engine.createDefaultState(fri);
  s.profile.onboarded = true;
  s.settings.weeklyAllowance = 30;
  s.settings.allowanceSchedule = {
    enabled: true,
    weekday: 6, // Saturday
    time: '09:00',
    lastIssuedSlot: null
  };
  Engine.initializeScheduleAnchor(s, fri);

  // Immediately reconciling on Friday must NOT fire retroactively
  const r0 = Engine.reconcileState(s, fri);
  assert.strictEqual(r0.allowancesAdded, 0, 'No retroactive allowance');
  assert.strictEqual(s.pendingAllowances.length, 0);

  // Saturday 08:59 -> still not due
  const satBefore = new Date(2026, 0, 3, 8, 59, 0).getTime();
  assert.strictEqual(Engine.reconcileState(s, satBefore).allowancesAdded, 0);

  // Saturday 09:01 -> due!
  const satAfter = new Date(2026, 0, 3, 9, 1, 0).getTime();
  const r1 = Engine.reconcileState(s, satAfter);
  assert.strictEqual(r1.allowancesAdded, 1);
  assert.strictEqual(s.pendingAllowances.length, 1);
  assert.strictEqual(s.pendingAllowances[0].amount, 30);

  // Repeating reconcile does not double-fire
  assert.strictEqual(Engine.reconcileState(s, satAfter + 60000).allowancesAdded, 0);
  assert.strictEqual(s.pendingAllowances.length, 1);

  // Fast-forward 2 weeks -> queues 2 more (total 3)
  const twoWeeks = new Date(2026, 0, 17, 10, 0, 0).getTime();
  assert.strictEqual(Engine.reconcileState(s, twoWeeks).allowancesAdded, 2);
  assert.strictEqual(s.pendingAllowances.length, 3);
})();

// 6. Test makeCoins splitting & smart SEK banknote scaling
(function testCoins() {
  assert.deepStrictEqual(Engine.makeCoins(30, 10), [10, 10, 10]);
  assert.deepStrictEqual(Engine.makeCoins(35, 10), [10, 10, 10, 5]);
  assert.deepStrictEqual(Engine.makeCoins(7, 10), [7]);
  assert.deepStrictEqual(Engine.makeCoins(0, 10), []);
  assert.deepStrictEqual(Engine.makeCoins(100, 10), [10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);

  const cases = [100, 150, 200, 500, 530, 1000, 1500, 2500];
  for (const amt of cases) {
    const pieces = Engine.makeCoins(amt, 10);
    const sum = pieces.reduce((a, b) => a + b, 0);
    assert.strictEqual(sum, amt, 'Exact sum invariant for ' + amt);
    assert.ok(pieces.length <= 12, 'Manageable count for ' + amt + ': got ' + pieces.length);
  }

  const c200 = Engine.makeCoins(200, 10);
  assert.ok(c200.includes(50), '200 kr includes 50 kr bills');
  assert.ok(c200.length <= 10, '200 kr has <= 10 pieces');

  const c500 = Engine.makeCoins(500, 10);
  assert.ok(c500.includes(100) && c500.includes(50), '500 kr includes 100 and 50 kr bills');
  assert.ok(c500.length <= 10, '500 kr has <= 10 pieces');

  const c1500 = Engine.makeCoins(1500, 10);
  assert.ok(c1500.includes(500) && c1500.includes(100), '1500 kr includes 500 and 100 kr bills');
  assert.ok(c1500.length <= 10, '1500 kr has <= 10 pieces');

  // On-demand bill splitting (Växla)
  assert.deepStrictEqual(Engine.splitBill(500, 10), [100, 100, 100, 100, 100]);
  assert.deepStrictEqual(Engine.splitBill(100, 10), [50, 50]);
  assert.deepStrictEqual(Engine.splitBill(50, 10), [10, 10, 10, 10, 10]);
  assert.strictEqual(Engine.splitBill(10, 10), null);
})();

// 7. Test offline SVG QR generator for ~190-char realistic setup URL
(function testQrGenerator() {
  const sampleUrl = 'https://pholx.github.io/barn-banken/#setup=' + 'A'.repeat(160);
  const matrix = QR.encodeMatrix(sampleUrl);
  assert.ok(matrix.version >= 8 && matrix.version <= 10, 'Expected QR v8-v10 for ~205 chars, got v' + matrix.version);
  assert.strictEqual(matrix.modules.length, matrix.version * 4 + 17);

  const svg = QR.toSvg(sampleUrl, { size: 220, margin: 4 });
  assert.ok(svg.startsWith('<svg '), 'Valid SVG start');
  assert.ok(svg.includes('<path d="M'), 'Contains module paths');
  assert.ok(svg.endsWith('</svg>'), 'Valid SVG end');
})();

// 8. Regression test: resetting simulated time re-anchors allowance schedule so +7d fires again
(function testResetTestTimeReanchorsSchedule() {
  const realNow = new Date(2026, 11, 23, 18, 0, 0).getTime(); // Wed Dec 23 2026 18:00
  const s = Engine.createDefaultState(realNow);
  s.profile.onboarded = true;
  s.settings.allowanceSchedule = { enabled: true, weekday: 6, time: '09:00', lastIssuedSlot: null };
  Engine.initializeScheduleAnchor(s, realNow);

  // Jump forward +30 days
  s.simulatedOffsetDays = 30;
  const r1 = Engine.reconcileState(s, realNow);
  assert.ok(r1.allowancesAdded >= 4, 'Expected >=4 allowances after +30d');

  // Reset simulated time & re-anchor schedule (same as #btn-sim-reset)
  s.simulatedOffsetDays = 0;
  s.save.lastInterestDate = realNow;
  s.pendingAllowances = [];
  Engine.initializeScheduleAnchor(s, realNow);

  // Next +7 days must immediately issue a fresh weekly allowance
  s.simulatedOffsetDays = 7;
  const r2 = Engine.reconcileState(s, realNow);
  assert.strictEqual(r2.allowancesAdded, 1, 'Expected 1 allowance after reset and +7d');
  assert.strictEqual(s.pendingAllowances.length, 1);
})();

// 9. Test birthdate helpers & resetSimulatedTime clamping future lots
(function testBirthdateAndResetSim() {
  const ref = new Date(2026, 5, 15, 12, 0, 0).getTime(); // 2026-06-15
  assert.strictEqual(Engine.getAgeYears('2021-06-14', ref), 5);
  assert.strictEqual(Engine.getAgeYears('2021-06-15', ref), 5);
  assert.strictEqual(Engine.getAgeYears('2021-06-16', ref), 4);
  assert.strictEqual(Engine.getAgeYears('', ref), null);
  assert.strictEqual(Engine.isBirthdayToday('2021-06-15', ref), true);
  assert.strictEqual(Engine.isBirthdayToday('2021-06-14', ref), false);

  const s = Engine.createDefaultState(ref);
  s.profile.onboarded = true;
  s.settings.simulationMode = true;
  s.simulatedOffsetDays = 14;
  Engine.depositSplit(s, { spendAmount: 0, saveAmount: 40, source: 'allowance', now: Engine.getEffectiveNow(s, ref) });
  assert.ok(s.save.lots[0].depositedAt > ref, 'Lot deposited in simulated future');

  Engine.resetSimulatedTime(s, ref);
  assert.strictEqual(s.simulatedOffsetDays, 0);
  assert.strictEqual(s.save.lots[0].depositedAt, ref, 'Future lot clamped back to real now');
})();

// 10. Test adult algebra challenge generator (local-only Forgot PIN check)
(function testAdultChallenge() {
  for (let i = 0; i < 50; i++) {
    const ch = Engine.generateAdultChallenge();
    assert.strictEqual(ch.a * ch.answer + ch.b, ch.c, 'Equation holds: ax + b = c');
    assert.ok(ch.answer >= 11 && ch.answer <= 29, 'Expected integer x in [11..29], got ' + ch.answer);
    assert.ok(ch.question.startsWith('Lös för x: '), 'Expected Swedish prompt');
  }
})();

(function testZeroPendingBonusLotTransition() {
  const s = Engine.createDefaultState();
  s.profile.onboarded = true;
  s.settings.bonusRate = 0.25;
  s.settings.bonusMaturityDays = 14;
  s.settings.allowanceSchedule.enabled = false;
  const t0 = Date.UTC(2026, 0, 1, 10, 0, 0);
  s.save.lastInterestDate = t0;

  Engine.depositSplit(s, { source: 'chore', spendAmount: 0, saveAmount: 10, now: t0 });
  assert.strictEqual(s.save.lots.length, 1);
  assert.strictEqual(s.save.lots[0].pendingBonus, 3, 'Expected Math.round(10 * 0.25) === 3');
  assert.strictEqual(s.save.lots[0].bonusStatus, 'pending');

  Engine.withdrawFromSave(s, { amount: 9, now: t0 + Engine.MS_PER_DAY });
  assert.strictEqual(s.save.lots.length, 1);
  assert.strictEqual(s.save.lots[0].remainingAmount, 1);
  assert.strictEqual(s.save.lots[0].pendingBonus, 0);
  assert.strictEqual(s.save.lots[0].bonusStatus, 'none', 'Lot with 0 kr pending bonus must not remain pending');
})();

console.log('ALL_TESTS_PASSED (11 suites)');
