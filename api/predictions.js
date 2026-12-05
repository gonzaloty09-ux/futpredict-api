export const maxDuration = 20;
import { dbq, slimMatches, mkHist, buildRatings, buildProbs, invLambda, normName, mapLeague, fd, fetchOdds, findOdds, isUpcoming, cors, noCache, cl, requireAuth, rateLimitKV, clientIp, noRatings, minNcOf } from './core.js';
import { espnMatches, sameFixture, espnRefresh, espnRestore, espnHistFeeds, espnInfo, espnAggs, buildAggMap, compactAgg } from './espn.js';
import { computeElo, eloLambda, buildH2H, h2hOf, leagueWeights, statPreds, bumpStats, bumpAllowed, perfFactor, SPK } from './pro.js';

const cache = { data: null, ts: 0, key: '' };
let FD_ERRS = [];
const HIST = {};
const ODDS = {};
const STATS = {};
let SEEDED = null;
let SEED_TS = 0;
let ODDS_LEFT = null;
let ODDS_LEFT_TS = 0;
let KV_READY = false;
let KV_LOADED = 0;
let KV_ERR = null;
const MARKET_W = 0.55;
const HIST_MAX = 200;
// Calibración de stats: actuals por partido pendientes de guardar (se vacían en statsSeed).
let PEND_ACT = [];
let SP_COLS_OK = false;
let NR_COL_OK = false;
async function ensureNrCol() {
  if (NR_COL_OK) return;
  try {
    await dbq('alter table preds add column if not exists norating boolean default false', [], 8000);
    NR_COL_OK = true;
  } catch (e) { /* best-effort */ }
}
let OC_COL_OK = false;
async function ensureOcCol() {
  if (OC_COL_OK) return;
  try {
    await dbq('alter table preds add column if not exists odds_close jsonb', [], 8000);
    OC_COL_OK = true;
  } catch (e) { /* best-effort */ }
}
async function ensureSpCols() {
  if (SP_COLS_OK) return;
  try {
    await dbq('alter table preds add column if not exists sp jsonb', [], 8000);
    await dbq('alter table preds add column if not exists sp_actual jsonb', [], 8000);
    SP_COLS_OK = true;
  } catch (e) { /* best-effort */ }
}
async function flushActuals() {
  if (!PEND_ACT.length) return;
  const batch = PEND_ACT; PEND_ACT = [];
  try {
    await ensureSpCols();
    const vals = [], params = [];
    batch.forEach(function (r, i) {
      vals.push('($' + (i * 2 + 1) + ',$' + (i * 2 + 2) + '::jsonb)');
      params.push(r.id, JSON.stringify(r.act));
    });
    await dbq('insert into preds (id, sp_actual) values ' + vals.join(',') +
      ' on conflict (id) do update set sp_actual = coalesce(preds.sp_actual, excluded.sp_actual)', params, 10000);
  } catch (e) { /* best-effort: se reintenta con el próximo boxscore */ }
}
// Matcheo difuso de nombres para ratings: los nombres de ESPN no siempre coinciden
// con los de football-data ("SC Internacional" vs "Internacional") y sin esto los
// equipos caen al pool por defecto con n=0.
function rIx(R) {
  const m = {};
  Object.keys(R).forEach(function (k) { const nn = normName(k); if (!m[nn]) m[nn] = k; });
  return m;
}
function rGet(R, ix, nm) {
  if (!R || !nm) return null;
  if (R[nm]) return R[nm];
  const k = ix && ix[normName(nm)];
  return k ? R[k] : null;
}
// M1: rate limit persistente en kv (el de memoria por instancia no limita en serverless).
// 60 req/min por IP, igual que antes pero efectivo entre instancias.

