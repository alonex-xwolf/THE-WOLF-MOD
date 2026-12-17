const SOURCE_URL = 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json';
const MAX_HISTORY = 5000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url); }
      catch (err) { return json({ error: 'Server error', detail: String(err?.message || err) }, 500); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(pollAndUpdate(env));
  }
};

async function api(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
  const p = url.pathname;
  if (p === '/api/status') return json(await getStatus(env));
  if (p === '/api/history') return json(await getHistory(env, url));
  if (p === '/api/backtest') return json(await getBacktest(env));
  if (p === '/api/health') return json({ ok: true, service: 'THE WOLF MOD API', time: new Date().toISOString() });
  return json({ error: 'Not found' }, 404);
}

async function pollAndUpdate(env) {
  const now = new Date();
  let status = 'ok', message = 'Fetched successfully';
  try {
    const res = await fetch(`${SOURCE_URL}?page=1&limit=100&t=${Date.now()}`, {
      headers: { 'accept': 'application/json, text/plain, */*', 'user-agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36', 'referer': 'https://draw.ar-lottery01.com/', 'origin': 'https://draw.ar-lottery01.com' },
      cf: { cacheTtl: 0, cacheEverything: false }
    });
    if (!res.ok) { const detail = (await res.text()).slice(0, 500); throw new Error("Source HTTP " + res.status + ": " + detail); }
    const body = await res.json();
    const list = body?.data?.list || body?.data?.records || body?.list || [];
    const rows = list.map(normalizeSource).filter(Boolean);
    if (!rows.length) throw new Error('Source response contained no recognized results');
    rows.sort((a,b) => a.period.localeCompare(b.period));
    for (const row of rows) {
      await env.DB.prepare(`INSERT OR IGNORE INTO results
        (period, number, source_timestamp, event_ts_ms, time_basis, observed_at, source, raw_json)
        VALUES (?, ?, ?, ?, ?, ?, 'live', ?)`)
        .bind(row.period, row.number, row.sourceTimestamp, row.eventTs, row.timeBasis, now.toISOString(), JSON.stringify(row.raw)).run();
      await settlePrediction(env, row);
    }
    const latest = rows[rows.length - 1];
    await createNextPrediction(env, latest.period);
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(now.toISOString()).run();
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll_status',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(status).run();
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll_message',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(message).run();
    await env.DB.prepare(`DELETE FROM results WHERE period NOT IN (SELECT period FROM results ORDER BY event_ts_ms DESC LIMIT ?)`).bind(MAX_HISTORY).run();
  } catch (err) {
    status = 'error'; message = String(err?.message || err);
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(now.toISOString()).run();
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll_status',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(status).run();
    await env.DB.prepare(`INSERT INTO app_state(key,value) VALUES('last_poll_message',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(message).run();
    throw err;
  }
}

function normalizeSource(x) {
  const period = String(x?.issueNumber ?? x?.period ?? x?.issue ?? '').trim();
  const number = Number(x?.number ?? x?.result ?? x?.openNumber);
  if (!period || !Number.isInteger(number) || number < 0 || number > 9) return null;
  const rawTs = x?.openTime ?? x?.timestamp ?? x?.drawTime ?? x?.time ?? x?.createdAt ?? null;
  let parsed = null;
  if (rawTs !== null && rawTs !== '') {
    if (typeof rawTs === 'number') parsed = new Date(rawTs < 1e12 ? rawTs * 1000 : rawTs);
    else parsed = new Date(rawTs);
    if (Number.isNaN(parsed.getTime())) parsed = null;
  }
  const observed = new Date();
  return { period, number, sourceTimestamp: parsed?.toISOString() || null,
    eventTs: (parsed || observed).getTime(), timeBasis: parsed ? 'source' : 'observed', raw: x };
}

async function settlePrediction(env, result) {
  const row = await env.DB.prepare(`SELECT predicted_size,digit1,digit2,strategy_votes FROM predictions WHERE period=? AND actual_number IS NULL`).bind(result.period).first();
  if (!row) return;
  const actualSize = result.number >= 5 ? 'BIG' : 'SMALL';
  const sizeHit = row.predicted_size === actualSize ? 1 : 0;
  const jackpot = result.number === row.digit1 || result.number === row.digit2 ? 1 : 0;
  await env.DB.prepare(`UPDATE predictions SET actual_number=?,settled_at=?,size_hit=?,jackpot=? WHERE period=?`)
    .bind(result.number, new Date().toISOString(), sizeHit, jackpot, result.period).run();
  let votes = {}; try { votes = JSON.parse(row.strategy_votes || '{}'); } catch {}
  const weightRow = await env.DB.prepare("SELECT value FROM app_state WHERE key='strategy_weights'").first();
  let weights = { frequency: 1, momentum: 1, transition: 1, streak: 1 };
  if (weightRow?.value) { try { weights = { ...weights, ...JSON.parse(weightRow.value) }; } catch {} }
  for (const key of Object.keys(weights)) {
    if (!votes[key]) continue;
    weights[key] = Math.max(0.25, Math.min(2.5, weights[key] * (votes[key] === actualSize ? 1.04 : 0.96)));
  }
  await env.DB.prepare("INSERT INTO app_state(key,value) VALUES('strategy_weights',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(weights)).run();
}

async function createNextPrediction(env, latestPeriod) {
  const target = incrementPeriod(latestPeriod);
  if (!target) return;
  const exists = await env.DB.prepare('SELECT period FROM predictions WHERE period=?').bind(target).first();
  if (exists) return;
  const data = await env.DB.prepare('SELECT number FROM results ORDER BY event_ts_ms DESC LIMIT 100').all();
  const nums = (data.results || []).map(x => x.number).reverse();
  if (nums.length < 12) return;
  const weightRow = await env.DB.prepare("SELECT value FROM app_state WHERE key='strategy_weights'").first();
  let weights = { frequency: 1, momentum: 1, transition: 1, streak: 1 };
  if (weightRow?.value) { try { weights = { ...weights, ...JSON.parse(weightRow.value) }; } catch {} }
  const pred = makePrediction(nums, weights);
  await env.DB.prepare(`INSERT OR IGNORE INTO predictions(period,predicted_size,digit1,digit2,signal_score,created_at,strategy_votes)
    VALUES(?,?,?,?,?,?,?)`).bind(target, pred.size, pred.digits[0], pred.digits[1], pred.score, new Date().toISOString(), JSON.stringify(pred.votes)).run();
}

function incrementPeriod(period) {
  const match = period.match(/^(.*?)(\d+)$/);
  if (!match) return null;
  try { return match[1] + (BigInt(match[2]) + 1n).toString().padStart(match[2].length, '0'); }
  catch { return null; }
}

function makePrediction(nums, weights = { frequency: 1, momentum: 1, transition: 1, streak: 1 }) {
  const recent = nums.slice(-40);
  const classify = n => n >= 5 ? 'BIG' : 'SMALL';
  const votes = {};
  const long = nums.slice(-100);
  const bigLong = long.filter(n=>n>=5).length;
  votes.frequency = bigLong >= long.length/2 ? 'BIG' : 'SMALL';
  const mom = recent.slice(-12); const bigMom = mom.filter(n=>n>=5).length;
  votes.momentum = bigMom >= mom.length/2 ? 'BIG' : 'SMALL';
  const last = classify(nums[nums.length-1]); let transBig=0, transSmall=0;
  for(let i=1;i<nums.length;i++) if(classify(nums[i-1])===last){ if(classify(nums[i])==='BIG')transBig++;else transSmall++; }
  votes.transition = transBig >= transSmall ? 'BIG' : 'SMALL';
  let streak=1; for(let i=nums.length-2;i>=0 && classify(nums[i])===last;i--) streak++;
  votes.streak = streak>=3 ? (last==='BIG'?'SMALL':'BIG') : last;
  const bigScore = Object.keys(votes).reduce((a,k)=>a+(votes[k]==='BIG'?(weights[k]||1):0),0);
  const smallScore = Object.keys(votes).reduce((a,k)=>a+(votes[k]==='SMALL'?(weights[k]||1):0),0);
  const size = bigScore >= smallScore ? 'BIG' : 'SMALL';
  const freq = Array(10).fill(0);
  recent.forEach((n,i) => freq[n] += 0.5 + i/recent.length);
  const digits = freq.map((v,i)=>({v,i})).sort((a,b)=>a.v-b.v).slice(0,2).map(x=>x.i).sort((a,b)=>a-b);
  const margin = Math.abs(bigScore-smallScore) / Math.max(1,bigScore+smallScore);
  const score = Math.round(50 + margin*35);
  return { size, digits, score, votes };
}

async function getStatus(env) {
  const stateRows = await env.DB.prepare('SELECT key,value FROM app_state').all();
  const state = Object.fromEntries((stateRows.results || []).map(x=>[x.key,x.value]));
  const totals = await env.DB.prepare(`SELECT COUNT(*) AS rounds, SUM(CASE WHEN size_hit=1 THEN 1 ELSE 0 END) AS wins,
    SUM(CASE WHEN size_hit=0 THEN 1 ELSE 0 END) AS losses, SUM(CASE WHEN jackpot=1 THEN 1 ELSE 0 END) AS jackpots,
    COUNT(size_hit) AS settled FROM predictions`).first();
  const latest = await env.DB.prepare('SELECT * FROM results ORDER BY event_ts_ms DESC LIMIT 1').first();
  const pending = await env.DB.prepare('SELECT * FROM predictions WHERE actual_number IS NULL ORDER BY created_at DESC LIMIT 1').first();
  let strategyWeights = { frequency: 1, momentum: 1, transition: 1, streak: 1 };
  if (state.strategy_weights) { try { strategyWeights = { ...strategyWeights, ...JSON.parse(state.strategy_weights) }; } catch {} }
  return { state, totals, latest, pending, strategyWeights, timezone: 'Asia/Kolkata' };
}

async function getHistory(env, url) {
  const round = url.searchParams.get('round')?.trim();
  const status = url.searchParams.get('status');
  const size = url.searchParams.get('size');
  const from = Number(url.searchParams.get('fromMs') || 0);
  const to = Number(url.searchParams.get('toMs') || 0);
  const startMin = url.searchParams.has('startMin') ? Number(url.searchParams.get('startMin')) : null;
  const endMin = url.searchParams.has('endMin') ? Number(url.searchParams.get('endMin')) : null;
  const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || 500)));
  let sql = `SELECT r.period,r.number,r.event_ts_ms,r.time_basis,r.source_timestamp,r.observed_at,
    p.predicted_size,p.digit1,p.digit2,p.signal_score,p.created_at AS prediction_created_at,
    p.size_hit,p.jackpot,p.actual_number,p.settled_at
    FROM results r LEFT JOIN predictions p ON p.period=r.period WHERE 1=1`;
  const args = [];
  if (round) { sql += ' AND r.period LIKE ?'; args.push(`%${round}%`); }
  if (from) { sql += ' AND r.event_ts_ms>=?'; args.push(from); }
  if (to) { sql += ' AND r.event_ts_ms<=?'; args.push(to); }
  if (startMin !== null && endMin !== null && Number.isFinite(startMin) && Number.isFinite(endMin)) {
    const minuteExpr = "(CAST(strftime('%H',r.event_ts_ms/1000,'unixepoch','+330 minutes') AS INTEGER)*60 + CAST(strftime('%M',r.event_ts_ms/1000,'unixepoch','+330 minutes') AS INTEGER))";
    if (startMin <= endMin) { sql += ` AND ${minuteExpr} BETWEEN ? AND ?`; args.push(startMin,endMin); }
    else { sql += ` AND (${minuteExpr}>=? OR ${minuteExpr}<=?)`; args.push(startMin,endMin); }
  }
  if (status === 'WIN') sql += ' AND p.size_hit=1';
  if (status === 'LOSE') sql += ' AND p.size_hit=0';
  if (status === 'JACKPOT') sql += ' AND p.jackpot=1';
  if (size === 'BIG' || size === 'SMALL') { sql += ' AND p.predicted_size=?'; args.push(size); }
  sql += ' ORDER BY r.event_ts_ms DESC LIMIT ?'; args.push(limit);
  const rows = await env.DB.prepare(sql).bind(...args).all();
  return { rows: rows.results || [], timezone: 'Asia/Kolkata' };
}

async function getBacktest(env) {
  const data = await env.DB.prepare('SELECT number FROM results ORDER BY event_ts_ms ASC LIMIT 1000').all();
  const nums = (data.results || []).map(x=>x.number);
  let tested=0,wins=0,exact=0,jackpots=0;
  for(let i=12;i<nums.length;i++){
    const p=makePrediction(nums.slice(0,i)); const actual=nums[i]; tested++;
    if(p.size===(actual>=5?'BIG':'SMALL')) wins++;
    if(p.digits.includes(actual)) jackpots++;
    if(p.digits[0]===actual || p.digits[1]===actual) exact++;
  }
  return { tested, sizeWins:wins, sizeRate:tested?wins/tested:0, twoDigitHits:jackpots, twoDigitRate:tested?jackpots/tested:0,
    note:'Simulated walk-forward backtest. These are not saved live predictions and do not guarantee future results.' };
}

function json(data, status=200) { return new Response(JSON.stringify(data), { status, headers: { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' } }); }
