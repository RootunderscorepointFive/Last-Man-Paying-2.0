const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeGwPts, resolveCaptain, fillCaptainGaps } = require('../sync_fpl');

test('computeGwPts: finished GWs net the hit from row.points', () => {
  const rows = [
    { event: 1, points: 60, event_transfers_cost: 0 },
    { event: 2, points: 70, event_transfers_cost: 4 },
  ];
  const { gwPts, gwHits } = computeGwPts(rows, 3, 190);
  assert.deepEqual(gwHits, [0, 4, 0]);
  assert.equal(gwPts[0], 60);
  assert.equal(gwPts[1], 66); // 70 - 4
});

test('computeGwPts: the live GW does NOT subtract its hit a second time (regression for the double-count bug)', () => {
  // Two finished GWs (60, then 66 net-of-a-4-hit) = 126 settled so far.
  // League total is already-live and already nets this GW's own hit — the
  // bug was subtracting `hits` again here, undercounting by exactly that.
  const rows = [
    { event: 1, points: 60, event_transfers_cost: 0 },
    { event: 2, points: 70, event_transfers_cost: 4 },
  ];
  const mTotal = 185; // 126 settled + 59 this GW (GW3's own hit already netted in)
  const { gwPts, gwHits } = computeGwPts(rows, 3, mTotal);
  assert.equal(gwHits[2], 0); // no row for GW3 yet — hit not knowable from history
  assert.equal(gwPts[2], 59); // 185 - 126, NOT 185 - 126 - hits
  assert.equal(gwPts.reduce((a, b) => a + b, 0), mTotal); // sum must equal total, always
});

test('computeGwPts: live GW with a known hit (row already exists, e.g. re-synced after a late history update) still isn\'t double-subtracted', () => {
  const rows = [
    { event: 1, points: 60, event_transfers_cost: 0 },
    { event: 2, points: 70, event_transfers_cost: 4 },
    { event: 3, points: 0, event_transfers_cost: 4 }, // history hasn't settled GW3's points yet, but the hit is known
  ];
  const mTotal = 185;
  const { gwPts, gwHits } = computeGwPts(rows, 3, mTotal);
  assert.equal(gwHits[2], 4);
  assert.equal(gwPts[2], 59); // still 185 - 126 — the known hit must not be subtracted again
  assert.equal(gwPts.reduce((a, b) => a + b, 0), mTotal);
});

test('computeGwPts: no hits anywhere sums cleanly', () => {
  const rows = [
    { event: 1, points: 50, event_transfers_cost: 0 },
    { event: 2, points: 55, event_transfers_cost: 0 },
  ];
  const { gwPts, gwHits } = computeGwPts(rows, 3, 160);
  assert.deepEqual(gwHits, [0, 0, 0]);
  assert.deepEqual(gwPts, [50, 55, 55]);
  assert.equal(gwPts.reduce((a, b) => a + b, 0), 160);
});

test('computeGwPts: a missing history row (brand new manager) treats the finished GW as 0, not a crash', () => {
  const rows = [{ event: 2, points: 40, event_transfers_cost: 0 }];
  const { gwPts, gwHits } = computeGwPts(rows, 2, 40);
  assert.equal(gwPts[0], 0); // no GW1 row
  assert.equal(gwHits[0], 0);
  assert.equal(gwPts[1], 40);
});

test('computeGwPts: sum(gwPts) always equals mTotal regardless of hit pattern (the property the original bug violated)', () => {
  const scenarios = [
    { rows: [{ event: 1, points: 60, event_transfers_cost: 0 }], currentGW: 2, mTotal: 130 },
    { rows: [{ event: 1, points: 60, event_transfers_cost: 8 }], currentGW: 2, mTotal: 100 },
    { rows: [], currentGW: 1, mTotal: 45 },
  ];
  for (const { rows, currentGW, mTotal } of scenarios) {
    const { gwPts } = computeGwPts(rows, currentGW, mTotal);
    assert.equal(gwPts.reduce((a, b) => a + b, 0), mTotal, `mismatch for ${JSON.stringify({ rows, currentGW, mTotal })}`);
  }
});

