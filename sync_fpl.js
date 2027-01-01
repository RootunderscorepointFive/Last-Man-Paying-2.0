// Refresh LIVE points/charts from the public FPL API -> fpl_data.json.
// Money/fines/bottom-finishes now live in data.json (see apply_lmp_fines.js).
// This script no longer reads any Excel file.
//
// Resilience: global player data (prices, ownership, top transfers) always loads
// from bootstrap-static FIRST, so an empty or unreachable mini-league never blocks
// the player feeds the site renders. Pre-season the standings table is empty
// (members sit in `new_entries`) and squad picks aren't public until each GW's
// deadline passes — both are treated as "nothing yet", not failures, so the sync
// always writes a usable fpl_data.json instead of aborting with nothing.

const fs = require('fs');
const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));

const API = 'https://fantasy.premierleague.com/api';
const LEAGUE_ID = config.fpl_league_id;
const DATA_FILE = 'fpl_data.json';

// Times out a stalled request (the FPL API can hang under load, e.g. around a
// deadline) and retries transient network/timeout errors and 5xx responses
// (the API's own transient failures) — never 4xx, since retrying a bad
// request or missing resource can't fix it — so one blip can't wedge the
// whole job for 15 minutes.
async function fetchJSON(url, { retries = 2, timeoutMs = 15000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let r;
    try {
      r = await fetch(url, { headers: { 'User-Agent': 'LMP-Terminal/1.0' }, signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      if (attempt >= retries) throw new Error(`${url} -> ${e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : e.message}`);
      await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
      continue;
    }
    clearTimeout(timer);
    if (!r.ok) {
      if (r.status >= 500 && attempt < retries) {
        await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
        continue;
      }
      throw new Error(`${url} -> HTTP ${r.status}`);
    }
    return r.json();
  }
}

// Soft fetch: a missing per-manager endpoint (e.g. picks before a deadline)
// degrades to a fallback instead of killing the whole sync.
async function fetchSoft(url, fallback, label) {
  try { return await fetchJSON(url); }
  catch (e) { console.warn(`    ${label} unavailable (${e.message})`); return fallback; }
}

// Per-GW points, isolated and testable — this is what got the live-GW hit
// double-counted (see git history) and had no test coverage to catch it.
// `rows` is entry/{id}/history/'s `current` array; `mTotal` is the league
// standings' live cumulative total for this entry.
//
// FPL settles a finished GW's points into `row.points` (pre-hit) with the
// hit itself in `row.event_transfers_cost` — so that GW's net score is
// `row.points - hits`. The live/in-progress GW isn't settled yet, so it's
// derived as (live cumulative total so far) minus (already-settled prior
// GWs) — and `mTotal` already has *this* GW's hit baked in (FPL applies it
// at the deadline, before kickoff), so it must NOT be subtracted again.
function computeGwPts(rows, currentGW, mTotal) {
  let priorCum = 0;
  const gwPts = [], gwHits = [];
  for (let gw = 1; gw <= currentGW; gw++) {
    const row = rows.find(h => h.event === gw);
    const hits = row ? row.event_transfers_cost : 0;
    const pts = gw < currentGW ? (row ? row.points - hits : 0) : (mTotal || 0) - priorCum;
    gwPts.push(pts); gwHits.push(hits);
    priorCum += pts;
  }
  return { gwPts, gwHits };
}

// Resolves a GW's effective captain (post-vice-captain-fallback) and the raw
// points they scored that GW, from a picks payload and that GW's
// live-points-by-element map. Shared by the current-GW resolution in the main
// per-manager loop and the season-long captain-log backfill below, so the
// "did the captain actually play" rule only lives in one place.
function resolveCaptain(rawPicks, liveByElementForGw, playerMap) {
  const capPick = rawPicks.find(p => p.is_captain);
  const vcPick = rawPicks.find(p => p.is_vice_captain);
  const capMinutes = capPick ? (liveByElementForGw[capPick.element] || {}).minutes || 0 : 0;
  const effectiveId = capMinutes > 0 ? (capPick && capPick.element) : (vcPick && vcPick.element);
  if (!effectiveId) return null;
  const pl = playerMap[effectiveId] || {};
  return { name: pl.web_name || 'Unknown', points: (liveByElementForGw[effectiveId] || {}).points || 0 };
}

const liveMap = live => Object.fromEntries((live.elements || []).map(e =>
  [e.id, { points: (e.stats || {}).total_points || 0, minutes: (e.stats || {}).minutes || 0 }]));

// Fills a manager's captain log for finished GWs it's missing. A logged GW is
// never re-fetched, so nothing is logged unless both requests succeeded; a gap
// is simply retried next run. Stops at `deadline` so a slow FPL API can't eat
// the job's time limit and block the normal points sync.
async function fillCaptainGaps(log, { entry, currentGW, playerMap, liveCache, deadline }, fetcher = fetchJSON) {
  for (let gw = 1; gw < currentGW; gw++) {
    if (log[gw]) continue;
    if (Date.now() > deadline) return;
    try {
      if (!liveCache[gw]) {
        const live = await fetcher(`${API}/event/${gw}/live/`);
        if (!(live.elements || []).length) throw new Error(`no live data for GW${gw}`);
        liveCache[gw] = liveMap(live);
      }
      const { picks } = await fetcher(`${API}/entry/${entry}/event/${gw}/picks/`);
      const cap = resolveCaptain(picks || [], liveCache[gw], playerMap);
      if (cap) log[gw] = cap;
    } catch (e) { console.warn(`    captain GW${gw} not logged, will retry (${e.message})`); }
  }
}

async function sync() {
  console.log(`Syncing live points for league ${LEAGUE_ID}...`);

  // Season-long captain log, for the end-of-season "Captain of the Season"
  // award — fpl_data.json is fully regenerated every run, so carry the log
  // forward from the previous run rather than losing it. A finished GW's
  // picks/points never change, so once a GW is logged for a manager it's
  // never re-fetched — only the very first run after this shipped pays the
  // cost of backfilling the season so far.
  let captainLog = {};
  try { captainLog = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).captainLog || {}; } catch {}
  const liveCache = {}; // gw -> points/minutes by player, shared across managers
  const captainDeadline = Date.now() + 3 * 60 * 1000;

  // 1) Global player data — always available, loaded first so it survives an
  //    empty/broken league below.
  const bootstrap = await fetchJSON(`${API}/bootstrap-static/`);

  // The gameweek currently underway (deadline passed, live scores flowing) is
  // `is_current`, not `finished` — `finished` only flips true once bonus points
  // are confirmed, a day or two after the last match. Gating on `finished` left
  // currentGW at 0 for the whole live gameweek, even though history.current
  // already carries a live provisional row for it — hence live points never
  // showing and the site stuck on its off-season "GW0" state mid-gameweek.
  const currentEvent = bootstrap.events.find(e => e.is_current)
    || [...bootstrap.events].filter(e => e.finished).pop();
  const currentGW = currentEvent ? currentEvent.id : 0;   // 0 = no GW started yet
  // The event whose squads are (or are about to become) public — used only to
  // read picks. Picks 404 until that GW's deadline passes; that's handled softly.
  const squadEvent = currentEvent
    || bootstrap.events.find(e => e.is_next)
    || bootstrap.events[0];
  const squadGW = squadEvent ? squadEvent.id : 1;

  // Next transfer deadline (the upcoming GW's, not the current one's — once a
  // GW is underway its own deadline has already passed) for the site's
  // countdown ticker. Null once the season has no more fixtures scheduled.
  const nextEvent = bootstrap.events.find(e => e.is_next);
  const nextDeadline = nextEvent ? nextEvent.deadline_time : null;
  const nextGW = nextEvent ? nextEvent.id : null;

  const playerMap = {};
  bootstrap.elements.forEach(p => {
    playerMap[p.id] = {
      web_name: p.web_name, team: p.team, element_type: p.element_type, code: p.code,
      now_cost: p.now_cost, selected_by_percent: p.selected_by_percent,
      costChangeEvent: p.cost_change_event || 0,
    };
  });
  const teamShortName = {};
  (bootstrap.teams || []).forEach(t => { teamShortName[t.id] = t.short_name; });

  // Live per-player points for the GW being shown in squads (one league-wide
  // call, not per-manager). 404s pre-deadline same as picks; degrades to "no
  // live points yet" rather than failing the sync.
  const liveData = squadGW
    ? await fetchSoft(`${API}/event/${squadGW}/live/`, { elements: [] }, 'live points')
    : { elements: [] };
  const liveByElement = {};
  (liveData.elements || []).forEach(e => {
    const s = e.stats || {};
    liveByElement[e.id] = {
      points: s.total_points || 0, minutes: s.minutes || 0,
      goals: s.goals_scored || 0, assists: s.assists || 0, bonus: s.bonus || 0,
      cleanSheet: !!s.clean_sheets, ownGoals: s.own_goals || 0,
      penSaved: s.penalties_saved || 0, penMissed: s.penalties_missed || 0,
      yellow: s.yellow_cards || 0, red: s.red_cards || 0, saves: s.saves || 0,
    };
  });

  // Fixture context for squads — which team each player's up against this GW,
  // home/away, and whether it's kicked off/finished. Keyed by team id since
  // that's what each player carries; a team only ever has one fixture per GW
  // (barring the rare postponement, which just leaves them with none here).
  const fixtures = squadGW ? await fetchSoft(`${API}/fixtures/?event=${squadGW}`, [], 'fixtures') : [];
  const fixtureByTeam = {};
  (fixtures || []).forEach(f => {
    const base = { kickoff_time: f.kickoff_time, started: !!f.started, finished: !!f.finished };
    fixtureByTeam[f.team_h] = { ...base, opponent: teamShortName[f.team_a] || '?', is_home: true };
    fixtureByTeam[f.team_a] = { ...base, opponent: teamShortName[f.team_h] || '?', is_home: false };
  });

  // Top FPL transfers this GW (global, not mini-league).
  const topFplTransfers = [...bootstrap.elements]
    .sort((a, b) => b.transfers_in_event - a.transfers_in_event)
    .slice(0, 20)
    .map(p => ({ id: p.id, name: p.web_name, code: p.code, position: p.element_type,
      now_cost: p.now_cost, transfers_in: p.transfers_in_event, transfers_out: p.transfers_out_event,
      selected_by_percent: p.selected_by_percent }));

  // Price movers today (global, not mini-league) — cost_change_event is FPL's
  // own running tally of today's price move in tenths of a million.
  const pricedMoves = bootstrap.elements
    .filter(p => p.cost_change_event)
    .map(p => ({ id: p.id, name: p.web_name, code: p.code, position: p.element_type,
      team: teamShortName[p.team] || '?', now_cost: p.now_cost, change: p.cost_change_event,
      selected_by_percent: p.selected_by_percent }));
  const priceRisers = pricedMoves.filter(p => p.change > 0).sort((a, b) => b.change - a.change).slice(0, 10);
  const priceFallers = pricedMoves.filter(p => p.change < 0).sort((a, b) => a.change - b.change).slice(0, 10);

  // Official FPL "Dream Team" (best XI by points, position-balanced) for the
  // GW just played — event/{gw}/live/ flags who made it via stats.in_dreamteam.
  // Only meaningful once a GW is underway/finished, hence the currentGW>0 guard.
  const liveForDreamTeam = currentGW
    ? await fetchSoft(`${API}/event/${currentGW}/live/`, { elements: [] }, 'dream team live data')
    : { elements: [] };
  const dreamTeam = (liveForDreamTeam.elements || [])
    .filter(e => e.stats && e.stats.in_dreamteam)
    .map(e => {
      const pl = playerMap[e.id] || {};
      return { id: e.id, name: pl.web_name, code: pl.code, position: pl.element_type,
        team: teamShortName[pl.team] || '?', points: e.stats.total_points || 0 };
    })
    .sort((a, b) => (a.position - b.position) || (b.points - a.points));

  const COLORS = ['#e63946','#f4845f','#4dabf7','#b197fc','#ff6b9d','#38d9a9','#9775fa','#339af0','#ff8c42','#74c0fc','#ffa94d','#5c7cfa','#c9f542','#da77f2','#63e6be','#ffe066','#ff6b6b'];

  // 2) League roster. Pre-season the standings are empty and members live in
  //    `new_entries`; a transient failure here degrades to "player data only"
  //    rather than aborting the sync.
  let managers = [];
  try {
    const leagueData = await fetchJSON(`${API}/leagues-classic/${LEAGUE_ID}/standings/`);
    const standingsRes = (leagueData.standings && leagueData.standings.results) || [];
    const newRes = (leagueData.new_entries && leagueData.new_entries.results) || [];
    const src = standingsRes.length ? standingsRes : newRes;
    managers = src.map(m => ({
      entry: m.entry,
      entry_name: m.entry_name,
      player_name: m.player_name
        || [m.player_first_name, m.player_last_name].filter(Boolean).join(' ').trim()
        || 'Unknown',
      total: m.total || 0,
    }));
    console.log(`  roster: ${managers.length} manager(s) via ${standingsRes.length ? 'standings' : 'new_entries'}`);
  } catch (e) {
    console.warn(`  league fetch failed (${e.message}); writing player data only.`);
  }

  // 3) Per-manager gameweek + squad data. Every fetch soft-fails so one manager
  //    with no history/picks yet can't sink the run.
  const gwData = [];
  for (const m of managers) {
    console.log(`  ${m.player_name}...`);
    const history = await fetchSoft(`${API}/entry/${m.entry}/history/`, { current: [], chips: [] }, 'history');
    const rows = history.current || [];
    // FPL's per-entry history is authoritative once a gameweek is settled, but
    // its `points` field for the live/in-progress gameweek sits at 0 (or
    // whatever it was at the last internal sync) for hours after kickoff —
    // even though the mini-league standings' live `total` (m.total, above)
    // updates continuously as matches are played. So: trust history for every
    // finished gameweek, but derive the live one dynamically as (live total -
    // already-settled cumulative), so bottom-3/standings always reflect "as
    // things stand right now" instead of waiting on history to catch up.
    // Transfer cost is fixed at the deadline (not points-dependent), so it's
    // read straight from the row — including the live GW's — when present.
    const { gwPts, gwHits } = computeGwPts(rows, currentGW, m.total);
    const benchTotal = rows.filter(h => h.event < currentGW).reduce((a, h) => a + (h.points_on_bench || 0), 0);
    const transfersTotal = rows.filter(h => h.event <= currentGW).reduce((a, h) => a + (h.event_transfers || 0), 0);

    // Picks are public only after a GW's deadline; before that this 404s.
    const picksData = await fetchSoft(`${API}/entry/${m.entry}/event/${squadGW}/picks/`, { picks: [], active_chip: null, automatic_subs: [] }, 'picks');
    const rawPicks = picksData.picks || [];
    const autoSubs = picksData.automatic_subs || [];
    const subbedOut = new Set(autoSubs.map(s => s.element_out));
    const subbedIn = new Set(autoSubs.map(s => s.element_in));

    // FPL's own scoring falls back to the vice-captain if the captain didn't
    // play a single minute; the picks endpoint's multiplier is fixed at the
    // deadline and never reflects that swap, so it has to be derived here
    // from live minutes — same source FPL's own engine uses.
    const capPick = rawPicks.find(p => p.is_captain);
    const vcPick = rawPicks.find(p => p.is_vice_captain);
    const capMinutes = capPick ? (liveByElement[capPick.element] || {}).minutes || 0 : 0;
    const effectiveCaptainId = capMinutes > 0 ? (capPick && capPick.element) : (vcPick && vcPick.element);
    const isTripleCaptain = picksData.active_chip === '3xc';

    const currentPicks = rawPicks.map(p => {
      const pl = playerMap[p.element] || {};
      const live = liveByElement[p.element] || {};
      // Effective starter: the original XI, minus anyone auto-subbed out,
      // plus anyone auto-subbed in — i.e. whoever's points actually counted.
      const started = subbedOut.has(p.element) ? false : (subbedIn.has(p.element) ? true : p.multiplier > 0);
      const isEffectiveCaptain = started && p.element === effectiveCaptainId;
      const effectiveMultiplier = !started ? 0 : (isEffectiveCaptain ? (isTripleCaptain ? 3 : 2) : 1);
      return {
        id: p.element, name: pl.web_name, position: pl.element_type,
        code: pl.code, multiplier: p.multiplier,
        is_captain: p.is_captain, is_vice_captain: p.is_vice_captain,
        cost: pl.now_cost || 0,
        ownership: pl.selected_by_percent || '0',
        priceChange: pl.costChangeEvent || 0,
        live_pts: live.points || 0,
        minutes: live.minutes || 0,
        started, is_effective_captain: isEffectiveCaptain, effective_multiplier: effectiveMultiplier,
        fixture: fixtureByTeam[pl.team] || null,
        stats: {
          goals: live.goals || 0, assists: live.assists || 0, bonus: live.bonus || 0,
          cleanSheet: live.cleanSheet || false, ownGoals: live.ownGoals || 0,
          penSaved: live.penSaved || 0, penMissed: live.penMissed || 0,
          yellow: live.yellow || 0, red: live.red || 0, saves: live.saves || 0,
        },
      };
    });
    const captain = currentPicks.find(p => p.is_captain);
    const squadValue = currentPicks.reduce((a, p) => a + (p.cost || 0), 0);

    // Log this GW's effective captain + their raw points (reusing the same
    // picks/live data already fetched above), then backfill any earlier
    // finished GW this manager's log is still missing (first run after this
    // shipped, or a manager who joined mid-season).
    if (!captainLog[m.entry]) captainLog[m.entry] = {};
    const effCurrent = currentPicks.find(p => p.is_effective_captain);
    if (currentGW && effCurrent && liveData.elements.length) {
      captainLog[m.entry][currentGW] = { name: effCurrent.name, points: effCurrent.live_pts };
    }
    await fillCaptainGaps(captainLog[m.entry], { entry: m.entry, currentGW, playerMap, liveCache, deadline: captainDeadline });

    gwData.push({
      team: m.entry_name, manager: m.player_name, entry: m.entry,
      gwPts, gwHits, benchTotal, transfersTotal, chips: history.chips || [], total: m.total,
      currentCaptain: captain ? captain.name : 'Unknown',
      activeChip: picksData.active_chip, currentPicks, squadValue, automaticSubs: autoSubs,
    });
  }

  // Cumulative + weekly ranks per GW (no-op until scores exist).
  const numGWs = gwData.length ? gwData[0].gwPts.length : 0;
  for (let g = 0; g < numGWs; g++) {
    gwData.map(m => ({ entry: m.entry, cumPts: m.gwPts.slice(0, g + 1).reduce((a, b) => a + b, 0) }))
      .sort((a, b) => b.cumPts - a.cumPts)
      .forEach((s, i) => { const m = gwData.find(d => d.entry === s.entry); (m.gwRanks || (m.gwRanks = []))[g] = i + 1; });
    gwData.map(m => ({ entry: m.entry, gwPt: m.gwPts[g], totalPts: m.gwPts.slice(0, g + 1).reduce((a, b) => a + b, 0) }))
      .sort((a, b) => b.gwPt - a.gwPt || b.totalPts - a.totalPts)
      .forEach((s, i) => { const m = gwData.find(d => d.entry === s.entry); (m.weeklyRanks || (m.weeklyRanks = []))[g] = i + 1; });
  }

  // Standings (points only; bottomApps comes from data.json via the site adapter)
  const standings = gwData
    .map(m => ({ manager: m.manager, team: m.team, pts: m.total, bottomApps: 0 }))
    .sort((a, b) => b.pts - a.pts);

  const runInData = gwData.map((m, i) => ({
    f: m.manager, s: m.manager.split(' ')[0], t: m.team, r: m.gwRanks, c: COLORS[i % COLORS.length],
  }));

  // Mini-league ownership: count how many managers own each player in their current squad
  const ownershipCount = {};
  gwData.forEach(g => {
    (g.currentPicks || []).forEach(p => {
      if (!ownershipCount[p.id]) ownershipCount[p.id] = { id: p.id, name: p.name, code: p.code, position: p.position, cost: p.cost, fpl_pct: p.ownership, count: 0 };
      ownershipCount[p.id].count++;
    });
  });
  const leagueOwnership = Object.values(ownershipCount)
    .sort((a, b) => b.count - a.count || parseFloat(b.fpl_pct) - parseFloat(a.fpl_pct));

  // "Captain of the Season" leaderboard — total points earned through each
  // manager's captaincy picks across the season, precomputed from captainLog
  // so the award doesn't need to re-derive it from the raw log every time.
  const captainSeason = gwData
    .map(m => {
      const log = captainLog[m.entry] || {};
      const gws = Object.keys(log).map(Number).sort((a, b) => a - b);
      return {
        manager: m.manager, team: m.team, entry: m.entry,
        totalCaptainPoints: gws.reduce((a, g) => a + (log[g].points || 0), 0),
        picks: gws.map(g => ({ gw: g, name: log[g].name, points: log[g].points })),
      };
    })
    .sort((a, b) => b.totalCaptainPoints - a.totalCaptainPoints);

  const out = { MAX_GW: currentGW, standings, gwData, runInData, leagueOwnership, topFplTransfers, nextGW, nextDeadline,
    priceRisers, priceFallers, dreamTeam, dreamTeamGW: currentGW || null, captainLog, captainSeason,
    generated_at: new Date().toISOString() };
  fs.writeFileSync(DATA_FILE, JSON.stringify(out, null, 2));
  console.log(`Done. fpl_data.json updated through GW${currentGW} (${managers.length} managers, ${gwData.length} with data).`);
}

if (require.main === module) {
  sync().catch(e => { console.error('SYNC FAILED:', e.message); process.exit(1); });
}

module.exports = { computeGwPts, resolveCaptain, fillCaptainGaps };