async function kvSave(k, v) {
  try { await dbq('insert into kv (k, v, ts) values ($1, $2::jsonb, now()) on conflict (k) do update set v = excluded.v, ts = now()', [k, JSON.stringify(v)], 8000); } catch (e) { KV_ERR = String((e && e.message) || e); }
}
async function kvLoad(now) {
  if (now - KV_LOADED < 15000) return;
  KV_LOADED = now;
  try {
    if (!KV_READY) { await dbq('create table if not exists kv (k text primary key, v jsonb, ts timestamptz default now())'); KV_READY = true; }
    const rows = await dbq('select k, v, (extract(epoch from ts) * 1000)::float8 as ms from kv');
    KV_ERR = null;
    rows.forEach(function (r) {
      let v = r.v; if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return; } }
      const ms = Number(r.ms);
      if (r.k.indexOf('h:') === 0 && v && v.matches) {
        const cid = r.k.slice(2);
        if (!HIST[cid] || !HIST[cid].ok || HIST[cid].ts < ms) HIST[cid] = mkHist(v.matches, ms, now);
      } else if (r.k.indexOf('o:') === 0 && v && v.list) {
        const sp = r.k.slice(2);
        if (!ODDS[sp] || ODDS[sp].ts < ms) ODDS[sp] = { list: v.list, ts: ms };
      } else if (r.k.indexOf('e:espn:') === 0 && v && v.fin) {
        espnRestore(r.k.slice(7), v, ms);
      } else if (r.k === 'es:stats' && v && typeof v === 'object') {
        Object.keys(v).forEach(function (t) { if (!STATS[t] || (v[t] && (v[t].n || 0) >= (STATS[t].n || 0))) STATS[t] = v[t]; });
      } else if (r.k === 'es:seeded' && v && typeof v === 'object') {
        // Union de claves: las instancias colaboran, nunca se pisan el progreso.
        SEEDED = Object.assign(SEEDED || {}, v);
      } else if (r.k === 'm:left' && v && v.left != null && ms > ODDS_LEFT_TS) {
        ODDS_LEFT = Number(v.left); ODDS_LEFT_TS = ms;
      }
    });
  } catch (e) { KV_ERR = String((e && e.message) || e); KV_LOADED = 0; }
}
// A3: seeding INCREMENTAL — 1 unidad de trabajo por request en vez de la tormenta de
// 60+ fetches dentro de un function de 20s (el frontend aborta a los 12s y ese trabajo
// se desperdiciaba, además del riesgo de 504). Entre instancias y ciclos de 20s el
// llenado avanza solo sin saturar.
// M3: compactar SEEDED por recencia (las claves guardan timestamp) en vez de vaciarlo:
// vaciarlo y persistirlo borraba el progreso de TODAS las instancias. Los valores
// viejos `1` se tratan como timestamp 0 (los más viejos, se compactan primero).
function seedMark(id) { SEEDED[id] = Date.now(); }
function seedSeen(id) { return !!SEEDED[id]; }
function seedCompact() {
  const keys = Object.keys(SEEDED);
  if (keys.length <= 4000) return false;
  keys.sort(function (a, b) { return (SEEDED[a] || 0) - (SEEDED[b] || 0); });
  const drop = keys.slice(0, keys.length - 4000);
  for (let i = 0; i < drop.length; i++) delete SEEDED[drop[i]];
  return true;
}
async function statsSeed(now) {
  if (now - SEED_TS < 20000) return;
  SEED_TS = now;
  if (!SEEDED) SEEDED = {};
  if (seedCompact()) await kvSave('es:seeded', SEEDED);
  const colecta = function (ev) {
    const c = new AbortController(); const t = setTimeout(function () { c.abort(); }, 6000);
    return fetch('https://site.api.espn.com/apis/site/v2/sports/soccer/' + ev.path, { signal: c.signal })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        clearTimeout(t);
        if (!s || !s.boxscore || !s.boxscore.teams) return false;
        const st = function (team, name) { const x = (team.statistics || []).find(function (z) { return z.name === name; }); return x ? parseFloat(x.displayValue) : null; };
        let ch = false;
        const arr = [];
        // Goles reales del partido (header) para medir sobre/sub-rendimiento vs xG estimado.
        const goals = {};
        try {
          ((s.header || {}).competitions || []).forEach(function (cc) {
            (cc.competitors || []).forEach(function (cp) { if (cp.id != null && cp.score != null) goals[String(cp.id)] = parseFloat(cp.score); });
          });
        } catch (e) {}
        s.boxscore.teams.forEach(function (tm) {
          if (!tm.team || !tm.team.displayName) return;
          const o = {
            sh: st(tm, 'totalShots'), sot: st(tm, 'shotsOnTarget'), pos: st(tm, 'possessionPct'),
            cor: st(tm, 'wonCorners'), fou: st(tm, 'foulsCommitted'), yc: st(tm, 'yellowCards'),
            sav: st(tm, 'saves'), off: st(tm, 'offsides'), rc: st(tm, 'redCards'),
            blo: st(tm, 'blockedShots'), pas: st(tm, 'totalPasses'), cru: st(tm, 'totalCrosses'),
            lon: st(tm, 'totalLongBalls'), tac: st(tm, 'totalTackles'), int: st(tm, 'interceptions'),
            cle: st(tm, 'totalClearance'), pko: st(tm, 'penaltyKickGoals'), pks: st(tm, 'penaltyKickShots'),
            apas: st(tm, 'accuratePasses'), acru: st(tm, 'accurateCrosses'), alon: st(tm, 'accurateLongBalls'),
            etac: st(tm, 'effectiveTackles')
          };
          const my = goals[String(tm.team.id)];
          if (my != null && isFinite(my)) o.gf = my;
          // xG estimado propio (sin API externa): SoT ~0.25, tiro fuera ~0.04, penal ~0.79.
          if (o.sot != null) {
            const xg = 0.25 * o.sot + 0.04 * Math.max(0, (o.sh || 0) - o.sot) + 0.79 * (o.pko || 0);
            o.xg = Math.round(xg * 100) / 100;
          }
          arr.push({ name: tm.team.displayName, o: o, home: tm.homeAway === 'home' });
        });
        if (arr.length === 2 && arr[0].o.gf != null && arr[1].o.gf != null) { arr[0].o.ga = arr[1].o.gf; arr[1].o.ga = arr[0].o.gf; }
        arr.forEach(function (x) {
          if (Object.keys(x.o).some(function (k) { return x.o[k] != null; })) { if (bumpStats(STATS, x.name, x.o, x.home)) ch = true; }
        });
        if (arr.length === 2) {
          if (bumpAllowed(STATS, arr[0].name, arr[1].o)) ch = true;
          if (bumpAllowed(STATS, arr[1].name, arr[0].o)) ch = true;
        }
        // Actuals por partido (para calibrar los picks de stats): totales y por equipo.
        // Solo partidos terminados (goles de ambos presentes). Se vacían en statsSeed.
        const mEv = (ev.path.match(/event=([0-9]+)/) || [])[1];
        if (mEv && arr.length === 2 && arr[0].o.gf != null && arr[1].o.gf != null) {
          const H = arr[0].home ? arr[0] : arr[1], A = arr[0].home ? arr[1] : arr[0];
          const act = { t: {}, h: {}, a: {} };
          SPK.forEach(function (pr) {
            const k = pr[0], hv = H.o[k], av = A.o[k];
            if (hv != null && av != null && isFinite(hv) && isFinite(av)) {
              act.h[k] = hv; act.a[k] = av; act.t[k] = Math.round((hv + av) * 10) / 10;
            }
          });
          if (Object.keys(act.t).length) PEND_ACT.push({ id: 'espn:' + mEv, act: act });
        }
        return ch;
      })
      .catch(function () { clearTimeout(t); return false; });
  };

  // Unidad de trabajo 1: UN partido próximo con algún equipo sin datos → sus últimos 5.
  // (El summary expone los IDs; cada boxscore aporta stats de 2 equipos.)
  // Solo se marca como hecho si la colecta tuvo éxito: los fallidos se reintentan.
  const necesita = function (nm) { const s = STATS[nm]; return !s || (s.sh || []).length < 3; };
  const up = espnMatches()
    .filter(function (m) { return (m.status === 'SCHEDULED' || m.status === 'IN_PLAY') && (necesita(m.homeTeam.name) || necesita(m.awayTeam.name)) && !seedSeen('L5:' + m.id); })
    .sort(function (a, b) { return (a.utcDate || '').localeCompare(b.utcDate || ''); })[0];
  if (up) {
    const code = String(up.competition.id).slice(5);
    const sum = await fetch('https://site.api.espn.com/apis/site/v2/sports/soccer/' + code + '/summary?event=' + String(up.id).slice(5)).then(function (x) { return x.ok ? x.json() : null; }).catch(function () { return null; });
    if (sum && sum.lastFiveGames) {
      const ids = [];
      sum.lastFiveGames.forEach(function (e) {
        (e.events || []).forEach(function (ev) { if (ev.id && ids.indexOf(String(ev.id)) === -1) ids.push(String(ev.id)); });
      });
      const todo = ids.filter(function (gid) { return !seedSeen('g:' + gid); }).slice(0, 10);
      if (todo.length) {
        const res = await Promise.all(todo.map(function (gid) {
          return colecta({ path: code + '/summary?event=' + gid }).then(function (ok) { if (ok) seedMark('g:' + gid); return ok; });
        }));
        if (res.some(function (x) { return x; })) seedMark('L5:' + up.id);
      } else {
        seedMark('L5:' + up.id); // ya estaba todo colectado
      }
      await kvSave('es:stats', STATS); await kvSave('es:seeded', SEEDED); await flushActuals();
    }
    // Si el summary falló, no se marca: se reintenta en el próximo ciclo.
    return; // 1 unidad de trabajo por request
  }

  // Unidad de trabajo 2: UN partido finalizado (llenado general, priorizando equipos con próximos).
  const upTeams = {};
  espnMatches().forEach(function (m) {
    if (m.status !== 'SCHEDULED' && m.status !== 'IN_PLAY') return;
    upTeams[m.homeTeam.name] = 1; upTeams[m.awayTeam.name] = 1;
  });
  const cands = espnMatches()
    .filter(function (m) { return m.status === 'FINISHED' && m.score && m.score.fullTime && m.score.fullTime.home != null && !seedSeen(m.id); })
    .sort(function (a, b) {
      const ua = (upTeams[a.homeTeam.name] || upTeams[a.awayTeam.name]) ? 1 : 0;
      const ub = (upTeams[b.homeTeam.name] || upTeams[b.awayTeam.name]) ? 1 : 0;
      if (ua !== ub) return ub - ua;
      return (b.utcDate || '').localeCompare(a.utcDate || '');
    });
  const m0 = cands[0];
  if (!m0) return;
  const code = String(m0.competition.id).slice(5), ev = String(m0.id).slice(5);
  const ok = await colecta({ path: code + '/summary?event=' + ev });
  if (ok) { seedMark(m0.id); await kvSave('es:stats', STATS); await kvSave('es:seeded', SEEDED); await flushActuals(); }
  // Si falla, no se marca: se reintenta en el próximo ciclo.
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!requireAuth(req, res)) return;
  noCache(res); // C1: private, no-store, DESPUÉS del chequeo de auth (nunca antes)
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'method' });
  // M1: rate limit persistente en kv (60/min por IP, efectivo entre instancias).
  const rl = await rateLimitKV('rl:pred:' + clientIp(req), 60, 60000);
  if (!rl.allowed) return res.status(429).json({ ok: false, error: 'rate limit: esperá un momento y recargá' });
  const token = process.env.FOOTBALL_DATA_TOKEN;
  const oddsKey = process.env.ODDS_API_KEY || null;
  if (!token) return res.status(500).json({ ok: false, error: 'Falta FOOTBALL_DATA_TOKEN' });
  try {
    const now = Date.now();
    const qDate = req.query.date || null;
    // M9: fecha inválida → 400, no 500 (Invalid Date rompía toISOString).
    if (qDate && !/^\d{4}-\d{2}-\d{2}$/.test(qDate)) return res.status(400).json({ ok: false, error: 'date inválida (YYYY-MM-DD)' });
    const base = qDate ? new Date(qDate + 'T12:00:00Z') : new Date();
    const from = new Date(base.getTime() - 3 * 86400000).toISOString().split('T')[0];
    const to = new Date(base.getTime() + 6 * 86400000).toISOString().split('T')[0];
    const key = from + '_' + to;
    const fromMs = new Date(from + 'T00:00:00Z').getTime();

    if (!cache.data || cache.key !== key || now - cache.ts > 30 * 60 * 1000) {
      FD_ERRS = [];
      const grab = function (label) { return function (e) { FD_ERRS.push(label + ': ' + String((e && e.message) || e)); return []; }; };
      const all = await Promise.all([
        fd('/matches?dateFrom=' + from + '&dateTo=' + to, token).then(function (r) { return r.matches || []; }).catch(grab('matches')),
        fd('/competitions/CL/matches?dateFrom=' + from + '&dateTo=' + to, token).then(function (r) { return r.matches || []; }).catch(grab('CL')),
        fd('/competitions/EL/matches?dateFrom=' + from + '&dateTo=' + to, token).then(function (r) { return r.matches || []; }).catch(grab('EL')),
        fd('/competitions/WC/matches?dateFrom=' + from + '&dateTo=' + to, token).then(function (r) { return r.matches || []; }).catch(grab('WC')),
        fd('/competitions/EC/matches?dateFrom=' + from + '&dateTo=' + to, token).then(function (r) { return r.matches || []; }).catch(grab('EC'))
      ]);
      const map = {};
      all.forEach(function (arr) { arr.forEach(function (m) { map[m.id] = m; }); });
      const arr2 = Object.values(map);
      if (arr2.length) { cache.data = arr2; cache.ts = now; cache.key = key; }
    }
    if (!cache.data) cache.data = [];

    await kvLoad(now);
    await espnRefresh(now, kvSave);
    await statsSeed(now);
    const LGW = await leagueWeights(dbq, now);

    espnHistFeeds().forEach(function (f) {
      if (HIST[f.cid] && HIST[f.cid].ok && now - HIST[f.cid].ts < 15 * 60 * 1000) return;
      HIST[f.cid] = mkHist(slimMatches(f.fin), now, now);
    });

    const esM = espnMatches().filter(function (em) {
      return !cache.data.some(function (f) { return sameFixture(f, em); });
    });
    const DATA = cache.data.concat(esM);

    if (!DATA.length) {
      return res.status(200).json({ ok: true, count: 0, window: { from, to }, oddsEnabled: !!oddsKey, predictions: [], generated: new Date().toISOString(), errors: FD_ERRS, note: 'cargando, volvé a abrir en unos segundos' });
    }

    const finished = DATA.filter(function (m) { return !isUpcoming(m.status); });
    // Pool global: ventana reciente + todo el historial de ligas (deduplicado).
    // Antes solo usaba la ventana de ~3 días y el pool tenía muestra inservible.
    const seenM = {};
    const poolMs = [];
    const dupKey = function (m) { return (m.utcDate || '') + '|' + m.homeTeam.name + '|' + m.awayTeam.name; };
    finished.forEach(function (m) { const k = dupKey(m); if (!seenM[k]) { seenM[k] = 1; poolMs.push(m); } });
    for (const cidP in HIST) {
      const HP = HIST[cidP];
      if (!HP || !HP.ok || !HP._matches) continue;
      HP._matches.forEach(function (m) { const k = dupKey(m); if (!seenM[k]) { seenM[k] = 1; poolMs.push(m); } });
    }
    const FB = buildRatings(poolMs, now);
    const IXFB = rIx(FB.R);
    const IXH_ = {};
    const EL = computeElo(poolMs);
    const IEL = rIx(EL);
    const H2HMAP = buildH2H(poolMs);
    const isE = function (m) { return String(m.competition.id).indexOf('espn:') === 0; };

    const teamFin = {};
    finished.forEach(function (m) {
      const t = new Date(m.utcDate).getTime();
      (teamFin[m.homeTeam.name] = teamFin[m.homeTeam.name] || []).push(t);
      (teamFin[m.awayTeam.name] = teamFin[m.awayTeam.name] || []).push(t);
    });
    for (const cid in HIST) {
      const H = HIST[cid];
      if (!H || !H.ok || !H._matches) continue;
      H._matches.forEach(function (m) {
        const t = new Date(m.utcDate).getTime();
        (teamFin[m.homeTeam.name] = teamFin[m.homeTeam.name] || []).push(t);
        (teamFin[m.awayTeam.name] = teamFin[m.awayTeam.name] || []).push(t);
      });
    }
    for (const k in teamFin) teamFin[k].sort(function (a, b) { return a - b; });
    function restDays(team, tMs) {
      const arr = teamFin[team]; if (!arr) return null;
      let last = null;
      for (const x of arr) { if (x < tMs - 3600000) last = x; else break; }
      if (last == null) return null;
      return Math.round((tMs - last) / 86400000);
    }
    function restFactor(r) { if (r == null) return 1; if (r <= 3) return 0.94; if (r >= 8) return 1.03; return 1; }

    const comps = {};
    const upCount = {};
    DATA.forEach(function (m) {
      comps[m.competition.id] = true;
      if (isUpcoming(m.status)) upCount[m.competition.id] = (upCount[m.competition.id] || 0) + 1;
    });
    const missing = Object.keys(comps).filter(function (cid) {
      if (String(cid).indexOf('espn:') === 0) return false;
      const e = HIST[cid];
      const ttl = (e && e.ok) ? 3 * 60 * 60 * 1000 : 60 * 1000;
      return !e || now - e.ts > ttl;
    });
    missing.sort(function (a, b) {
      const ea = HIST[a] ? 1 : 0, eb = HIST[b] ? 1 : 0;
      if (ea !== eb) return ea - eb;
      return (upCount[b] || 0) - (upCount[a] || 0);
    });
    await Promise.all(missing.slice(0, 4).map(function (cid) {
      return fd('/competitions/' + cid + '/matches?status=FINISHED', token, 6000)
        .then(function (h) {
          const ms = slimMatches((h.matches || []).slice().sort(function (a, b) { return (b.utcDate || '').localeCompare(a.utcDate || ''); }).slice(0, HIST_MAX));
          HIST[cid] = mkHist(ms, now, now);
          return kvSave('h:' + cid, { matches: ms });
        })
        .catch(function (e) { HIST[cid] = { R: {}, lH: 1.35, lA: 1.15, form: {}, ts: now, ok: false, err: String((e && e.message) || e) }; });
    }));

    const AGGS = espnAggs();
    // Rho calibrado por liga: si la liga empata más de lo esperado (25% típico), rho más negativo
    // aumenta la masa de marcadores bajos (0-0, 1-1); si empata menos, se relaja. Acotado [-0.12, 0.02].
    const RHO_L = {};
    for (const cid in HIST) {
      const H = HIST[cid];
      if (!H || !H.ok || !H._matches || !H._matches.length) continue;
      const fin = H._matches.filter(function (m) { return m.score && m.score.fullTime && m.score.fullTime.home != null && m.score.fullTime.away != null; });
      if (fin.length < 20) { RHO_L[cid] = -0.06; continue; }
      const dr = fin.filter(function (m) { return m.score.fullTime.home === m.score.fullTime.away; }).length / fin.length;
      RHO_L[cid] = Math.max(-0.12, Math.min(0.02, -0.06 + (dr - 0.25) * 0.25));
    }
    const rhoOf = function (cid) { return RHO_L[cid] != null ? RHO_L[cid] : -0.06; };
    const fdFin = {};
    DATA.forEach(function (m) {
      if (String(m.competition.id).indexOf('espn:') === 0) return;
      if (isUpcoming(m.status) || !m.score || !m.score.fullTime || m.score.fullTime.home == null || m.score.fullTime.away == null) return;
      (fdFin[m.competition.id] = fdFin[m.competition.id] || []).push(m);
    });
    Object.keys(fdFin).forEach(function (cid) {
      if (AGGS[cid]) return;
      const c = compactAgg(buildAggMap(fdFin[cid]));
      if (Object.keys(c).length) AGGS[cid] = c;
    });

    const out = [];
    DATA.forEach(function (m) {
      const tMs = new Date(m.utcDate).getTime();
      if (tMs < fromMs) return;
      const hn = m.homeTeam.name, an = m.awayTeam.name;
      const H = HIST[m.competition.id];
      // Ratings cruzados: si el historial propio de la competencia tiene poca muestra por equipo
      // (tipico en copas), se usa el pool global (incluye liga local) que es mas estable.
      let src = null, srcIx = null;
      const cidM = m.competition.id;
      const iH = (H && H.ok) ? (IXH_[cidM] || (IXH_[cidM] = rIx(H.R))) : null;
      const hHs = iH ? rGet(H.R, iH, hn) : null;
      const aHs = iH ? rGet(H.R, iH, an) : null;
      if (hHs && aHs && (hHs.n + aHs.n) >= 8) { src = H; srcIx = iH; }
      else {
        const hGs = rGet(FB.R, IXFB, hn), aGs = rGet(FB.R, IXFB, an);
        if (hGs && aGs) { src = { R: FB.R, lH: FB.lH, lA: FB.lA, form: {} }; srcIx = IXFB; }
        else if (hHs && aHs) { src = H; srcIx = iH; }
      }
      const DEF = { attH: 1, defH: 1, attA: 1, defA: 1, n: 0, nc: 0 };
      const home = src ? (rGet(src.R, srcIx, hn) || DEF) : DEF;
      const away = src ? (rGet(src.R, srcIx, an) || DEF) : DEF;
      // Paso 2 (2026-11-15): sin ratings el modelo no opina. Si algún equipo
      // tiene <3 partidos en el pool, sus att/def son ~100% prior (1.0) y las
      // probabilidades salen planas (33/33/33): el pick caía de visita por
      // redondeo y el favorito ganaba 82-88% mientras el modelo decía 34%.
      const minNc = minNcOf(home, away);
      const noRatingsMatch = noRatings(home, away);
      const lH = src ? src.lH : 1.35, lA = src ? src.lA : 1.15;
      const rH = restDays(hn, tMs), rA = restDays(an, tMs);
      const hL0 = cl(lH * home.attH * away.defA * restFactor(rH), 0.25, 3.6);
      const aL0 = cl(lA * away.attA * home.defH * restFactor(rA), 0.2, 3.2);
      // Confianza de muestra: max entre peso decaido y conteo real de partidos (tope 25 por
      // equipo). El peso decaido subestima equipos con historia larga y aplastaba todas las
      // probabilidades hacia 33/33/33.
      const sampleN = Math.max((home.n + away.n) / 2, (Math.min(home.nc || 0, 25) + Math.min(away.nc || 0, 25)) / 2);
      const adj = eloLambda(hL0, aL0, rGet(EL, IEL, hn) || 1500, rGet(EL, IEL, an) || 1500, sampleN);
      let hL = adj[0], aL = adj[1];
      // Copas (2026-11-15): se ELIMINA el damping x0.95. Decía que el juego de copa es más
      // cauteloso y bajaba las lambdas, pero los datos (n=358, dice 37% acierta 67%) muestran
      // que el modelo SUBESTIMA a los favoritos de copa: el damping empujaba en la dirección
      // contraria. Se conserva isCup para el prior de shrinkage en buildProbs.
      const isCup = ['uefa.champions', 'uefa.europa', 'uefa.conference', 'conmebol.libertadores', 'conmebol.sudamericana', 'copa.del.rey', 'fa.cup', 'efl.cup', 'dfb.pokal', 'coppa.italia', 'coupe.de.france', 'uefa.nations'].indexOf(String(m.competition.id).replace('espn:', '')) !== -1;
      // Regresion por finalizacion (xG estimado propio): anotar muy por encima de las chances
      // generadas es insostenible; ajuste suave ±12% por equipo.
      hL = cl(hL * perfFactor(STATS, hn), 0.25, 3.6);
      aL = cl(aL * perfFactor(STATS, an), 0.2, 3.2);
      const bp = buildProbs(hL, aL, sampleN, rhoOf(m.competition.id), isCup ? 1 : 2);
      const formOf = function (team) { return (H && H.form && H.form[team]) ? H.form[team] : []; };
      const cid = m.competition.id;
      const AG = AGGS[cid] || {};
      out.push({
        id: m.id, cid: cid, home: hn, away: an,
        league: m.competition.name, time: m.utcDate, status: m.status,
        score: m.score && m.score.fullTime ? { home: m.score.fullTime.home, away: m.score.fullTime.away } : null,
        probs: noRatingsMatch ? null : bp.probs, modelProbs: noRatingsMatch ? null : bp.probs, main: '', hL: +hL.toFixed(2), aL: +aL.toFixed(2), sampleN: Math.round(sampleN),
        top: noRatingsMatch ? null : bp.top.map(function (x) { return { s: x.h + '-' + x.a, p: Math.round(x.p * 100) }; }),
        noRatings: noRatingsMatch, minNc: minNc, probSrc: noRatingsMatch ? 'nd' : 'modelo',
        restHome: rH, restAway: rA,
        formHome: (formOf(hn).length ? formOf(hn) : (m.formHome || [])), formAway: (formOf(an).length ? formOf(an) : (m.formAway || [])),
        aggH: AG[hn] || null, aggA: AG[an] || null,
        lcode: String(cid).indexOf('espn:') === 0 ? cid.slice(5) : null,
        rho: +rhoOf(cid).toFixed(3),
        cup: isCup,
        sp: statPreds(STATS, hn, an, isE(m)),
        h2h: h2hOf(H2HMAP, hn, an),
        odds: null, value: [], stats: null
      });
    });

    if (oddsKey) {
      const upSports = {};
      const soon = {};
      const soonN = {};
      out.forEach(function (p) {
        const s = mapLeague(p.league);
        if (s && isUpcoming(p.status)) {
          upSports[s] = true;
          if (new Date(p.time).getTime() - now < 36 * 3600000) { soon[s] = true; soonN[s] = (soonN[s] || 0) + 1; }
        }
      });
      const need = Object.keys(upSports).filter(function (s) {
        const e = ODDS[s]; if (!e) return true;
        const ttl = e.fail ? 3 * 60 * 1000 : (e.ttlO || (soon[s] ? 8 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000));
        return now - e.ts > ttl;
      });
      // 2026-11-29: prioridad por antigüedad del caché (round-robin) en vez de
      // solo por partidos a <36h. Antes, Europa/Conference (1 partido por semana)
      // quedaban siempre detrás de las ligas diarias y su caché caducaba sin
      // refrescarse: 0/18 con mercado en el lote nuevo. Con este orden, el
      // deporte con el caché más viejo se refresca primero y todos rotan en
      // ~1 día (el auto-log corre cada 2h). No gasta más cuota: sigue siendo
      // slice(0, 2) por llamada. Deportes nunca descargados (sin caché) van
      // primero (edad infinita).
      need.sort(function (a, b) {
        const ta = ODDS[a] ? now - ODDS[a].ts : Infinity;
        const tb = ODDS[b] ? now - ODDS[b].ts : Infinity;
        if (tb !== ta) return tb - ta;
        return (soonN[b] || 0) - (soonN[a] || 0);
      });
      // B10: condición de carrera aceptada y documentada — dos instancias pueden leer el mismo
      // ODDS_LEFT y gastar por encima del umbral de 60. El margen es de unas pocas requests y el
      // umbral es un colchón de seguridad (el plan gratuito da 500/mes), no un límite duro.
      // Un update atómico real exigiría un contador dedicado; no vale la complejidad para un solo usuario.
      const budgetOk = ODDS_LEFT === null || ODDS_LEFT >= 60 || (now - ODDS_LEFT_TS > 24 * 60 * 60 * 1000);
      if (budgetOk) {
        await Promise.all(need.slice(0, 2).map(function (s) {
          return fetchOdds(s, oddsKey)
            .then(function (res2) {
              if (res2.left != null) { ODDS_LEFT = res2.left; ODDS_LEFT_TS = Date.now(); }
              ODDS[s] = res2.list.length ? { list: res2.list, ts: now } : { list: [], ts: now, ttlO: 30 * 60 * 1000 };
              if (res2.list.length) return Promise.all([kvSave('o:' + s, { list: res2.list }), kvSave('m:left', { left: ODDS_LEFT })]);
            })
            .catch(function () { const e = ODDS[s]; ODDS[s] = { list: (e && e.list) || [], ts: now, fail: true }; });
        }));
      }
      out.forEach(function (p) {
        const s = mapLeague(p.league); if (!s || !ODDS[s]) return;
        const o = findOdds(ODDS[s].list, normName(p.home), normName(p.away));
        if (!o) return;
        // Paso 2: sin ratings el ajuste por totales y el modelo puro no significan
        // nada (las lambdas parten de un rival promedio inventado); solo el
        // mercado opina.
        if (!p.noRatings && o.ov && o.un) {
          const pOver = (1 / o.ov) / ((1 / o.ov) + (1 / o.un));
          const lt = invLambda(pOver);
          const f = lt / (p.hL + p.aL);
          if (f > 0.6 && f < 1.6) { p.hL = +(p.hL * f).toFixed(2); p.aL = +(p.aL * f).toFixed(2); }
        }
        const ih = 1 / o.h, id = 1 / o.d, ia = 1 / o.a; const t = ih + id + ia;
        const mh = ih / t * 100, md = id / t * 100, ma = ia / t * 100;
        p.odds = { h: +o.h.toFixed(2), d: +o.d.toFixed(2), a: +o.a.toFixed(2) };
        p.marketProbs = { home: Math.round(mh), draw: Math.round(md), away: Math.round(ma) };
        if (p.noRatings) {
          // El mercado es la única opinión: se muestra tal cual, sin mezclar
          // con el modelo plano (33/33/33). Sin value: no hay modelo que
          // comparar contra el mercado.
          p.probs = { home: p.marketProbs.home, draw: p.marketProbs.draw, away: p.marketProbs.away };
          p.probSrc = 'mercado';
          p.value = [];
          return;
        }
        const bp2 = buildProbs(p.hL, p.aL, p.sampleN, p.rho, p.cup ? 1 : 2);
        p.modelProbs = bp2.probs;
        p.top = bp2.top.map(function (x) { return { s: x.h + '-' + x.a, p: Math.round(x.p * 100) }; });
        const W = (LGW && LGW[p.league] != null) ? LGW[p.league] : MARKET_W;
        p.probs = {
          home: Math.round(bp2.probs.home * (1 - W) + mh * W),
          draw: Math.round(bp2.probs.draw * (1 - W) + md * W),
          away: Math.round(bp2.probs.away * (1 - W) + ma * W)
        };
        if (p.probs.home + p.probs.draw + p.probs.away !== 100) p.probs.away = 100 - p.probs.home - p.probs.draw;
        p.probSrc = 'mezcla';
        const v = [];
        if (p.sampleN >= 4) {
          const sides = [['1', bp2.probs.home, mh, o.h], ['X', bp2.probs.draw, md, o.d], ['2', bp2.probs.away, ma, o.a]];
          sides.forEach(function (x) {
            const e = x[1] - x[2];
            if (e >= 4) {
              const pr = x[1] / 100, d = x[3];
              const k = d > 1 ? Math.max(0, (pr * d - 1) / (d - 1)) : 0;
              v.push({ side: x[0], edge: Math.round(e), kelly: +Math.min(3, k * 25).toFixed(1) });
            }
          });
        }
        p.value = v;
      });
    }

    out.forEach(function (p) {
      // Paso 2: sin probs no hay pick (sin ratings y sin mercado → n/d).
      if (!p.probs) { p.main = null; return; }
      p.main = p.probs.home >= p.probs.draw && p.probs.home >= p.probs.away ? 'home'
        : p.probs.away >= p.probs.home && p.probs.away >= p.probs.draw ? 'away' : 'draw';
    });
    out.sort(function (a, b) { return (a.time || '').localeCompare(b.time || ''); });
    const compName = {};
    DATA.forEach(function (m) { compName[m.competition.id] = m.competition.name; });
    const histInfo = {};
    for (const cid in comps) {
      const e = HIST[cid];
      histInfo[compName[cid] || cid] = e ? (e.ok ? { ok: true, partidos: e.count } : { ok: false, err: e.err || 'sin datos' }) : { ok: false, err: 'aun no consultado' };
    }
    // Registro automático (?auto=1, llamado por GitHub Actions cada 2h): replica
    // lo que hace el dashboard al abrirse, sin que David tenga que abrir la app:
    //  - partidos próximos (pre-partido): guarda el pronóstico 1X2 + los picks de
    //    stats (solo la primera vez; sp con coalesce, igual que el modal).
    //  - partidos terminados ya registrados como 'pend': actualiza resultado y estado.
    //  - partidos terminados que nunca se registraron: NO se guardan (un pick
    //    post-partido no sirve para calibrar).
    // Best-effort: si el guardado falla, se devuelve el resumen con el error y el
    // próximo run reintenta (los upserts son idempotentes).
    if (req.query.auto === '1') {
      const summary = { saved1x2: 0, savedSp: 0, resultsUpdated: 0, skipped: 0, oddsRefreshed: 0, clvFixed: 0, error: null };
      try {
        await ensureSpCols();
        await ensureNrCol();
        await ensureOcCol();
        await dbq('create table if not exists preds (id text primary key, home text, away text, league text, pred text, score_pred text, pr jsonb, pm jsonb, pk jsonb, odds_open jsonb, odds_last jsonb, estado text default \'pend\', rs text, clv double precision, norating boolean default false, created_at timestamptz default now(), updated_at timestamptz default now())', [], 8000);
        const ids = out.map(function (p) { return String(p.id); });
        const existing = {};
        if (ids.length) {
          const rows = await dbq('select id, estado, sp, pred, odds_open, odds_close from preds where id = any($1)', [ids], 8000);
          rows.forEach(function (r) { existing[r.id] = r; });
        }
        const triArr = function (o) { return o ? [o.home, o.draw, o.away] : null; };
        const js = function (x) { return x == null ? null : JSON.stringify(x); };
        const nowMs = Date.now();
        const toSave = [], spOnly = [], resUp = [], oddsUp = [];
        out.forEach(function (p) {
          const tMs = p.time ? new Date(p.time).getTime() : 0;
          const ex = existing[String(p.id)];
          const finished = !isUpcoming(p.status) && p.score && p.score.home != null && p.score.away != null;
          if (tMs > nowMs && isUpcoming(p.status)) {
            const picks = (p.sp && Array.isArray(p.sp)) ? p.sp.filter(function (r) { return r && r.k && r.k !== 'pos' && r.line != null && r.p != null; })
              .map(function (r) { return { k: r.k, line: r.line, dir: String(r.pick || '').indexOf('Más') === 0 ? 'o' : 'u', p: r.p }; }) : [];
            if (!ex) toSave.push({ p: p, picks: picks });
            else {
              if (!ex.sp && picks.length) spOnly.push({ id: String(p.id), picks: picks });
              // CLV: refrescar odds_last en partidos próximos ya guardados; si
              // falta <3h para el inicio y odds_close sigue nulo, fijar el
              // cierre con las cuotas actuales (el feed ya no lista el partido
              // tras el final, así que el cierre debe capturarse antes).
              if (p.odds) oddsUp.push({ id: String(p.id), odds: p.odds, closeIt: (tMs - nowMs) < 3 * 3600000 && !ex.odds_close, open: ex.odds_open, pred: ex.pred });
            }
          } else if (finished && ex && ex.estado === 'pend' && ex.pred != null) {
            // El resultado se juzga contra el pick GUARDADO (ex.pred), no contra
            // el pick del run actual (p.main): el run actual recalcula las
            // probabilidades con el pool ya actualizado con el resultado
            // (fuga de información) y el pick se movía hacia el ganador real:
            // 134 falsos win vs 21 falsos loss en el lote 2026-11-15 (n=1288);
            // el dashboard sobreestimaba el acierto ~9pp (58% en vez de 50%).
            const real = p.score.home > p.score.away ? 'home' : (p.score.home < p.score.away ? 'away' : 'draw');
            resUp.push({ id: String(p.id), rs: p.score.home + '-' + p.score.away, estado: (ex.pred === real) ? 'win' : 'loss' });
          } else summary.skipped++;
        });
        for (let i = 0; i < toSave.length; i += 40) {
          const ch = toSave.slice(i, i + 40);
          const params = []; const vals = [];
          ch.forEach(function (it, j) {
            const p = it.p, b = j * 16;
            vals.push('($' + (b + 1) + ',$' + (b + 2) + ',$' + (b + 3) + ',$' + (b + 4) + ',$' + (b + 5) + ',$' + (b + 6) + ',$' + (b + 7) + '::jsonb,$' + (b + 8) + '::jsonb,$' + (b + 9) + '::jsonb,$' + (b + 10) + '::jsonb,$' + (b + 11) + '::jsonb,$' + (b + 12) + ',$' + (b + 13) + ',$' + (b + 14) + '::float8,$' + (b + 15) + '::jsonb,$' + (b + 16) + '::boolean)');
            params.push(String(p.id), p.home || null, p.away || null, p.league || null, p.main || null,
              (p.top && p.top[0]) ? p.top[0].s : null, js(triArr(p.probs)), js(triArr(p.modelProbs)), js(triArr(p.marketProbs)),
              js(p.odds), js(p.odds), 'pend', null, (p.sampleN == null ? null : p.sampleN),
              it.picks.length ? JSON.stringify(it.picks) : null, !!p.noRatings);
          });
          const sql = 'insert into preds (id,home,away,league,pred,score_pred,pr,pm,pk,odds_open,odds_last,estado,rs,sn,sp,norating) values ' + vals.join(',') +
            ' on conflict (id) do update set odds_last=coalesce(excluded.odds_last,preds.odds_last), sp=coalesce(preds.sp,excluded.sp), norating=coalesce(excluded.norating,preds.norating), updated_at=now()';
          await dbq(sql, params, 10000);
          summary.saved1x2 += ch.filter(function (it) { return it.p.main != null; }).length;
          summary.savedSp += ch.filter(function (it) { return it.picks.length; }).length;
        }
        await Promise.all(spOnly.map(function (r) {
          return dbq('update preds set sp=$2 where id=$1 and sp is null', [r.id, JSON.stringify(r.picks)], 8000);
        }));
        summary.savedSp += spOnly.length;
        await Promise.all(resUp.map(function (r) {
          return dbq('update preds set estado=$2, rs=$3, updated_at=now() where id=$1 and estado=\'pend\'', [r.id, r.estado, r.rs], 8000);
        }));
        summary.resultsUpdated += resUp.length;
        // Cierre + CLV: coalesce no pisa un odds_close ni un CLV ya capturados
        // (mismo patrón que api/log.js). Si closeIt es falso, $3/$4 son null y
        // no cambian nada: solo se refresca odds_last. No gasta cuota extra:
        // reutiliza las cuotas que el refresco ya descargó.
        await Promise.all(oddsUp.map(function (r) {
          let clv = null;
          if (r.closeIt) {
            // Misma fórmula que el frontend (index.html, A5): CLV sobre el lado
            // apostado, con 1 decimal. odds_open puede venir como objeto o texto.
            const SK = { home: 'h', draw: 'd', away: 'a' };
            const k = SK[r.pred];
            let oo = null;
            try { oo = (typeof r.open === 'string') ? JSON.parse(r.open) : r.open; } catch (e) { oo = null; }
            const o = (oo && k) ? Number(oo[k]) : NaN;
            const c = (r.odds && k) ? Number(r.odds[k]) : NaN;
            if (o > 0 && c > 0) clv = +((o / c - 1) * 100).toFixed(1);
          }
          return dbq('update preds set odds_last=$2, odds_close=coalesce(preds.odds_close,$3), clv=coalesce(preds.clv,$4), updated_at=now() where id=$1',
            [r.id, JSON.stringify(r.odds), r.closeIt ? JSON.stringify(r.odds) : null, clv], 8000);
        }));
        summary.oddsRefreshed += oddsUp.length;
        summary.clvFixed += oddsUp.filter(function (r) { return r.closeIt; }).length;
      } catch (e) { summary.error = 'guardado parcial (el próximo run reintenta)'; }
      return res.status(200).json({ ok: true, auto: true, summary: summary, count: out.length, generated: new Date().toISOString() });
    }
    // M15: ?detail=<id> devuelve UN pronóstico completo (para el modal); ?light=1
    // recorta los campos pesados (sp/h2h/aggH/aggA) que solo usa el modal.
    // Mismo endpoint = mismos cachés en memoria (un endpoint separado no los compartiría).
    const detailId = req.query.detail ? String(req.query.detail) : null;
    if (detailId) {
      const one = out.find(function (p) { return String(p.id) === detailId; });
      if (!one) return res.status(404).json({ ok: false, error: 'partido no encontrado' });
      // Calibración de stats: guardar los picks de stats la primera vez que se ven,
      // siempre pre-partido (para un partido ya jugado el sp se calculó con datos
      // posteriores y no sirve). Best-effort: no bloquea el modal si falla.
      try {
        if (one.sp && Array.isArray(one.sp) && one.time && new Date(one.time).getTime() > Date.now()) {
          const picks = one.sp.filter(function (r) { return r && r.k && r.k !== 'pos' && r.line != null && r.p != null; })
            .map(function (r) { return { k: r.k, line: r.line, dir: String(r.pick || '').indexOf('Más') === 0 ? 'o' : 'u', p: r.p }; });
          if (picks.length) {
            await ensureSpCols();
            await dbq('insert into preds (id, home, away, league, sp) values ($1,$2,$3,$4,$5::jsonb)' +
              ' on conflict (id) do update set sp = coalesce(preds.sp, excluded.sp)',
              [String(one.id), one.home || null, one.away || null, one.league || null, JSON.stringify(picks)], 8000);
          }
        }
      } catch (e) { /* best-effort */ }
      return res.status(200).json({ ok: true, prediction: one });
    }
    const light = req.query.light === '1';
    const list = light ? out.map(function (p) {
      const c = Object.assign({}, p);
      delete c.sp; delete c.h2h; delete c.aggH; delete c.aggA;
      return c;
    }) : out;
    // B6: versión visible unificada a v26. M13: se exponen errors para mostrarlos en la UI.
    res.status(200).json({ ok: true, parser: 'v26', hist: histInfo, kv: KV_ERR || 'ok', count: list.length, window: { from, to }, oddsEnabled: !!oddsKey, oddsLeft: ODDS_LEFT, espn: espnInfo(), statsTeams: Object.keys(STATS).length, predictions: list, errors: FD_ERRS, generated: new Date().toISOString() });
  } catch (e) {
    // M6: no exponer mensajes internos en el 500.
    console.error('api/predictions', e);
    res.status(500).json({ ok: false, error: 'error interno' });
  }
}