const playerMap = { 1: { web_name: 'Captain' }, 2: { web_name: 'ViceCaptain' } };

test('resolveCaptain: captain played — uses the captain, not the vice', () => {
  const picks = [{ element: 1, is_captain: true, is_vice_captain: false }, { element: 2, is_captain: false, is_vice_captain: true }];
  const live = { 1: { points: 12, minutes: 90 }, 2: { points: 4, minutes: 90 } };
  assert.deepEqual(resolveCaptain(picks, live, playerMap), { name: 'Captain', points: 12 });
});

test('resolveCaptain: captain did not play (0 minutes) — falls back to the vice-captain', () => {
  const picks = [{ element: 1, is_captain: true, is_vice_captain: false }, { element: 2, is_captain: false, is_vice_captain: true }];
  const live = { 1: { points: 0, minutes: 0 }, 2: { points: 8, minutes: 90 } };
  assert.deepEqual(resolveCaptain(picks, live, playerMap), { name: 'ViceCaptain', points: 8 });
});

test('resolveCaptain: neither captain nor vice-captain played — armband still goes to the vice (FPL\'s own rule), scoring 0', () => {
  const picks = [{ element: 1, is_captain: true, is_vice_captain: false }, { element: 2, is_captain: false, is_vice_captain: true }];
  const live = { 1: { points: 0, minutes: 0 }, 2: { points: 0, minutes: 0 } };
  assert.deepEqual(resolveCaptain(picks, live, playerMap), { name: 'ViceCaptain', points: 0 });
});

test('resolveCaptain: no vice-captain pick present at all (malformed data) returns null, not a crash', () => {
  const picks = [{ element: 1, is_captain: true, is_vice_captain: false }];
  const live = { 1: { points: 0, minutes: 0 } };
  assert.equal(resolveCaptain(picks, live, playerMap), null);
});

test('resolveCaptain: no live data for the captain at all (missing from the live map) treats them as not having played', () => {
  const picks = [{ element: 1, is_captain: true, is_vice_captain: false }, { element: 2, is_captain: false, is_vice_captain: true }];
  const live = { 2: { points: 6, minutes: 90 } };
  assert.deepEqual(resolveCaptain(picks, live, playerMap), { name: 'ViceCaptain', points: 6 });
});

const capPicks = { picks: [{ element: 1, is_captain: true }, { element: 2, is_vice_captain: true }] };
const capLive = { elements: [{ id: 1, stats: { total_points: 9, minutes: 90 } }, { id: 2, stats: { total_points: 3, minutes: 90 } }] };
const gapOpts = extra => ({ entry: 7, currentGW: 3, playerMap, liveCache: {}, deadline: Date.now() + 60000, ...extra });

test('fillCaptainGaps: fills finished GWs only, and never re-fetches a logged one', async () => {
  const log = { 1: { name: 'Kept', points: 1 } }, urls = [];
  await fillCaptainGaps(log, gapOpts(), async u => { urls.push(u); return u.includes('/live/') ? capLive : capPicks; });
  assert.deepEqual(log, { 1: { name: 'Kept', points: 1 }, 2: { name: 'Captain', points: 9 } });
  assert.equal(urls.length, 2);
});

test('fillCaptainGaps: a failed or empty live feed logs nothing, so the GW is retried later', async () => {
  const log = {};
  await fillCaptainGaps(log, gapOpts(), async u => {
    if (u.includes('/event/1/live/')) throw new Error('HTTP 503');
    return u.includes('/live/') ? { elements: [] } : capPicks;
  });
  assert.deepEqual(log, {});
});

test('fillCaptainGaps: stops once past its deadline', async () => {
  const log = {};
  await fillCaptainGaps(log, gapOpts({ deadline: 0 }), async () => assert.fail('should not fetch'));
  assert.deepEqual(log, {});
});
