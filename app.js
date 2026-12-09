/* global Chart */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import { getFirestore, collection, doc, getDoc, getDocs, addDoc, setDoc, deleteDoc, updateDoc, onSnapshot, query, where, writeBatch }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, createUserWithEmailAndPassword }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import { firebaseConfig } from './firebase-config.js';
import { initReports, renderReports } from './reports.js?v=rp1';

const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);
const auth = getAuth(fbApp);
// secondary app — lets a manager create child logins without dropping their own session
let secondaryApp; try { secondaryApp = initializeApp(firebaseConfig, 'secondary'); } catch (err) { console.warn('Secondary Firebase app unavailable', err); }
const secondaryAuth = secondaryApp ? getAuth(secondaryApp) : null;

// ── State ──────────────────────────────────────────────────────────────────
let trades = [], strategies = [], portfolios = [], adjustments = [];
let stratMap = {};                       // key -> {id,name,threshold,color,virtual,legacyTag}
let sortKey = 'date', sortDir = 1;
let fResult = '';
let charts = {};
let appReady = false;
let curPage = 'dashboard';
let curStratId = null, curPfId = null;

// auth / multi-account context
let me = null;            // my profile {uid,email,displayName,role,parentId}
let ctxOwnerId = null;    // whose data is currently loaded
let viewing = null;       // null = my own account; else the child profile I'm viewing (read-only)
let children = [];        // my direct child accounts
let dataUnsubs = [];      // active onSnapshot unsubscribers

const PALETTE = ['#f97316','#3b82f6','#10b981','#a855f7','#ef4444','#eab308','#06b6d4','#ec4899','#14b8a6','#f43f5e'];
const DEFAULT_THRESHOLD = 1000;
const isRO = () => !!viewing;                                   // read-only when viewing a child
const canManage = () => me && (me.role === 'superadmin' || me.role === 'manager');
function roGuard() { if (isRO()) { showToast('Read-only — viewing another account'); return true; } return false; }

// ── Auth boot ────────────────────────────────────────────────────────────────
function boot() {
  onAuthStateChanged(auth, async user => {
    if (!user) { me = null; showLogin(); return; }
    try {
      const snap = await getDoc(doc(db, 'users', user.uid));
      if (!snap.exists()) { authError('This login has no profile yet. Use first-time setup (superadmin), or ask your manager to recreate it.'); return; }
      me = { uid: user.uid, ...snap.data() };
      if (me.role === 'superadmin') { try { await claimLegacy(); } catch (e) { console.error('claim', e); } }
      hideLogin();
      await loadChildren();
      renderTopUser();
      setContext(me.uid, null);
    } catch (e) { console.error(e); authError('Could not load your account — check connection and rules.'); }
  });
}

// one-time: stamp ownerId on pre-auth (legacy) docs — superadmin only
async function claimLegacy() {
  const flag = 'tj_claimed_' + me.uid;
  try { if (localStorage.getItem(flag) === '1') return; } catch (err) { console.warn('localStorage unavailable', err); }
  for (const coll of ['trades', 'strategies', 'portfolios', 'adjustments']) {
    const snap = await getDocs(collection(db, coll));
    const orphans = snap.docs.filter(d => d.data().ownerId === undefined);
    for (let i = 0; i < orphans.length; i += 400) {
      const b = writeBatch(db);
      orphans.slice(i, i + 400).forEach(d => b.update(doc(db, coll, d.id), { ownerId: me.uid }));
      await b.commit();
    }
  }
  try { localStorage.setItem(flag, '1'); } catch (err) { console.warn('localStorage unavailable', err); }
}

async function loadChildren() {
  children = [];
  try {
    const snap = (me.role === 'superadmin')
      ? await getDocs(collection(db, 'users'))
      : await getDocs(query(collection(db, 'users'), where('parentId', '==', me.uid)));
    children = snap.docs.map(d => ({ uid: d.id, ...d.data() }))
      .filter(u => u.uid !== me.uid)
      .sort((a, b) => (a.displayName || a.email || '').localeCompare(b.displayName || b.email || ''));
  } catch (e) { console.error('children', e); }
}

// switch which account's data is loaded (own = editable, child = read-only)
function setContext(ownerId, viewProfile) {
  ctxOwnerId = ownerId;
  viewing = viewProfile || null;
  dataUnsubs.forEach(u => { try { u(); } catch (err) { console.warn('Unsubscribe failed', err); } });
  dataUnsubs = [];
  trades = []; strategies = []; portfolios = []; adjustments = [];
  setSyncState('syncing');
  document.getElementById('app').classList.toggle('ro', isRO());
  renderViewBanner();
  subData('strategies', s => strategies = s);
  subData('portfolios', s => portfolios = s);
  subData('adjustments', s => adjustments = s);
  subData('trades', s => trades = s);
}

function subData(name, assign) {
  const un = onSnapshot(query(collection(db, name), where('ownerId', '==', ctxOwnerId)),
    snap => {
      assign(snap.docs.map(d => ({ id: d.id, ...d.data() })));
      setSyncState('live');
      if (!appReady) { appReady = true; showApp(); }
      renderAll();
    },
    err => { console.error(name, err); setSyncState('error'); if (!appReady) { appReady = true; showApp(); } }
  );
  dataUnsubs.push(un);
}

function showApp() {
  document.getElementById('splash').classList.add('out');
  document.getElementById('app').classList.remove('hidden');
}

function setSyncState(state) {
  const badge = document.getElementById('sync-pill');
  const dot = document.getElementById('sync-dot');
  const lbl = document.getElementById('sync-lbl');
  if (!badge) return;
  badge.className = 'sync-pill' + (state === 'syncing' ? ' syncing' : state === 'error' ? ' error' : '');
  dot.className = 'sync-dot' + (state === 'live' ? ' pulse' : '');
  lbl.textContent = state === 'live' ? 'Live' : state === 'syncing' ? 'Syncing' : 'Error';
}

// ── Formatters ─────────────────────────────────────────────────────────────
function fmt(n) { return Math.abs(n).toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 }); }
function inr(n) { return '₹' + fmt(n); }
function sig(n) { return (n >= 0 ? '+' : '−') + inr(Math.abs(n)); }
function pc(n) { return n > 0 ? 'vpos' : n < 0 ? 'vneg' : 'vneu'; }
const net = t => (t.pnl || 0) - (t.tax || 0);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Single HTML sink: every interpolated value passed here is escaped with esc() / safeColor() at the call site
function setHTML(el, html) { if (el) el.innerHTML = html; }
// Only allow plain colour values into style attributes
const safeColor = c => (/^#[0-9a-f]{3,8}$/i.test(c || '') || /^rgba?\([\d\s.,%]+\)$/i.test(c || '') ? c : '#888888');

// ── Strategy resolution (handles legacy 200/300 trades) ──────────────────────
function keyOf(t) { return t.strategyId || (t.strat ? 'L:' + t.strat : 'L:?'); }

function buildStratMap() {
  const m = {};
  strategies.forEach(s => { m[s.id] = { ...s, color: safeColor(s.color), virtual: false, threshold: s.threshold ?? DEFAULT_THRESHOLD }; });
  trades.forEach(t => {
    const k = keyOf(t);
    if (!m[k]) {
      const legacyTag = t.strategyId ? null : (t.strat || '?');
      m[k] = {
        id: k, virtual: true, legacyTag,
        name: legacyTag ? legacyTag + '% Strategy' : 'Unassigned',
        threshold: DEFAULT_THRESHOLD,
        color: legacyTag === '200' ? '#f97316' : legacyTag === '300' ? '#737373' : '#888888',
      };
    }
  });
  stratMap = m;
}
const stratOf = t => stratMap[keyOf(t)] || { name: '—', color: '#888', threshold: DEFAULT_THRESHOLD, virtual: true };
const realStrategies = () => Object.values(stratMap).filter(s => !s.virtual);
const hasLegacy = () => Object.values(stratMap).some(s => s.virtual && s.legacyTag);

// ── DD Engine ──────────────────────────────────────────────────────────────
function computeDD(arr) {
  // ₹ drawdown on the running total, and a separate per-lot curve:
  // each day adds its own net / its own lots, so a lot-size change never rescales past days
  let run = 0, peak = 0, runPl = 0, peakPl = 0, wasDD = false;
  return arr.map(t => {
    run += net(t);
    if (run > peak) peak = run;
    if (t.lots > 0) runPl += net(t) / t.lots;
    if (runPl > peakPl) peakPl = runPl;
    const dd = Math.min(0, run - peak);
    const ddpl = Math.min(0, runPl - peakPl);
    const normalize = wasDD && dd === 0;
    wasDD = dd < 0;
    return { run, peak, dd, ddpl, normalize };
  });
}
const isAlert = (d, th) => !!d && d.dd < 0 && d.ddpl <= -(th ?? DEFAULT_THRESHOLD);

// Per-strategy DD map: trade.id -> dd-row (uses that strategy's threshold for alerts)
function ddMapAll() {
  const map = {};
  const groups = {};
  trades.forEach(t => { const k = keyOf(t); (groups[k] = groups[k] || []).push(t); });
  Object.values(groups).forEach(arr => {
    arr.sort((a, b) => a.date.localeCompare(b.date));
    computeDD(arr).forEach((d, i) => { map[arr[i].id] = d; });
  });
  return map;
}

// ── Account aggregation ──────────────────────────────────────────────────────
function accountTotals() {
  const tradesNet = trades.reduce((s, t) => s + net(t), 0);
  const gross = trades.reduce((s, t) => s + (t.pnl || 0), 0);
  const tax = trades.reduce((s, t) => s + (t.tax || 0), 0);
  const adjTotal = adjustments.reduce((s, a) => s + (a.amount || 0), 0);
  const allTimeNet = tradesNet + adjTotal;
  const activeSet = new Set(portfolios.filter(p => p.active).flatMap(p => p.strategyIds || []));
  const activeNet = trades.filter(t => activeSet.has(t.strategyId)).reduce((s, t) => s + net(t), 0);
  return { tradesNet, gross, tax, adjTotal, allTimeNet, activeNet, activeSet };
}

// ── DD cell ──────────────────────────────────────────────────────────────────
function ddCell(d, th) {
  if (!d) return `<span style="color:#555">—</span>`;
  if (d.normalize) return `<span class="tag-norm">↓ normalize delta</span>`;
  if (d.dd >= 0) return `<span style="color:#555">—</span>`;
  const abs = Math.abs(d.ddpl);
  const pct = Math.min(100, abs / th * 100);
  const col = pct >= 100 ? 'var(--red)' : pct >= 70 ? 'var(--orange)' : pct >= 40 ? 'var(--amber)' : 'var(--green)';
  return `<div class="dd-wrap"><div class="dd-inner">
      <span class="vneg">−${inr(abs)}</span>
      ${isAlert(d, th) ? `<span class="tag-delta">↑ delta</span>` : ''}
    </div><div class="dd-bar"><div class="dd-fill" style="width:${pct.toFixed(1)}%;background:${col}"></div></div></div>`;
}
function emptyRow(cols, msg) { return `<tr><td colspan="${cols}" class="empty-cell">${msg || 'No trades yet'}</td></tr>`; }
function stratTag(s) { return `<span class="strat-tag dyn" style="background:${s.color}22;color:${s.color};border:1px solid ${s.color}55">${esc(s.name)}</span>`; }

function renderKPIs(elId, items) {
  const el = document.getElementById(elId); if (!el) return;
  setHTML(el, items.map(k => `<div class="kpi">
      <div class="kpi-top"><span class="kpi-lbl">${k.label}</span>${k.dot ? `<span class="kpi-dot" style="background:${k.dot}"></span>` : ''}</div>
      <div class="kpi-val ${k.valCls}">${k.value}</div>
      ${k.sub ? `<div class="kpi-sub">${k.sub}</div>` : ''}
    </div>`).join(''));
}

// ── Dashboard ──────────────────────────────────────────────────────────────
// Delta rule per strategy: target = min(base + floor(|DD per lot| / step), cap); step = strategy threshold (₹/lot)
function deltaInfo(s) {
  if (s.deltaBase == null || s.deltaCap == null) return null;
  const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
  const dds = computeDD(arr);
  const last = dds[dds.length - 1];
  const ddpl = last ? last.ddpl : 0;
  const step = s.threshold || DEFAULT_THRESHOLD;
  const steps = Math.floor(Math.abs(ddpl) / step);
  const target = Math.min(s.deltaBase + steps, s.deltaCap);
  const capped = s.deltaBase + steps >= s.deltaCap;
  const toNext = capped ? 0 : (steps + 1) * step - Math.abs(ddpl);
  const pct = capped ? 100 : Math.round((Math.abs(ddpl) % step) / step * 100);
  return { ddpl, step, steps, target, capped, toNext, pct, set: s.deltaSet ?? null, setOn: s.deltaSetOn || null,
    need: s.deltaSet != null && s.deltaSet !== target, lastDate: arr.length ? arr[arr.length - 1].date : null };
}
window.tjDeltaInfo = () => Object.fromEntries(realStrategies().map(s => [s.name, deltaInfo(s)]));

let dxRangeDays = 0;
window.dxRange = function (days) {
  dxRangeDays = days;
  document.querySelectorAll('#dx-range button').forEach(b => b.classList.toggle('on', +b.dataset.r === days));
  renderDashCharts();
};
window.markDeltaSet = async function (id, val) {
  if (roGuard()) return;
  setSyncState('syncing');
  try { await updateDoc(doc(db, 'strategies', id), { deltaSet: val, deltaSetOn: today() }); showToast('Delta ' + val + ' marked as set ✓'); }
  catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};
window.tjSetDelta = async function (name, cfg) {
  const s = realStrategies().find(x => x.name.trim().toLowerCase() === String(name).trim().toLowerCase());
  if (!s) return { ok: false, error: 'unknown strategy' };
  const upd = {};
  ['deltaBase', 'deltaCap', 'deltaSet'].forEach(k => { if (cfg && cfg[k] != null) upd[k] = +cfg[k]; });
  if (upd.deltaSet != null) upd.deltaSetOn = cfg.deltaSetOn || today();
  if (!Object.keys(upd).length) return { ok: false, error: 'nothing to set' };
  try { await updateDoc(doc(db, 'strategies', s.id), upd); return { ok: true, strategy: s.name, ...upd }; }
  catch (e) { return { ok: false, error: String(e) }; }
};

function dxCount(el, to, fmtFn) {
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const from = parseFloat(el.dataset.v || '0');
  el.dataset.v = to;
  if (reduce || from === to) { el.textContent = fmtFn(to); return; }
  const t0 = performance.now(), dur = 650;
  const tick = now => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmtFn(from + (to - from) * e); if (k < 1) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
const arrowCls = n => n > 0 ? 'vpos dx-up' : n < 0 ? 'vneg dx-down' : 'vneu';

function renderDashboard() {
  const a = accountTotals();
  const heroEl = document.getElementById('hero-alltime');
  heroEl.className = 'dx-hero-num ' + (a.allTimeNet >= 0 ? 'vpos' : 'vneg');
  dxCount(heroEl, a.allTimeNet, sig);
  const actEl = document.getElementById('hero-active');
  actEl.textContent = sig(a.activeNet); actEl.className = pc(a.activeNet);
  const runCount = portfolios.filter(p => p.active).length;
  document.getElementById('hero-active-sub').textContent = trades.length + ' trades · ' + runCount + ' running portfolio' + (runCount !== 1 ? 's' : '');

  // Today
  const td = today();
  const todayTr = trades.filter(t => t.date === td);
  const todayNet = todayTr.reduce((s, t) => s + net(t), 0);
  const tEl = document.getElementById('dx-today-pnl');
  tEl.textContent = todayTr.length ? sig(todayNet) : '—'; tEl.className = todayTr.length ? arrowCls(todayNet) : '';
  const ruled = realStrategies().filter(s => s.deltaBase != null);
  const expect = ruled.length ? ruled : realStrategies();
  const loggedN = expect.filter(s => todayTr.some(t => t.strategyId === s.id)).length;
  const chip = document.getElementById('dx-today-chip');
  chip.className = 'dx-today ' + (loggedN === expect.length && expect.length ? 'ok' : loggedN ? 'miss' : '');
  chip.textContent = loggedN === expect.length && expect.length ? 'Today logged' : loggedN ? loggedN + '/' + expect.length + ' logged today' : 'Today not logged';

  // Delta control
  const dEl = document.getElementById('dx-delta');
  const ro = isRO();
  setHTML(dEl, dashStrats().map(s => {
    const d = deltaInfo(s);
    if (!d) return `<div class="dx-dcard"><div class="dx-dc-top"><span class="dx-dc-name"><span class="cdot" style="background:${s.color}"></span>${esc(s.name)}</span></div>
      <div style="font-size:12.5px;color:var(--t2);line-height:1.5;margin-bottom:12px">No delta rule yet. Add a base and cap delta to see the target here.</div>
      ${ro ? '' : `<button class="dx-btn ghost" onclick="openStrategyModal('${s.id}')">Set up rule</button>`}</div>`;
    const badge = d.set == null ? `<span class="dx-state">AlgoTest: not recorded</span>`
      : d.need ? `<span class="dx-state need">Change ${d.set} → ${d.target}</span>` : `<span class="dx-state ok">In sync</span>`;
    return `<div class="dx-dcard${d.need ? ' need' : ''}">
      <div class="dx-dc-top"><span class="dx-dc-name"><span class="cdot" style="background:${s.color}"></span>${esc(s.name)}</span>${badge}</div>
      <div class="dx-dc-main">
        <div><div class="dx-dc-lbl">Target delta</div><div class="dx-dc-delta">${d.target}</div></div>
        <div><div class="dx-dc-lbl" style="text-align:right">DD per lot</div><div class="dx-dc-dd ${d.ddpl < 0 ? 'vneg' : 'vneu'}">${d.ddpl < 0 ? '−' + inr(Math.abs(d.ddpl)) : '₹0'}</div></div>
      </div>
      <div class="dx-bar" role="progressbar" aria-valuenow="${d.pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Progress to next delta step"><i style="width:${d.pct}%"></i></div>
      <div class="dx-dc-foot"><span>${s.deltaBase} → cap ${s.deltaCap}</span><span>${d.capped ? 'at cap' : '₹' + Math.ceil(d.toNext).toLocaleString('en-IN') + ' more → ' + (d.target + 1)}</span></div>
      <div class="dx-dc-row"><span>Set in AlgoTest: <b style="color:var(--t1);font-family:var(--mono)">${d.set ?? '—'}</b>${d.setOn ? ` <span style="color:var(--t3)">· ${d.setOn}</span>` : ''}</span>
        ${!ro && d.set !== d.target ? `<button class="dx-btn" onclick="markDeltaSet('${s.id}',${d.target})">Mark ${d.target} as set</button>` : ''}</div>
    </div>`;
  }).join('') || `<div class="dx-skel"></div>`);

  // Quick stats
  const wins = trades.filter(t => net(t) > 0).length;
  const wr = trades.length ? Math.round(wins / trades.length * 1000) / 10 : 0;
  renderKPIs('kpi-dash', [
    { label: 'Gross P&L', value: sig(a.gross), valCls: a.gross >= 0 ? 'kpi-pos' : 'kpi-neg', sub: 'Taxes ' + inr(a.tax) },
    { label: 'Win rate', value: wr + '%', valCls: 'kpi-neu', sub: wins + ' of ' + trades.length + ' trades' },
    { label: 'Adjustments', value: a.adjTotal === 0 ? '₹0' : sig(a.adjTotal), valCls: a.adjTotal === 0 ? 'kpi-neu' : a.adjTotal > 0 ? 'kpi-pos' : 'kpi-neg', sub: adjustments.length + ' sync' + (adjustments.length !== 1 ? 's' : '') },
    { label: 'Trades net', value: sig(a.tradesNet), valCls: a.tradesNet >= 0 ? 'kpi-pos' : 'kpi-neg', sub: 'After taxes' },
  ]);

  // Recent days (grouped)
  const days = [...new Set(trades.map(t => t.date))].sort().reverse().slice(0, 7);
  document.getElementById('recent-tag').textContent = 'Last ' + days.length + ' days';
  const dayName = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' });
  setHTML(document.getElementById('recent-list'), days.length ? days.map(d => {
    const tr = trades.filter(t => t.date === d);
    const tot = tr.reduce((s, t) => s + net(t), 0);
    return `<div class="dx-day"><div class="dx-day-date"><b>${d.slice(8)}</b><span>${dayName(d)}</span></div>
      <div class="dx-day-mid">${tr.slice().sort((x, y) => stratOf(x).name.localeCompare(stratOf(y).name)).map(t => { const s = stratOf(t), n = net(t); return `<span class="dx-chip"><span class="cdot" style="background:${s.color};width:7px;height:7px"></span><span class="${pc(n)}">${sig(n)}</span></span>`; }).join('')}
        <span class="dx-chip" style="color:var(--t3)">${esc(tr[0].symbol || '—')}</span></div>
      <div class="dx-day-tot ${arrowCls(tot)}">${sig(tot)}</div></div>`;
  }).join('') : `<div style="padding:18px;text-align:center;color:#555;font-size:13px">No trades yet</div>`);

  // Running portfolios
  const running = portfolios.filter(p => p.active);
  document.getElementById('run-tag').textContent = running.length + ' active';
  setHTML(document.getElementById('run-list'), running.length ? `<div class="runlist">` + running.map(p => {
    const set = new Set(p.strategyIds || []);
    const n = trades.filter(t => set.has(t.strategyId)).reduce((s, t) => s + net(t), 0);
    const col = (stratMap[(p.strategyIds || [])[0]] || {}).color || '#888';
    return `<div class="runitem"><span class="cdot" style="background:${col}"></span>
      <div class="ri-info"><div class="ri-sym">${esc(p.name)}</div><div class="ri-date">${(p.strategyIds || []).length} strategies</div></div>
      <div class="ri-pnl ${arrowCls(n)}">${sig(n)}</div></div>`;
  }).join('') + `</div>` : `<div style="padding:18px;text-align:center;color:#555;font-size:13px">No portfolios running — toggle one on the Portfolios page</div>`);

  renderDashCharts();
}

// Strategies shown on the dashboard: those with a delta rule if any have one, else all strategies with trades
function dashStrats() {
  const withTrades = realStrategies().filter(s => trades.some(t => keyOf(t) === s.id));
  const ruled = withTrades.filter(s => s.deltaBase != null);
  return (ruled.length ? ruled : withTrades).sort((a, b) => a.name.localeCompare(b.name));
}

function renderDashCharts() {
  const cut = dxRangeDays ? new Date(Date.now() - dxRangeDays * 864e5).toISOString().slice(0, 10) : '';
  const strats = dashStrats();
  const allDates = [...new Set(trades.map(t => t.date))].sort();
  const dates = allDates.filter(d => !cut || d >= cut);

  // P&L curve: cumulative per strategy + total (cumulative from the start, shown for the chosen range)
  killChart('dm');
  const leg = document.getElementById('dx-legend');
  if (dates.length) {
    const series = strats.map(s => {
      const by = {}; let c = 0;
      trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date)).forEach(t => { c += net(t); by[t.date] = c; });
      let last = null; const full = allDates.map(d => { if (by[d] !== undefined) last = by[d]; return last; });
      return { s, data: full.slice(allDates.length - dates.length) };
    });
    let ct = 0; const totBy = {};
    [...trades].sort((a, b) => a.date.localeCompare(b.date)).forEach(t => { ct += net(t); totBy[t.date] = ct; });
    const tot = dates.map(d => totBy[d]);
    const dsets = series.map(x => ({ label: x.s.name, data: x.data, borderColor: x.s.color, backgroundColor: 'transparent', pointRadius: 0, pointHoverRadius: 4, cubicInterpolationMode: 'monotone', borderWidth: 2, spanGaps: true }));
    dsets.push({ label: 'Total (all trades)', data: tot, borderColor: '#e5e7eb', backgroundColor: 'rgba(229,231,235,.06)', fill: true, pointRadius: 0, pointHoverRadius: 4, cubicInterpolationMode: 'monotone', borderWidth: 2.2 });
    setHTML(leg, series.map(x => `<span><i style="background:${x.s.color}"></i>${esc(x.s.name)}</span>`).join('') + `<span><i style="background:#e5e7eb"></i>Total (all trades)</span>`);
    charts['dm'] = new Chart(document.getElementById('ch-dash'), { type: 'line', data: { labels: dates, datasets: dsets },
      options: chartOpts({ interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ' ' + c.dataset.label + ': ' + sig(c.parsed.y ?? 0) } } } }) });
  } else setHTML(leg, '');

  // DD per lot with delta step lines
  killChart('ddl');
  const ruledS = strats.filter(s => !s.virtual);
  if (dates.length && ruledS.length) {
    const ddsets = ruledS.map(s => {
      const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
      const dds = computeDD(arr); const by = {};
      arr.forEach((t, i) => { by[t.date] = Math.round(dds[i].ddpl * 100) / 100; });
      return { label: s.name, data: dates.map(d => by[d] ?? null), borderColor: s.color, backgroundColor: s.color + '18', fill: true, pointRadius: 0, pointHoverRadius: 4, tension: 0, borderWidth: 2, spanGaps: true };
    });
    const minV = Math.min(0, ...ddsets.flatMap(x => x.data.filter(v => v != null)));
    const step = (ruledS[0].threshold || DEFAULT_THRESHOLD);
    for (let v = -step; v >= minV - step / 2; v -= step) ddsets.push({ label: 'step', data: dates.map(() => v), borderColor: 'rgba(255,255,255,.18)', borderDash: [4, 4], borderWidth: 1, pointRadius: 0, fill: false });
    charts['ddl'] = new Chart(document.getElementById('ch-ddlot'), { type: 'line', data: { labels: dates, datasets: ddsets },
      options: chartOpts({ interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: false }, tooltip: { filter: i => i.dataset.label !== 'step', callbacks: { label: c => ' ' + c.dataset.label + ': ' + (c.parsed.y < 0 ? '−' + inr(Math.abs(c.parsed.y)) : '₹0') + '/lot' } } } }) });
  }
}

// ── All Trades ─────────────────────────────────────────────────────────────
function buildDates() {
  const dates = [...new Set(trades.map(t => t.date))].sort();
  ['fil-from', 'fil-to'].forEach(id => {
    const el = document.getElementById(id); const cur = el.value;
    setHTML(el, `<option value="">${id === 'fil-from' ? 'From…' : 'To…'}</option>` + dates.map(d => `<option${d === cur ? ' selected' : ''}>${esc(d)}</option>`).join(''));
  });
  const fs = document.getElementById('fil-strat'); const cur = fs.value;
  setHTML(fs, `<option value="">All Strategies</option>` + Object.values(stratMap)
    .map(s => `<option value="${s.id}"${s.id === cur ? ' selected' : ''}>${esc(s.name)}${s.virtual ? ' (legacy)' : ''}</option>`).join(''));
}

function renderAllTrades() {
  const fStrat = (document.getElementById('fil-strat') || {}).value || '';
  const fy = (document.getElementById('fil-symbol') || {}).value || '';
  const ff = (document.getElementById('fil-from') || {}).value || '';
  const ft = (document.getElementById('fil-to') || {}).value || '';
  const dd = ddMapAll();

  let list = trades.filter(t => {
    if (fStrat && keyOf(t) !== fStrat) return false;
    if (fy && t.symbol !== fy) return false;
    if (ff && t.date < ff) return false;
    if (ft && t.date > ft) return false;
    const d = dd[t.id], th = stratOf(t).threshold;
    if (fResult === 'loss' && t.pnl >= 0) return false;
    if (fResult === 'profit' && t.pnl <= 0) return false;
    if (fResult === 'alert' && !isAlert(d, th)) return false;
    return true;
  }).sort((a, b) => {
    const kv = t => ({ date: t.date, pnl: t.pnl, net: net(t), lots: t.lots }[sortKey] ?? 0);
    const av = kv(a), bv = kv(b);
    return av < bv ? -sortDir : av > bv ? sortDir : 0;
  });

  document.getElementById('all-sub').textContent = `${list.length} of ${trades.length} trades`;
  const tb = document.getElementById('tbody-all');
  setHTML(tb, !list.length ? emptyRow(12, 'No trades match') : list.map((t, i) => {
    const s = stratOf(t), d = dd[t.id], al = isAlert(d, s.threshold), n = net(t);
    return `<tr class="${al ? 'tr-alert' : t.pnl < 0 ? 'tr-loss' : ''}">
      <td class="mono" style="text-align:center;color:#555">${i + 1}</td>
      <td class="mono">${esc(t.date)}</td>
      <td>${stratTag(s)}</td>
      <td><span class="sym-tag">${esc(t.symbol || '—')}</span></td>
      <td class="mono">${t.lots}</td>
      <td class="${pc(t.pnl)}">${sig(t.pnl)}</td>
      <td class="mono">${inr(t.tax || 0)}</td>
      <td class="${pc(n)}">${sig(n)}</td>
      <td class="${pc(d ? d.dd : 0)}">${d && d.dd < 0 ? '−' + inr(Math.abs(d.dd)) : '—'}</td>
      <td>${ddCell(d, s.threshold)}</td>
      <td style="max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#555;font-size:12px" title="${esc(t.notes)}">${esc(t.notes) || '—'}</td>
      <td><button class="del-btn" onclick="deleteTrade('${t.id}')">×</button></td>
    </tr>`;
  }).join(''));
  renderSymTable();
}

function renderSymTable() {
  const map = {};
  trades.forEach(t => {
    const s = t.symbol || 'OTHER';
    if (!map[s]) map[s] = { n: 0, g: 0, tx: 0, w: 0, l: 0 };
    map[s].n++; map[s].g += (t.pnl || 0); map[s].tx += (t.tax || 0);
    if (t.pnl >= 0) map[s].w++; else map[s].l++;
  });
  const rows = Object.entries(map).sort((a, b) => a[1].g - b[1].g);
  document.getElementById('sym-count').textContent = rows.length + ' symbol' + (rows.length !== 1 ? 's' : '');
  setHTML(document.getElementById('tbody-sym'), !rows.length ? emptyRow(8) : rows.map(([sym, s]) => {
    const n = s.g - s.tx, wr = s.n > 0 ? Math.round(s.w / s.n * 100) : 0;
    return `<tr class="${n < 0 ? 'tr-loss' : ''}">
      <td><span class="sym-tag">${esc(sym)}</span></td>
      <td class="mono">${s.n}</td>
      <td class="${pc(s.g)}">${sig(s.g)}</td>
      <td class="mono">${inr(s.tx)}</td>
      <td class="${pc(n)}">${sig(n)}</td>
      <td class="mono" style="color:var(--green)">${s.w}</td>
      <td class="mono" style="color:var(--red)">${s.l}</td>
      <td><div class="wr-row"><span class="mono ${wr >= 50 ? 'vpos' : 'vneg'}">${wr}%</span><div class="wr-bar"><div class="wr-fill" style="width:${wr}%;background:${wr >= 50 ? 'var(--green)' : 'var(--red)'}"></div></div></div></td>
    </tr>`;
  }).join(''));
}

// ── Strategies page ──────────────────────────────────────────────────────────
function strategyStats(s) {
  const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
  const dds = computeDD(arr);
  return {
    arr, dds, count: arr.length,
    net: arr.reduce((x, t) => x + net(t), 0),
    tax: arr.reduce((x, t) => x + (t.tax || 0), 0),
    maxDD: dds.length ? Math.min(...dds.map(d => d.dd)) : 0,
    alerts: dds.filter(d => isAlert(d, s.threshold)).length,
  };
}

function renderStrategies() {
  document.getElementById('migrate-btn').style.display = hasLegacy() ? '' : 'none';
  const list = Object.values(stratMap);
  const el = document.getElementById('strat-cards');
  if (!list.length) {
    setHTML(el, `<div class="card" style="grid-column:1/-1;text-align:center;padding:40px"><div style="color:#888;margin-bottom:14px">No strategies yet.</div><button class="btn-primary" onclick="openStrategyModal()">Create your first strategy</button></div>`);
    return;
  }
  setHTML(el, list.map(s => {
    const st = strategyStats(s);
    return `<div class="scard">
      <div class="scard-open" onclick="openStrategy('${s.id}')"></div>
      <div class="scard-top">
        <div class="scard-name"><span class="cdot" style="background:${s.color}"></span><span>${esc(s.name)}</span></div>
        <div class="scard-acts">
          ${s.virtual ? `<span class="badge-legacy">Legacy</span>` :
            `<button class="icon-btn" title="Edit" onclick="openStrategyModal('${s.id}')">
              <svg width="13" height="13" viewBox="0 0 13 13" fill="none"><path d="M9 1.5l2.5 2.5L4 11.5 1.5 12l.5-2.5L9 1.5z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/></svg>
            </button>
            <button class="icon-btn danger" title="Delete" onclick="deleteStrategy('${s.id}')">
              <svg width="13" height="13" viewBox="0 0 13 13" fill="none"><path d="M2.5 3.5h8M5 3.5V2.3h3v1.2M3.5 3.5l.5 7.5h5l.5-7.5" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>`}
        </div>
      </div>
      <div class="scard-net ${pc(st.net)}">${sig(st.net)}</div>
      <div class="scard-meta">${st.count} trade${st.count !== 1 ? 's' : ''} · threshold ₹${fmt(s.threshold)}/lot</div>
      <div class="scard-stats">
        <span class="spill ${st.maxDD < 0 ? 'red' : ''}">Max DD ${st.maxDD < 0 ? '−' + inr(Math.abs(st.maxDD)) : '₹0'}</span>
        <span class="spill ${st.alerts > 0 ? 'warn' : ''}">↑ ${st.alerts} alert${st.alerts !== 1 ? 's' : ''}</span>
      </div>
    </div>`;
  }).join(''));
}

function renderStrategyDetail() {
  const s = stratMap[curStratId];
  if (!s) { goPage('strategies'); return; }
  setHTML(document.getElementById('sd-title'), `<span class="cdot" style="display:inline-block;background:${s.color};margin-right:9px"></span>${esc(s.name)}`);
  document.getElementById('sd-sub').textContent = `Delta threshold ₹${fmt(s.threshold)}/lot · Peak-based drawdown · never resets`;
  const st = strategyStats(s);
  renderKPIs('kpi-sd', [
    { label: 'Net P&L', value: sig(st.net), valCls: st.net >= 0 ? 'kpi-pos' : 'kpi-neg', sub: st.count + ' trades', dot: s.color },
    { label: 'Total Taxes', value: inr(st.tax), valCls: 'kpi-neu' },
    { label: 'Max Drawdown', value: st.maxDD < 0 ? '−' + inr(Math.abs(st.maxDD)) : '—', valCls: st.maxDD < 0 ? 'kpi-neg' : 'kpi-neu', sub: 'From all-time peak' },
    { label: 'Delta Alerts', value: '×' + st.alerts, valCls: st.alerts > 0 ? 'kpi-warn' : 'kpi-neu', sub: '≥ ' + inr(s.threshold) + '/lot' },
  ]);

  const tb = document.getElementById('tbody-sd');
  setHTML(tb, !st.arr.length ? emptyRow(12) : st.arr.map((t, i) => {
    const d = st.dds[i], n = net(t);
    return `<tr class="${isAlert(d, s.threshold) ? 'tr-alert' : t.pnl < 0 ? 'tr-loss' : ''}">
      <td class="mono" style="text-align:center;color:#555">${i + 1}</td>
      <td class="mono">${esc(t.date)}</td>
      <td><span class="sym-tag">${esc(t.symbol || '—')}</span></td>
      <td class="mono">${t.lots}</td>
      <td class="${pc(t.pnl)}">${sig(t.pnl)}</td>
      <td class="mono">${inr(t.tax || 0)}</td>
      <td class="${pc(n)}">${sig(n)}</td>
      <td class="${pc(d.run)}">${sig(d.run)}</td>
      <td class="mono">${inr(d.peak)}</td>
      <td class="${pc(d.dd)}">${d.dd < 0 ? '−' + inr(Math.abs(d.dd)) : '—'}</td>
      <td>${ddCell(d, s.threshold)}</td>
      <td style="max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#555;font-size:12px">${esc(t.notes) || '—'}</td>
    </tr>`;
  }).join(''));

  killChart('sd');
  if (st.arr.length) {
    let cum = 0; const labels = [], data = [];
    st.arr.forEach(t => { cum += net(t); labels.push(t.date); data.push(cum); });
    charts['sd'] = new Chart(document.getElementById('ch-sd'), { type: 'line', data: { labels, datasets: [lineDS(data, s.color)] }, options: chartOpts() });
  }
}

// ── Portfolios page ──────────────────────────────────────────────────────────
function portfolioTrades(p) {
  const set = new Set(p.strategyIds || []);
  return trades.filter(t => set.has(t.strategyId)).sort((a, b) => a.date.localeCompare(b.date));
}

function renderPortfolios() {
  const el = document.getElementById('pf-cards');
  if (!portfolios.length) {
    setHTML(el, `<div class="card" style="grid-column:1/-1;text-align:center;padding:40px"><div style="color:#888;margin-bottom:14px">No portfolios yet. A portfolio bundles strategies together.</div><button class="btn-primary" onclick="openPortfolioModal()">Create a portfolio</button></div>`);
    return;
  }
  setHTML(el, portfolios.map(p => {
    const arr = portfolioTrades(p);
    const n = arr.reduce((s, t) => s + net(t), 0);
    const chips = (p.strategyIds || []).map(id => {
      const s = stratMap[id]; if (!s) return '';
      return `<span class="pf-chip"><span class="cdot" style="background:${s.color}"></span>${esc(s.name)}</span>`;
    }).join('');
    return `<div class="scard">
      <div class="scard-open" onclick="openPortfolio('${p.id}')"></div>
      <div class="scard-top">
        <div class="scard-name"><span>${esc(p.name)}</span></div>
        <div class="scard-acts">
          <button class="icon-btn" title="Edit" onclick="openPortfolioModal('${p.id}')">
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none"><path d="M9 1.5l2.5 2.5L4 11.5 1.5 12l.5-2.5L9 1.5z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/></svg>
          </button>
          <button class="icon-btn danger" title="Delete" onclick="deletePortfolio('${p.id}')">
            <svg width="13" height="13" viewBox="0 0 13 13" fill="none"><path d="M2.5 3.5h8M5 3.5V2.3h3v1.2M3.5 3.5l.5 7.5h5l.5-7.5" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </div>
      </div>
      <div class="scard-net ${pc(n)}">${sig(n)}</div>
      <div class="scard-meta">${arr.length} trade${arr.length !== 1 ? 's' : ''} · ${(p.strategyIds || []).length} strateg${(p.strategyIds || []).length !== 1 ? 'ies' : 'y'}</div>
      <div class="pf-chips">${chips || '<span style="color:#555;font-size:11px">no strategies</span>'}</div>
      <div class="switch-wrap">
        <label class="switch">
          <input type="checkbox" ${p.active ? 'checked' : ''} onchange="togglePortfolio('${p.id}',this.checked)">
          <span class="track"></span><span class="knob"></span>
        </label>
        <span class="switch-lbl ${p.active ? 'on' : ''}">${p.active ? 'Running' : 'Off'}</span>
      </div>
    </div>`;
  }).join(''));
}

function renderPortfolioDetail() {
  const p = portfolios.find(x => x.id === curPfId);
  if (!p) { goPage('portfolios'); return; }
  document.getElementById('pd-title').textContent = p.name;
  const arr = portfolioTrades(p);
  const n = arr.reduce((s, t) => s + net(t), 0);
  const gross = arr.reduce((s, t) => s + (t.pnl || 0), 0);
  const tax = arr.reduce((s, t) => s + (t.tax || 0), 0);
  document.getElementById('pd-sub').textContent = `${(p.strategyIds || []).length} strategies · ${p.active ? 'running' : 'not running'}`;
  renderKPIs('kpi-pd', [
    { label: 'Net P&L', value: sig(n), valCls: n >= 0 ? 'kpi-pos' : 'kpi-neg', sub: arr.length + ' trades' },
    { label: 'Gross P&L', value: sig(gross), valCls: gross >= 0 ? 'kpi-pos' : 'kpi-neg' },
    { label: 'Total Taxes', value: inr(tax), valCls: 'kpi-neu' },
    { label: 'Strategies', value: '' + (p.strategyIds || []).length, valCls: 'kpi-neu', sub: p.active ? 'Running' : 'Off' },
  ]);

  const tb = document.getElementById('tbody-pd');
  setHTML(tb, !(p.strategyIds || []).length ? emptyRow(6, 'No strategies in this portfolio') : (p.strategyIds || []).map(id => {
    const s = stratMap[id]; if (!s) return '';
    const st = strategyStats(s);
    return `<tr><td>${stratTag(s)}</td><td class="mono">${st.count}</td>
      <td class="${pc(st.net + st.tax)}">${sig(st.net + st.tax)}</td>
      <td class="mono">${inr(st.tax)}</td>
      <td class="${pc(st.net)}">${sig(st.net)}</td>
      <td class="${pc(st.maxDD)}">${st.maxDD < 0 ? '−' + inr(Math.abs(st.maxDD)) : '—'}</td></tr>`;
  }).join(''));

  killChart('pd');
  if (arr.length) {
    let cum = 0; const labels = [], data = [];
    arr.forEach(t => { cum += net(t); labels.push(t.date); data.push(cum); });
    const col = data[data.length - 1] >= 0 ? '#16a34a' : '#dc2626';
    charts['pd'] = new Chart(document.getElementById('ch-pd'), { type: 'line', data: { labels, datasets: [lineDS(data, col)] }, options: chartOpts() });
  }
}

// ── Adjustments page ─────────────────────────────────────────────────────────
function renderAdjustments() {
  const a = accountTotals();
  renderKPIs('kpi-adj', [
    { label: 'Account Net (actual)', value: sig(a.allTimeNet), valCls: a.allTimeNet >= 0 ? 'kpi-pos' : 'kpi-neg', sub: 'Reconciled' },
    { label: 'From Trades', value: sig(a.tradesNet), valCls: a.tradesNet >= 0 ? 'kpi-pos' : 'kpi-neg', sub: trades.length + ' trades' },
    { label: 'Total Adjustments', value: a.adjTotal === 0 ? '₹0' : sig(a.adjTotal), valCls: a.adjTotal === 0 ? 'kpi-neu' : a.adjTotal > 0 ? 'kpi-pos' : 'kpi-neg', sub: adjustments.length + ' records' },
    { label: 'Last Sync', value: adjustments.length ? adjustments[adjustments.length - 1].date : '—', valCls: 'kpi-neu' },
  ]);

  // Running account net after each adjustment (chronological)
  const ordered = [...adjustments].sort((x, y) => x.date.localeCompare(y.date));
  const tb = document.getElementById('tbody-adj');
  setHTML(tb, !ordered.length ? emptyRow(7, 'No adjustments yet — use Sync P&L to reconcile') : ordered.map((adj, i) => {
    const amt = adj.amount || 0;
    return `<tr><td class="mono" style="text-align:center;color:#555">${i + 1}</td>
      <td class="mono">${esc(adj.date)}</td>
      <td class="mono">${sig(adj.actualPnl || 0)}</td>
      <td class="adj-amt ${pc(amt)}">${sig(amt)}</td>
      <td class="mono">${sig(adj.actualPnl || 0)}</td>
      <td style="color:#888;font-size:12px">${esc(adj.note) || '—'}</td>
      <td><button class="del-btn" onclick="deleteAdjustment('${adj.id}')">×</button></td></tr>`;
  }).join(''));
}

// ── Real P&L vault ───────────────────────────────────────────────────────────
// Previous losses + month-wise interest, encrypted in the browser with the
// passcode (PBKDF2 → AES-GCM). Only ciphertext is stored, on users/{uid}.vault,
// so no other account can read it. The passcode itself is never stored.
// Forgetting the passcode means the vault can't be opened.
let vault = null;               // { key, salt, data:{losses:[],interest:[]} } while unlocked
let vaultTimer = null;
const VAULT_IDLE_MS = 5 * 60 * 1000;
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));

async function vaultKey(pass, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function vaultRecord() {
  const snap = await getDoc(doc(db, 'users', me.uid));
  return snap.exists() ? snap.data().vault || null : null;
}
async function vaultSave() {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vault.key, new TextEncoder().encode(JSON.stringify(vault.data)));
  await updateDoc(doc(db, 'users', me.uid), { vault: { v: 1, salt: b64(vault.salt), iv: b64(iv), ct: b64(ct) } });
}
function lockVault() {
  vault = null;
  clearTimeout(vaultTimer);
  if (curPage === 'realpnl') renderVault();
}
function touchVault() { clearTimeout(vaultTimer); vaultTimer = setTimeout(lockVault, VAULT_IDLE_MS); }
document.addEventListener('visibilitychange', () => { if (document.hidden && vault) lockVault(); });

const RP_LOCK_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
const RP_DEL_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
const rpMonth = m => new Date(m + '-01T00:00:00').toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
const rpDate = dt => new Date(dt + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

async function renderVault() {
  const body = document.getElementById('vault-body'), act = document.getElementById('vault-actions');
  if (!body) return;
  if (isRO()) { setHTML(act, ''); setHTML(body, `<div class="empty-cell">Real P&amp;L is private to each account.</div>`); return; }
  if (!vault) {
    if (document.getElementById('v-pass')) return;   // lock form already showing; don't wipe what's typed
    setHTML(act, '');
    const exists = !!(await vaultRecord().catch(() => null));
    setHTML(body, `<div class="rl-lock">
      <div class="rl-lock-ic" aria-hidden="true">${RP_LOCK_SVG}</div>
      <div class="rl-lock-t">${exists ? 'Real P&amp;L is locked' : 'Set a passcode'}</div>
      <p class="rl-lock-s">${exists ? 'Enter your passcode to see it' : 'Only you will see Real P&amp;L. The passcode is not stored anywhere, so if you forget it this data cannot be recovered.'}</p>
      <label class="rl-lbl" for="v-pass">Passcode</label>
      <input class="rl-in" type="password" id="v-pass" autocomplete="new-password" name="tj-vault-pass" data-lpignore="true" data-1p-ignore onkeydown="if(event.key==='Enter')unlockVault()">
      ${exists ? '' : `<label class="rl-lbl" for="v-pass2">Confirm passcode</label><input class="rl-in" type="password" id="v-pass2" autocomplete="new-password" name="tj-vault-pass2" data-lpignore="true" data-1p-ignore onkeydown="if(event.key==='Enter')unlockVault()">`}
      <div id="v-err" class="rl-err" role="alert"></div>
      <button class="rl-btn" onclick="unlockVault()">${exists ? 'Unlock' : 'Set passcode'}</button>
    </div>`);
    setTimeout(() => { ['v-pass', 'v-pass2'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; }); document.getElementById('v-pass')?.focus(); }, 300);
    return;
  }
  touchVault();
  const d = vault.data, a = accountTotals();
  const lossTotal = d.losses.reduce((x, l) => x + l.amount, 0);
  const intTotal = d.interest.reduce((x, i) => x + i.amount, 0);
  const real = a.allTimeNet - lossTotal - intTotal;
  setHTML(act, `<button class="btn-ghost" onclick="changeVaultPass()">Change passcode</button><button class="btn-ghost rl-lockbtn" onclick="lockVaultNow()">${RP_LOCK_SVG}Lock</button>`);

  // month-wise: journal net (trades + adjustments) minus that month's interest
  const months = {};
  const bump = (m, k, v) => { months[m] = months[m] || { j: 0, i: 0 }; months[m][k] += v; };
  trades.forEach(t => bump(t.date.slice(0, 7), 'j', net(t)));
  adjustments.forEach(x => bump(x.date.slice(0, 7), 'j', x.amount || 0));
  d.interest.forEach(i => bump(i.month, 'i', i.amount));
  let cum = -lossTotal;
  const rows = Object.keys(months).sort().map(m => {
    const r = months[m], realM = r.j - r.i; cum += realM;
    return `<tr><td>${esc(rpMonth(m))}</td><td class="${pc(r.j)}">${sig(r.j)}</td>
      <td class="vneu">${r.i ? '−' + inr(r.i) : '—'}</td><td class="${pc(realM)}">${sig(realM)}</td><td class="${pc(cum)}">${sig(cum)}</td></tr>`;
  }).reverse();

  // where the journal profit went: losses, interest, and what is left
  const kept = Math.max(real, 0), whole = lossTotal + intTotal + kept;
  const seg = (v, cls) => v > 0 ? `<span class="${cls}" style="flex:${v}"></span>` : '';
  const share = a.allTimeNet > 0 ? Math.round(Math.min(lossTotal + intTotal, a.allTimeNet) / a.allTimeNet * 100) : null;
  const list = (items, key, fmtWhen, kind, empty) => items.length
    ? [...items].sort((x, y) => y[key].localeCompare(x[key])).map(it => `<li class="rl-row">
        <div class="rl-row-l"><div class="rl-row-t">${esc(fmtWhen(it[key]))}</div>${it.note ? `<div class="rl-row-n">${esc(it.note)}</div>` : ''}</div>
        <div class="rl-row-v">−${inr(it.amount)}</div>
        <button class="rl-del" aria-label="Delete entry" onclick="vaultDel('${kind}','${it.id}')">${RP_DEL_SVG}</button></li>`).join('')
    : `<li class="rl-empty">${empty}</li>`;

  setHTML(body, `<section class="rl-stmt" aria-label="Real P&amp;L statement">
      <div class="rl-stmt-l">
        <div class="rl-cap">Real P&amp;L</div>
        <div class="rl-big ${real >= 0 ? 'vpos' : 'vneg'}">${sig(real)}</div>
        <div class="rl-cap2">${share === null ? 'Journal net after previous losses and interest' : `${share}% of journal profit went to losses and interest`}</div>
        ${whole > 0 ? `<div class="rl-bar" role="img" aria-label="Losses, interest and what is left">${seg(lossTotal, 'rl-b-loss')}${seg(intTotal, 'rl-b-int')}${seg(kept, 'rl-b-kept')}</div>
        <div class="rl-key">${lossTotal ? '<span><i class="rl-b-loss"></i>Losses</span>' : ''}${intTotal ? '<span><i class="rl-b-int"></i>Interest</span>' : ''}${kept ? '<span><i class="rl-b-kept"></i>Kept</span>' : ''}</div>` : ''}
      </div>
      <dl class="rl-recon">
        <div><dt>Journal net<small>Trades after taxes and adjustments</small></dt><dd class="${pc(a.allTimeNet)}">${sig(a.allTimeNet)}</dd></div>
        <div><dt>Previous losses<small>${d.losses.length} ${d.losses.length === 1 ? 'entry' : 'entries'}</small></dt><dd class="vneu">${lossTotal ? '−' + inr(lossTotal) : inr(0)}</dd></div>
        <div><dt>Interest paid<small>${d.interest.length} ${d.interest.length === 1 ? 'month' : 'months'}</small></dt><dd class="vneu">${intTotal ? '−' + inr(intTotal) : inr(0)}</dd></div>
        <div class="rl-total"><dt>Real P&amp;L</dt><dd class="${pc(real)}">${sig(real)}</dd></div>
      </dl>
    </section>
    <div class="rl-grid">
      <section class="rl-group rl-months">
        <div class="rl-gh"><h3>By month</h3><span class="rl-gh-n">Running total starts at −${inr(lossTotal)}</span></div>
        <div class="rl-tbl"><table><thead><tr><th>Month</th><th>Journal net</th><th>Interest</th><th>Real net</th><th>Running</th></tr></thead>
        <tbody>${rows.join('') || emptyRow(5, 'No trades yet')}</tbody></table></div>
      </section>
      <div class="rl-side">
        <section class="rl-group">
          <div class="rl-gh"><h3>Interest paid</h3><button class="rl-add" onclick="vaultAdd('interest')">Add</button></div>
          <ul class="rl-list">${list(d.interest, 'month', rpMonth, 'interest', 'No interest added')}</ul>
        </section>
        <section class="rl-group">
          <div class="rl-gh"><h3>Previous losses</h3><button class="rl-add" onclick="vaultAdd('losses')">Add</button></div>
          <ul class="rl-list">${list(d.losses, 'date', rpDate, 'losses', 'No previous losses added')}</ul>
        </section>
      </div>
    </div>`);
}

window.unlockVault = async function () {
  const pass = document.getElementById('v-pass').value, err = document.getElementById('v-err');
  const confirmEl = document.getElementById('v-pass2');
  if (pass.length < 4) { err.textContent = 'Use at least 4 characters'; return; }
  try {
    const rec = await vaultRecord();
    if (!rec) {
      if (!confirmEl || confirmEl.value !== pass) { err.textContent = 'Passcodes do not match'; return; }
      const salt = crypto.getRandomValues(new Uint8Array(16));
      vault = { key: await vaultKey(pass, salt), salt, data: { losses: [], interest: [] } };
      await vaultSave();
    } else {
      const salt = unb64(rec.salt), key = await vaultKey(pass, salt);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.iv) }, key, unb64(rec.ct));
      vault = { key, salt, data: JSON.parse(new TextDecoder().decode(plain)) };
    }
    renderVault();
  } catch (e) {
    vault = null;
    err.textContent = e && e.name === 'OperationError' ? 'Wrong passcode' : 'Could not open: ' + (e.message || e);
  }
};
window.lockVaultNow = () => lockVault();

window.vaultAdd = function (kind) {
  if (!vault) return;
  const isInt = kind === 'interest';
  openModal(isInt ? 'Add interest' : 'Add previous loss', `
    <div class="mrow">
      <div class="mf"><label>${isInt ? 'Month' : 'Date'}</label><input type="${isInt ? 'month' : 'date'}" id="v-when" value="${isInt ? today().slice(0, 7) : today()}"></div>
      <div class="mf"><label>Amount (₹)</label><input type="number" id="v-amt" min="0" step="0.01" placeholder="e.g. 2500"></div>
    </div>
    <div class="mf"><label>Note <em>(optional)</em></label><input type="text" id="v-note"></div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="vaultSaveEntry('${kind}')">Save</button>`);
};
window.vaultSaveEntry = async function (kind) {
  const when = document.getElementById('v-when').value, amount = Math.abs(parseFloat(document.getElementById('v-amt').value));
  if (!when || !amount) { showToast('Enter a date and an amount'); return; }
  const note = document.getElementById('v-note').value.trim();
  const id = Date.now().toString(36);
  vault.data[kind].push(kind === 'interest' ? { id, month: when, amount, note } : { id, date: when, amount, note });
  try { await vaultSave(); closeModal(); renderVault(); }
  catch (e) { vault.data[kind] = vault.data[kind].filter(x => x.id !== id); showToast('Save failed: ' + (e.message || e)); }
};
window.vaultDel = async function (kind, id) {
  if (!vault || !confirm('Delete this entry?')) return;
  const before = vault.data[kind];
  vault.data[kind] = before.filter(x => x.id !== id);
  try { await vaultSave(); renderVault(); }
  catch (e) { vault.data[kind] = before; showToast('Delete failed: ' + (e.message || e)); }
};
window.changeVaultPass = function () {
  if (!vault) return;
  openModal('Change passcode', `
    <div class="mf"><label>New passcode</label><input type="password" id="v-np1" autocomplete="new-password" data-lpignore="true" data-1p-ignore></div>
    <div class="mf"><label>Confirm new passcode</label><input type="password" id="v-np2" autocomplete="new-password" data-lpignore="true" data-1p-ignore></div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="saveVaultPass()">Change</button>`);
};
window.saveVaultPass = async function () {
  const p1 = document.getElementById('v-np1').value, p2 = document.getElementById('v-np2').value;
  if (p1.length < 4) { showToast('Use at least 4 characters'); return; }
  if (p1 !== p2) { showToast('Passcodes do not match'); return; }
  const old = { key: vault.key, salt: vault.salt };
  vault.salt = crypto.getRandomValues(new Uint8Array(16));
  vault.key = await vaultKey(p1, vault.salt);
  try { await vaultSave(); closeModal(); showToast('Passcode changed'); }
  catch (e) { Object.assign(vault, old); showToast('Change failed: ' + (e.message || e)); }
};

// ── Charts ─────────────────────────────────────────────────────────────────
function killChart(id) { if (charts[id]) { charts[id].destroy(); delete charts[id]; } }
function lineDS(data, color) {
  return { data, borderColor: color, backgroundColor: color + '22', fill: true, pointRadius: 3, pointBackgroundColor: color, pointBorderColor: 'transparent', tension: .4, borderWidth: 2.5 };
}
function chartOpts(extra = {}) {
  return {
    plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ' ' + sig(c.parsed.y ?? 0) } }, ...extra.plugins },
    scales: {
      x: { grid: { color: 'rgba(237,237,237,.06)', lineWidth: 1 }, ticks: { font: { size: 10, family: "'IBM Plex Mono',monospace" }, color: '#85858b', maxTicksLimit: 7 } },
      y: { grid: { color: 'rgba(237,237,237,.06)', lineWidth: 1 }, ticks: { font: { size: 10, family: "'IBM Plex Mono',monospace" }, color: '#85858b', callback: v => (v < 0 ? '−' : '') + '₹' + Math.abs(v).toLocaleString('en-IN') } }
    },
    animation: { duration: 400 }, responsive: true, maintainAspectRatio: false, ...extra
  };
}

function renderCharts() {
  const sorted = [...trades].sort((a, b) => a.date.localeCompare(b.date));
  killChart('cc');
  if (sorted.length) {
    let cum = 0; const labels = [], data = [];
    sorted.forEach(t => { cum += net(t); labels.push(t.date); data.push(cum); });
    const col = data[data.length - 1] >= 0 ? '#16a34a' : '#dc2626';
    charts['cc'] = new Chart(document.getElementById('ch-combined'), { type: 'line', data: { labels, datasets: [lineDS(data, col)] }, options: chartOpts() });
  }

  // P&L by strategy (multi-line, shared date axis)
  killChart('bs');
  const allDates = [...new Set(trades.map(t => t.date))].sort();
  if (allDates.length) {
    const dsets = Object.values(stratMap).map(s => {
      const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
      if (!arr.length) return null;
      const byDate = {}; let cum = 0;
      arr.forEach(t => { cum += net(t); byDate[t.date] = cum; });
      let last = 0; const data = allDates.map(d => { if (byDate[d] !== undefined) last = byDate[d]; return arr[0].date <= d ? last : null; });
      return { ...lineDS(data, s.color), label: s.name, fill: false, spanGaps: true, pointRadius: 0, borderWidth: 2 };
    }).filter(Boolean);
    if (dsets.length) charts['bs'] = new Chart(document.getElementById('ch-bystrat'), { type: 'line', data: { labels: allDates, datasets: dsets }, options: chartOpts({ plugins: { legend: { display: true, labels: { font: { size: 11 }, color: '#a3a3a3', boxWidth: 10 } } } }) });
  }

  // By symbol bar
  killChart('cs');
  const smap = {};
  trades.forEach(t => { const s = t.symbol || 'OTHER'; smap[s] = (smap[s] || 0) + net(t); });
  const se = Object.entries(smap).sort((a, b) => a[1] - b[1]);
  if (se.length) {
    charts['cs'] = new Chart(document.getElementById('ch-sym'), {
      type: 'bar',
      data: { labels: se.map(e => e[0]), datasets: [{ data: se.map(e => e[1]), backgroundColor: se.map(e => e[1] >= 0 ? 'rgba(22,163,74,.15)' : 'rgba(220,38,38,.15)'), borderColor: se.map(e => e[1] >= 0 ? '#16a34a' : '#dc2626'), borderWidth: 1.5, borderRadius: 6 }] },
      options: chartOpts()
    });
  }

  // DD timeline per strategy
  killChart('cd');
  if (allDates.length) {
    const dd = ddMapAll();
    const dsets = Object.values(stratMap).map(s => {
      const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
      if (!arr.length) return null;
      const byDate = {};
      arr.forEach(t => { byDate[t.date] = (dd[t.id] || {}).dd ?? 0; });
      const data = allDates.map(d => byDate[d] !== undefined ? byDate[d] : null);
      return { ...lineDS(data, s.color), label: s.name, fill: false, spanGaps: true, pointRadius: 0, borderWidth: 2 };
    }).filter(Boolean);
    if (dsets.length) charts['cd'] = new Chart(document.getElementById('ch-dd'), { type: 'line', data: { labels: allDates, datasets: dsets }, options: chartOpts({ plugins: { legend: { display: true, labels: { font: { size: 11 }, color: '#a3a3a3', boxWidth: 10 } } } }) });
  }
}

// ── Render dispatch ──────────────────────────────────────────────────────────
function renderAll() {
  buildStratMap();
  buildDates();
  renderDashboard();
  renderAllTrades();
  renderStrategies();
  renderPortfolios();
  renderAdjustments();
  if (curPage === 'strategy-detail') renderStrategyDetail();
  if (curPage === 'portfolio-detail') renderPortfolioDetail();
  if (curPage === 'charts') renderCharts();
  if (curPage === 'reports') renderReports();
  if (curPage === 'realpnl') renderVault();
}

// ── Navigation ───────────────────────────────────────────────────────────────
function goPage(name) {
  curPage = name;
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  const navName = (name === 'strategy-detail') ? 'strategies' : (name === 'portfolio-detail') ? 'portfolios' : name;
  document.querySelectorAll('.sb-item,.bn').forEach(el => el.classList.toggle('active', el.dataset.page === navName));
  const pg = document.getElementById('page-' + name);
  if (pg) pg.classList.add('active');
  if (name === 'charts') setTimeout(renderCharts, 60);
  if (name === 'strategy-detail') renderStrategyDetail();
  if (name === 'portfolio-detail') renderPortfolioDetail();
  if (name === 'accounts') renderAccounts();
  if (name === 'reports') renderReports();
  if (name === 'realpnl') renderVault(); else lockVault();
  closeDrawer();
  document.getElementById('content').scrollTop = 0;
}
window.openStrategy = function (id) { curStratId = id; goPage('strategy-detail'); };
window.openPortfolio = function (id) { curPfId = id; goPage('portfolio-detail'); };

// ── Drawer ───────────────────────────────────────────────────────────────────
window.openDrawer = function () { document.getElementById('sidebar').classList.add('open'); document.getElementById('drawer-bd').classList.add('show'); };
function closeDrawer() { document.getElementById('sidebar').classList.remove('open'); document.getElementById('drawer-bd').classList.remove('show'); }

// ── Generic modal ────────────────────────────────────────────────────────────
function openModal(title, bodyHTML, footHTML) {
  document.getElementById('modal-title-text').textContent = title;
  setHTML(document.getElementById('modal-body'), bodyHTML);
  setHTML(document.getElementById('modal-foot'), footHTML);
  document.getElementById('modal').classList.add('open');
  document.getElementById('modal-bd').classList.add('show');
}
function closeModal() { document.getElementById('modal').classList.remove('open'); document.getElementById('modal-bd').classList.remove('show'); }
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeModal(); closeDrawer(); } });

const today = () => new Date().toISOString().split('T')[0];

// ── Add Trade modal ──────────────────────────────────────────────────────────
// Fast logging: picks the next strategy not yet logged for the date, prefills symbol + lots from
// that strategy's last trade, warns on duplicates. Enter = add, Shift+Enter = add & log next.
const SYMBOLS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX', 'OTHER'];
const isDesktop = () => window.matchMedia('(hover:hover) and (pointer:fine)').matches;
const loggedOn = (date, sid) => trades.some(t => t.date === date && t.strategyId === sid);
function lastTradeOf(sid) {
  return trades.filter(t => t.strategyId === sid).sort((a, b) => b.date.localeCompare(a.date))[0] || null;
}
// Strategies in running portfolios come first; falls back to the first running one when all are logged
function nextStrategyFor(date, after) {
  const running = new Set(portfolios.filter(p => p.active).flatMap(p => p.strategyIds || []));
  const all = realStrategies();
  const pool = all.filter(s => running.has(s.id));
  const opts = pool.length ? pool : all;
  const start = after ? opts.findIndex(s => s.id === after) + 1 : 0;
  const order = opts.slice(start).concat(opts.slice(0, start));
  return (order.find(s => s.id !== after && !loggedOn(date, s.id)) || opts[0] || {}).id;
}
// Trading week: NIFTY on Mon/Tue, SENSEX on Wed/Thu; no trades Fri–Sun
const SYMBOL_BY_DAY = { 1: 'NIFTY', 2: 'NIFTY', 3: 'SENSEX', 4: 'SENSEX' };
const weekday = d => new Date(d + 'T00:00:00').getDay();
// Default log date: today on Mon–Thu, otherwise the most recent Thursday
function tradeDay() {
  const d = new Date(today() + 'T00:00:00');
  while (!SYMBOL_BY_DAY[d.getDay()]) d.setDate(d.getDate() - 1);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function syncTradeForm() {
  const sid = document.getElementById('f-strat').value;
  const date = document.getElementById('f-date').value;
  const last = lastTradeOf(sid);
  if (last) document.getElementById('f-lots').value = last.lots;
  const sym = SYMBOL_BY_DAY[weekday(date)] || (last && last.symbol);
  if (SYMBOLS.includes(sym)) document.getElementById('f-symbol').value = sym;
  const dup = document.getElementById('f-dup');
  if (dup) dup.textContent = loggedOn(date, sid) ? 'Already logged for this date — adding will create a second row.' : '';
}
window.syncTradeForm = syncTradeForm;

window.openTradeModal = function (opt = {}) {
  const opts = realStrategies();
  if (!opts.length) {
    openModal('Add Trade', `<div style="color:#888;font-size:14px;line-height:1.6">You need at least one strategy before adding a trade.</div>`,
      `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="closeModal();goPage('strategies');openStrategyModal()">Create Strategy</button>`);
    return;
  }
  const date = opt.date || tradeDay();
  const pick = nextStrategyFor(date, opt.after);
  openModal('New Trade', `
    <div class="mrow">
      <div class="mf"><label>Date</label><input type="date" id="f-date" value="${esc(date)}" onchange="syncTradeForm()"></div>
      <div class="mf"><label>Strategy</label><select id="f-strat" onchange="syncTradeForm()">${opts.map(s => `<option value="${s.id}"${s.id === pick ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
    </div>
    <div class="mrow">
      <div class="mf"><label>Symbol</label><select id="f-symbol">${SYMBOLS.map(x => `<option>${x}</option>`).join('')}</select></div>
      <div class="mf"><label>Lots</label><input type="number" id="f-lots" placeholder="e.g. 2" min="0.1" step="0.1"></div>
    </div>
    <div class="mrow">
      <div class="mf"><label>Gross P&L (₹)</label><input type="number" id="f-pnl" placeholder="e.g. −1500"></div>
      <div class="mf"><label>Taxes (₹)</label><input type="number" id="f-tax" placeholder="e.g. 68" min="0"></div>
    </div>
    <div class="mf"><label>Notes <em>(optional)</em></label><input type="text" id="f-notes" placeholder="anything…"></div>
    <div class="f-dup" id="f-dup"></div>
    <div class="f-keys desk-only"><kbd class="kb">Enter</kbd> add · <kbd class="kb">Shift</kbd>+<kbd class="kb">Enter</kbd> add &amp; log next · <kbd class="kb">Esc</kbd> close</div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-ghost desk-only" onclick="addTrade(true)">Add &amp; next</button><button class="btn-primary" onclick="addTrade()">Add Trade</button>`);
  syncTradeForm();
  const body = document.getElementById('modal-body');
  body.onkeydown = e => {
    if (e.key !== 'Enter' || e.target.tagName === 'SELECT' && !e.shiftKey) return;
    e.preventDefault();
    addTrade(e.shiftKey);
  };
  if (isDesktop()) setTimeout(() => document.getElementById('f-pnl')?.focus(), 60);
};

window.addTrade = async function (next) {
  const date = document.getElementById('f-date').value;
  const strategyId = document.getElementById('f-strat').value;
  const symbol = document.getElementById('f-symbol').value;
  const lots = parseFloat(document.getElementById('f-lots').value);
  const pnl = parseFloat(document.getElementById('f-pnl').value);
  const tax = parseFloat(document.getElementById('f-tax').value) || 0;
  const notes = document.getElementById('f-notes').value.trim();
  if (!date) return showToast('Enter a date');
  if (!strategyId) return showToast('Pick a strategy');
  if (!lots || lots <= 0) return showToast('Enter valid lots');
  if (isNaN(pnl)) return showToast('Enter P&L');
  if (roGuard()) return;
  setSyncState('syncing');
  try {
    await addDoc(collection(db, 'trades'), { date, strategyId, symbol, lots, pnl, tax, notes, ownerId: me.uid });
    showToast('Trade added ✓');
    if (next === true) openTradeModal({ date, after: strategyId });
    else closeModal();
  }
  catch (e) { setSyncState('error'); showToast('Error — check connection'); console.error(e); }
};

// ── Keyboard shortcuts (desktop) ─────────────────────────────────────────────
const PAGE_KEYS = { d: 'dashboard', t: 'all', s: 'strategies', p: 'portfolios', a: 'adjustments', c: 'charts', r: 'reports', u: 'accounts' };
function showShortcuts() {
  const row = (k, label) => `<div class="kb-row"><span>${label}</span><span>${k.map(x => `<kbd class="kb">${x}</kbd>`).join(' ')}</span></div>`;
  openModal('Keyboard shortcuts', `<div class="kb-list">
    ${row(['N'], 'New trade')}
    ${row(['Enter'], 'Add trade (in the form)')}
    ${row(['Shift', 'Enter'], 'Add & log the next strategy')}
    ${row(['D'], 'Dashboard')}${row(['T'], 'All trades')}${row(['S'], 'Strategies')}${row(['P'], 'Portfolios')}
    ${row(['A'], 'Adjustments')}${row(['C'], 'Charts')}${row(['R'], 'Reports')}${row(['U'], 'Accounts (admins)')}
    ${row(['1'], 'P&L range 1M (dashboard)')}${row(['3'], 'P&L range 3M')}${row(['0'], 'P&L range All')}
    ${row(['?'], 'This list')}${row(['Esc'], 'Close')}</div>`,
    `<button class="btn-primary" onclick="closeModal()">Got it</button>`);
}
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  const t = e.target;
  if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  if (document.getElementById('modal').classList.contains('open')) return;
  if (!me || document.getElementById('app').classList.contains('hidden')) return;
  const k = e.key.toLowerCase();
  if (k === 'n') { e.preventDefault(); openTradeModal(); }
  else if (e.key === '?') { e.preventDefault(); showShortcuts(); }
  else if (PAGE_KEYS[k]) {
    const btn = document.querySelector(`.sb-item[data-page="${PAGE_KEYS[k]}"]`);
    if (btn && btn.style.display !== 'none') { e.preventDefault(); goPage(PAGE_KEYS[k]); }
  }
  else if (curPage === 'dashboard' && { '1': 30, '3': 90, '0': 0 }[e.key] !== undefined) { e.preventDefault(); window.dxRange({ '1': 30, '3': 90, '0': 0 }[e.key]); }
});

// ── Quick-log helper (no UI; used for automated daily logging) ──────────────
// tjStatus(date)  → today's rows per strategy + latest DD/lot per strategy
// tjQuickLog([{date, strategy, symbol, lots, pnl, tax, notes}])
//   strategy = strategy name (e.g. '200% Strategy'); skips any date+strategy already logged
function latestDDByStrategy() {
  const out = {};
  realStrategies().forEach(s => {
    const arr = trades.filter(t => keyOf(t) === s.id).sort((a, b) => a.date.localeCompare(b.date));
    const dds = computeDD(arr);
    const last = dds[dds.length - 1];
    out[s.name] = arr.length ? {
      lastDate: arr[arr.length - 1].date,
      dd: last ? Math.round(last.dd * 100) / 100 : 0,
      ddPerLot: last ? Math.round(last.ddpl * 100) / 100 : 0,
    } : null;
  });
  return out;
}
window.tjStatus = function (date) {
  const d = date || today();
  const rows = {};
  realStrategies().forEach(s => {
    rows[s.name] = trades.filter(t => t.date === d && t.strategyId === s.id)
      .map(t => ({ id: t.id, symbol: t.symbol, lots: t.lots, pnl: t.pnl, tax: t.tax || 0 }));
  });
  return { ready: appReady, date: d, tradeCount: trades.length, logged: rows, latest: latestDDByStrategy(), delta: window.tjDeltaInfo() };
};
// tjReconcile(from, to, rows, apply) — makes a date range match a broker's day-by-day record.
// rows: [{date, strategy (name), symbol, lots, pnl, tax}]. Within [from, to] and only for the named
// strategies, journal trades with no exact match (date, strategy, symbol, pnl, tax) are deleted and
// missing rows added, in one batch. apply=false returns the plan without writing.
window.tjReconcile = async function (from, to, rows, apply) {
  if (!me) return { ok: false, error: 'not signed in' };
  if (isRO()) return { ok: false, error: 'read-only (viewing another account)' };
  const byName = {};
  realStrategies().forEach(s => { byName[s.name.trim().toLowerCase()] = s; });
  const target = [];
  for (const r of rows || []) {
    const s = byName[String(r.strategy || '').trim().toLowerCase()];
    if (!s) return { ok: false, error: 'unknown strategy: ' + r.strategy };
    target.push({ date: r.date, strategyId: s.id, symbol: r.symbol, lots: +r.lots, pnl: +r.pnl, tax: +r.tax || 0 });
  }
  const sids = new Set(target.map(t => t.strategyId));
  const same = (a, b) => a.date === b.date && a.strategyId === b.strategyId && a.symbol === b.symbol
    && Math.abs((a.pnl || 0) - b.pnl) < 0.005 && Math.abs((a.tax || 0) - b.tax) < 0.005;
  const inRange = trades.filter(t => sids.has(t.strategyId) && t.date >= from && t.date <= to);
  const used = new Set();
  const keep = [], del = [];
  inRange.forEach(t => {
    const i = target.findIndex((x, k) => !used.has(k) && same(t, x));
    if (i >= 0) { used.add(i); keep.push(t); } else del.push(t);
  });
  const add = target.filter((_, k) => !used.has(k));
  const plan = { keep: keep.length, delete: del.length, add: add.length,
    netBefore: Math.round(inRange.reduce((a, t) => a + net(t), 0) * 100) / 100,
    netAfter: Math.round(target.reduce((a, t) => a + t.pnl - t.tax, 0) * 100) / 100 };
  if (!apply) return { ok: true, dryRun: true, ...plan };
  const batch = writeBatch(db);
  del.forEach(t => batch.delete(doc(db, 'trades', t.id)));
  add.forEach(t => batch.set(doc(collection(db, 'trades')), { ...t, notes: '', ownerId: me.uid }));
  setSyncState('syncing');
  try { await batch.commit(); showToast(`Reconciled: ${del.length} removed, ${add.length} added`); }
  catch (err) { setSyncState('error'); console.error(err); return { ok: false, error: String(err) }; }
  return { ok: true, ...plan };
};
window.tjQuickLog = async function (entries) {
  if (!me) return { ok: false, error: 'not signed in' };
  if (isRO()) return { ok: false, error: 'read-only (viewing another account)' };
  const byName = {};
  realStrategies().forEach(s => { byName[s.name.trim().toLowerCase()] = s; });
  const added = [], skipped = [], errors = [];
  const batch = writeBatch(db);
  (entries || []).forEach((e, i) => {
    const s = byName[String(e.strategy || '').trim().toLowerCase()];
    const date = e.date || today();
    const lots = parseFloat(e.lots), pnl = parseFloat(e.pnl), tax = parseFloat(e.tax) || 0;
    if (!s) return errors.push({ i, error: 'unknown strategy: ' + e.strategy });
    if (!lots || lots <= 0 || isNaN(pnl)) return errors.push({ i, error: 'invalid lots/pnl' });
    if (trades.some(t => t.date === date && t.strategyId === s.id)) return skipped.push({ date, strategy: s.name });
    batch.set(doc(collection(db, 'trades')), {
      date, strategyId: s.id, symbol: e.symbol || 'OTHER', lots, pnl, tax, notes: (e.notes || '').trim(), ownerId: me.uid,
    });
    added.push({ date, strategy: s.name, pnl, tax });
  });
  if (errors.length) return { ok: false, added: [], skipped, errors };
  if (added.length) {
    setSyncState('syncing');
    try { await batch.commit(); showToast(added.length + ' trade' + (added.length > 1 ? 's' : '') + ' added ✓'); }
    catch (err) { setSyncState('error'); console.error(err); return { ok: false, error: String(err) }; }
  }
  return { ok: true, added, skipped };
};

window.deleteTrade = async function (id) {
  if (roGuard()) return;
  if (!confirm('Delete this trade?')) return;
  setSyncState('syncing');
  try { await deleteDoc(doc(db, 'trades', id)); showToast('Trade removed'); }
  catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};

// ── Strategy modal ───────────────────────────────────────────────────────────
let pickedColor = PALETTE[0];
window.openStrategyModal = function (id) {
  const editing = id ? strategies.find(s => s.id === id) : null;
  pickedColor = editing ? editing.color : PALETTE[strategies.length % PALETTE.length];
  openModal(editing ? 'Edit Strategy' : 'New Strategy', `
    <div class="mf"><label>Name</label><input type="text" id="s-name" placeholder="e.g. 200% Strategy" value="${editing ? esc(editing.name) : ''}"></div>
    <div class="mf"><label>Delta threshold / step (₹ per lot)</label><input type="number" id="s-thr" min="1" step="100" value="${editing ? editing.threshold : DEFAULT_THRESHOLD}"></div>
    <div class="mrow">
      <div class="mf"><label>Base delta <em>(optional)</em></label><input type="number" id="s-dbase" min="0" step="1" placeholder="e.g. 15" value="${editing && editing.deltaBase != null ? editing.deltaBase : ''}"></div>
      <div class="mf"><label>Cap delta</label><input type="number" id="s-dcap" min="0" step="1" placeholder="e.g. 20" value="${editing && editing.deltaCap != null ? editing.deltaCap : ''}"></div>
    </div>
    <div class="mf"><label>Delta set in AlgoTest <em>(optional)</em></label><input type="number" id="s-dset" min="0" step="1" placeholder="e.g. 17" value="${editing && editing.deltaSet != null ? editing.deltaSet : ''}"></div>
    <div class="mf"><label>Colour</label><div class="color-row" id="s-colors">${PALETTE.map(c => `<div class="color-sw${c === pickedColor ? ' sel' : ''}" style="background:${c}" onclick="pickColor('${c}')"></div>`).join('')}</div></div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="saveStrategy(${editing ? `'${id}'` : 'null'})">${editing ? 'Save' : 'Create'}</button>`);
};
window.pickColor = function (c) {
  pickedColor = c;
  document.querySelectorAll('#s-colors .color-sw').forEach(el => el.classList.toggle('sel', el.style.background === c || rgbHex(el.style.background) === c));
};
function rgbHex(rgb) { const m = rgb.match(/\d+/g); if (!m) return rgb; return '#' + m.slice(0, 3).map(x => (+x).toString(16).padStart(2, '0')).join(''); }

window.saveStrategy = async function (id) {
  if (roGuard()) return;
  const name = document.getElementById('s-name').value.trim();
  const threshold = parseFloat(document.getElementById('s-thr').value);
  if (!name) return showToast('Enter a name');
  if (!threshold || threshold < 1) return showToast('Enter a valid threshold');
  const numOrNull = elId => { const v = document.getElementById(elId).value.trim(); return v === '' ? null : parseFloat(v); };
  const deltaBase = numOrNull('s-dbase'), deltaCap = numOrNull('s-dcap'), deltaSet = numOrNull('s-dset');
  if ((deltaBase == null) !== (deltaCap == null)) return showToast('Enter both base and cap delta');
  if (deltaBase != null && deltaCap < deltaBase) return showToast('Cap must be ≥ base');
  const prev = id ? strategies.find(x => x.id === id) : null;
  const extra = { deltaBase, deltaCap, deltaSet };
  if (deltaSet != null && (!prev || prev.deltaSet !== deltaSet)) extra.deltaSetOn = today();
  setSyncState('syncing');
  try {
    if (id) await updateDoc(doc(db, 'strategies', id), { name, threshold, color: pickedColor, ...extra });
    else await addDoc(collection(db, 'strategies'), { name, threshold, color: pickedColor, ...extra, createdAt: Date.now(), ownerId: me.uid });
    closeModal(); showToast(id ? 'Strategy saved ✓' : 'Strategy created ✓');
  } catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};

window.deleteStrategy = async function (id) {
  if (roGuard()) return;
  const used = trades.filter(t => t.strategyId === id).length;
  const inPf = portfolios.filter(p => (p.strategyIds || []).includes(id)).length;
  let msg = 'Delete this strategy?';
  if (used) msg += `\n\n${used} trade(s) use it — they will become Unassigned (not deleted).`;
  if (inPf) msg += `\n${inPf} portfolio(s) reference it.`;
  if (!confirm(msg)) return;
  setSyncState('syncing');
  try {
    await deleteDoc(doc(db, 'strategies', id));
    // strip from portfolios
    await Promise.all(portfolios.filter(p => (p.strategyIds || []).includes(id))
      .map(p => updateDoc(doc(db, 'portfolios', p.id), { strategyIds: p.strategyIds.filter(x => x !== id) })));
    showToast('Strategy deleted');
  } catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};

// ── Portfolio modal ──────────────────────────────────────────────────────────
let pickedStrats = new Set();
window.openPortfolioModal = function (id) {
  const editing = id ? portfolios.find(p => p.id === id) : null;
  pickedStrats = new Set(editing ? (editing.strategyIds || []) : []);
  const opts = realStrategies();
  const list = opts.length ? opts.map(s => `
    <div class="ms-item${pickedStrats.has(s.id) ? ' sel' : ''}" data-id="${s.id}" onclick="toggleStrat('${s.id}')">
      <span class="ms-check"><svg width="11" height="11" viewBox="0 0 11 11" fill="none"><polyline points="2,6 4.5,8.5 9,2.5" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span class="cdot" style="background:${s.color}"></span>
      <span class="ms-name">${esc(s.name)}</span>
    </div>`).join('') : `<div class="ms-empty">No strategies yet — create one first.</div>`;
  openModal(editing ? 'Edit Portfolio' : 'New Portfolio', `
    <div class="mf"><label>Portfolio name</label><input type="text" id="p-name" placeholder="e.g. Core combo" value="${editing ? esc(editing.name) : ''}"></div>
    <div class="mf"><label>Strategies in this portfolio</label><div class="ms-grid" id="p-strats">${list}</div></div>
    <div class="switch-wrap" style="margin-top:2px">
      <label class="switch"><input type="checkbox" id="p-active" ${editing ? (editing.active ? 'checked' : '') : 'checked'}><span class="track"></span><span class="knob"></span></label>
      <span class="switch-lbl on">Mark as running</span>
    </div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="savePortfolio(${editing ? `'${id}'` : 'null'})">${editing ? 'Save' : 'Create'}</button>`);
};
window.toggleStrat = function (id) {
  if (pickedStrats.has(id)) pickedStrats.delete(id); else pickedStrats.add(id);
  const el = document.querySelector(`#p-strats .ms-item[data-id="${id}"]`);
  if (el) el.classList.toggle('sel', pickedStrats.has(id));
};
window.savePortfolio = async function (id) {
  if (roGuard()) return;
  const name = document.getElementById('p-name').value.trim();
  const active = document.getElementById('p-active').checked;
  const strategyIds = [...pickedStrats];
  if (!name) return showToast('Enter a name');
  if (!strategyIds.length) return showToast('Pick at least one strategy');
  setSyncState('syncing');
  try {
    if (id) await updateDoc(doc(db, 'portfolios', id), { name, strategyIds, active });
    else await addDoc(collection(db, 'portfolios'), { name, strategyIds, active, createdAt: Date.now(), ownerId: me.uid });
    closeModal(); showToast(id ? 'Portfolio saved ✓' : 'Portfolio created ✓');
  } catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};
window.togglePortfolio = async function (id, on) {
  if (roGuard()) return;
  try { await updateDoc(doc(db, 'portfolios', id), { active: on }); showToast(on ? 'Running' : 'Stopped'); }
  catch (e) { showToast('Error'); console.error(e); }
};
window.deletePortfolio = async function (id) {
  if (roGuard()) return;
  if (!confirm('Delete this portfolio? (Trades and strategies are not affected.)')) return;
  setSyncState('syncing');
  try { await deleteDoc(doc(db, 'portfolios', id)); showToast('Portfolio deleted'); }
  catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};

// ── Sync P&L (adjustment) modal ──────────────────────────────────────────────
window.openSyncModal = function () {
  const a = accountTotals();
  openModal('Sync P&L', `
    <div style="font-size:13px;color:#888;line-height:1.6;margin-bottom:4px">Enter your <b style="color:#ccc">actual total account P&L</b> right now. The difference is logged as an adjustment so the account net matches your real number. It is not added under any strategy.</div>
    <div class="mrow">
      <div class="mf"><label>Date</label><input type="date" id="a-date" value="${today()}"></div>
      <div class="mf"><label>Actual total P&L (₹)</label><input type="number" id="a-actual" placeholder="e.g. 18500" oninput="syncPreview()"></div>
    </div>
    <div class="mf"><label>Note <em>(optional)</em></label><input type="text" id="a-note" placeholder="e.g. broker statement reconcile"></div>
    <div class="sync-box">
      <div class="sync-line"><span class="k">Computed now (trades + adjustments)</span><span class="v" id="sp-now">${sig(a.allTimeNet)}</span></div>
      <div class="sync-line"><span class="k">You're entering</span><span class="v" id="sp-actual">—</span></div>
      <div class="sync-line delta"><span class="k">Adjustment to log</span><span class="v" id="sp-delta">—</span></div>
    </div>`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="addAdjustment()">Log Adjustment</button>`);
  syncPreview();
};
function syncPreview() {
  const a = accountTotals();
  const v = parseFloat(document.getElementById('a-actual').value);
  const actEl = document.getElementById('sp-actual'), dEl = document.getElementById('sp-delta');
  if (isNaN(v)) { actEl.textContent = '—'; dEl.textContent = '—'; dEl.className = 'v'; return; }
  const delta = v - a.allTimeNet;
  actEl.textContent = sig(v);
  dEl.textContent = sig(delta);
  dEl.className = 'v ' + (delta > 0 ? 'vpos' : delta < 0 ? 'vneg' : 'vneu');
}
window.addAdjustment = async function () {
  const date = document.getElementById('a-date').value;
  const actualPnl = parseFloat(document.getElementById('a-actual').value);
  const note = document.getElementById('a-note').value.trim();
  if (!date) return showToast('Enter a date');
  if (isNaN(actualPnl)) return showToast('Enter actual P&L');
  const a = accountTotals();
  const amount = actualPnl - a.allTimeNet;
  if (amount === 0) return showToast('Already in sync — no adjustment needed');
  if (roGuard()) return;
  setSyncState('syncing');
  try { await addDoc(collection(db, 'adjustments'), { date, actualPnl, amount, note, ownerId: me.uid }); closeModal(); showToast('Adjustment logged ✓'); }
  catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};
window.deleteAdjustment = async function (id) {
  if (roGuard()) return;
  if (!confirm('Delete this adjustment?')) return;
  setSyncState('syncing');
  try { await deleteDoc(doc(db, 'adjustments', id)); showToast('Adjustment removed'); }
  catch (e) { setSyncState('error'); showToast('Error'); console.error(e); }
};

// ── Migrate legacy 200/300 trades to real strategies ─────────────────────────
window.migrateLegacy = async function () {
  if (roGuard()) return;
  const legacy = trades.filter(t => !t.strategyId && t.strat);
  if (!legacy.length) return showToast('Nothing to migrate');
  if (!confirm(`Migrate ${legacy.length} legacy trade(s) into real strategies? This creates strategies for 200/300 and links the trades.`)) return;
  setSyncState('syncing');
  try {
    const tags = [...new Set(legacy.map(t => t.strat))];
    const tagToId = {};
    for (const tag of tags) {
      let s = strategies.find(x => x.legacyTag === tag);
      if (!s) {
        const ref = await addDoc(collection(db, 'strategies'), {
          name: tag + '% Strategy', threshold: DEFAULT_THRESHOLD,
          color: tag === '200' ? '#f97316' : tag === '300' ? '#737373' : PALETTE[0],
          legacyTag: tag, createdAt: Date.now(), ownerId: me.uid,
        });
        tagToId[tag] = ref.id;
      } else tagToId[tag] = s.id;
    }
    await Promise.all(legacy.map(t => updateDoc(doc(db, 'trades', t.id), { strategyId: tagToId[t.strat] })));
    showToast('Migrated ✓');
  } catch (e) { setSyncState('error'); showToast('Migration error'); console.error(e); }
};

// ── Filters / sort / csv / toast ─────────────────────────────────────────────
window.setF = function (key, val) {
  if (key === 'result') { fResult = fResult === val ? '' : val; document.querySelectorAll('[data-key="result"]').forEach(b => b.classList.toggle('on', b.dataset.val === fResult)); }
  renderAllTrades();
};
window.clearFilters = function () {
  fResult = '';
  ['fil-strat', 'fil-symbol', 'fil-from', 'fil-to'].forEach(id => { const e = document.getElementById(id); if (e) e.value = ''; });
  document.querySelectorAll('[data-key="result"]').forEach(b => b.classList.remove('on'));
  renderAllTrades();
};
window.sortBy = function (key) {
  if (sortKey === key) sortDir *= -1; else { sortKey = key; sortDir = 1; }
  ['date', 'pnl', 'net', 'lots'].forEach(k => { const el = document.getElementById('th-' + k); if (el) el.className = 'th-sort' + (k === sortKey ? (sortDir === 1 ? ' s-asc' : ' s-desc') : ''); });
  renderAllTrades();
};

window.exportCSV = function () {
  if (!trades.length) return showToast('No trades');
  const dd = ddMapAll();
  const rows = [['#', 'Date', 'Strategy', 'Symbol', 'Lots', 'Gross P&L', 'Taxes', 'Net P&L', 'Drawdown', 'DD/Lot', 'Delta Alert', 'Notes']];
  [...trades].sort((a, b) => a.date.localeCompare(b.date)).forEach((t, i) => {
    const s = stratOf(t), d = dd[t.id];
    rows.push([i + 1, t.date, s.name, t.symbol || '', t.lots, t.pnl, t.tax || 0, net(t), d ? d.dd : 0, d ? d.ddpl : 0, (d && isAlert(d, s.threshold)) ? 'YES' : 'NO', t.notes || '']);
  });
  if (adjustments.length) {
    rows.push([]); rows.push(['ADJUSTMENTS']); rows.push(['#', 'Date', 'Actual P&L', 'Adjustment', 'Note']);
    [...adjustments].sort((a, b) => a.date.localeCompare(b.date)).forEach((a, i) => rows.push([i + 1, a.date, a.actualPnl, a.amount, a.note || '']));
  }
  const csv = rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  link.download = 'tradejournal_' + today() + '.csv';
  link.click(); showToast('CSV exported');
};

// ── CSV import (reads the app's own export format, old or new) ────────────────
function parseCSV(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; if (cur !== '' || row.length) { row.push(cur); rows.push(row); row = []; cur = ''; } }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.map(r => r.map(c => c.trim()));
}

window.onCsvFile = async function (e) {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  if (roGuard()) return;
  let text; try { text = await file.text(); } catch (_) { return showToast('Could not read file'); }
  const rows = parseCSV(text);
  if (rows.length < 2) return showToast('Empty CSV');

  const hi = rows.findIndex(r => r.includes('Date') && (r.includes('Gross P&L') || r.includes('Lots')));
  if (hi < 0) return showToast('Unrecognised CSV format');
  const H = rows[hi], col = n => H.indexOf(n);
  const cD = col('Date'), cS = col('Strategy'), cSym = col('Symbol'), cL = col('Lots'), cG = col('Gross P&L'), cT = col('Taxes'), cN = col('Notes');
  if (cD < 0 || cL < 0 || cG < 0) return showToast('CSV missing required columns');

  const tRows = []; let adjStart = -1;
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r.length || r.every(c => c === '')) continue;
    if (r[0] === 'ADJUSTMENTS') { adjStart = i; break; }
    if (!r[cD]) continue;
    tRows.push(r);
  }

  // resolve strategies (existing by name / legacy tag, else queue for creation)
  const nameToId = {}; strategies.forEach(s => nameToId[s.name.toLowerCase()] = s.id);
  const tagToStrat = {}; strategies.forEach(s => { if (s.legacyTag) tagToStrat[s.legacyTag] = s; });
  const toCreate = [], seen = {};
  function resolveStrat(raw) {
    const v = (raw || '').trim() || 'Imported';
    if (seen[v] !== undefined) return seen[v];
    if (nameToId[v.toLowerCase()]) return seen[v] = nameToId[v.toLowerCase()];
    const m = v.match(/^(\d+)\s*%/);
    if (m) {
      const tag = m[1], nm = tag + '% Strategy';
      if (tagToStrat[tag]) return seen[v] = tagToStrat[tag].id;
      if (nameToId[nm.toLowerCase()]) return seen[v] = nameToId[nm.toLowerCase()];
      toCreate.push({ tag, name: nm, color: tag === '200' ? '#f97316' : tag === '300' ? '#737373' : PALETTE[toCreate.length % PALETTE.length] });
      return seen[v] = '@' + toCreate.length;
    }
    toCreate.push({ name: v, color: PALETTE[(strategies.length + toCreate.length) % PALETTE.length] });
    return seen[v] = '@' + toCreate.length;
  }
  tRows.forEach(r => resolveStrat(r[cS]));

  // optional adjustments section (new-format exports round-trip)
  let aRows = [];
  if (adjStart >= 0) {
    const ah = rows[adjStart + 1] || [], ac = n => ah.indexOf(n);
    const aD = ac('Date'), aA = ah.findIndex(x => /Actual/i.test(x)), aAmt = ac('Adjustment'), aN = ac('Note');
    if (aD >= 0 && aAmt >= 0) for (let i = adjStart + 2; i < rows.length; i++) {
      const r = rows[i]; if (!r.length || !r[aD]) continue;
      aRows.push({ date: r[aD], actualPnl: aA >= 0 ? parseFloat(r[aA]) || 0 : 0, amount: parseFloat(r[aAmt]) || 0, note: aN >= 0 ? (r[aN] || '') : '' });
    }
  }

  // names for placeholders + existing ids
  const placeName = {}; toCreate.forEach((c, i) => placeName['@' + (i + 1)] = c.name);
  const nameForId = {}; strategies.forEach(s => nameForId[s.id] = s.name);
  const finalName = ref => (typeof ref === 'string' && ref[0] === '@') ? placeName[ref] : (nameForId[ref] || ref);

  // dedup vs existing trades (by resolved strategy name, so legacy + real both match)
  const sigOf = (d, name, sym, lots, pnl, tax) => [d, (name || '').toLowerCase(), sym || 'OTHER', (+lots).toFixed(3), (+pnl).toFixed(2), (+tax).toFixed(2)].join('|');
  const existing = new Set(trades.map(t => { const s = stratOf(t); return sigOf(t.date, s.name, t.symbol, t.lots, t.pnl, t.tax || 0); }));
  const adjExisting = new Set(adjustments.map(a => [a.date, (+a.amount).toFixed(2)].join('|')));

  let dup = 0; const plan = [];
  tRows.forEach(r => {
    const ref = resolveStrat(r[cS]), name = finalName(ref);
    const symbol = (r[cSym] || '').trim() || 'OTHER';
    const lots = parseFloat(r[cL]) || 0, pnl = parseFloat(r[cG]) || 0, tax = cT >= 0 ? (parseFloat(r[cT]) || 0) : 0;
    const sig = sigOf(r[cD], name, symbol, lots, pnl, tax);
    if (existing.has(sig)) { dup++; return; }
    existing.add(sig);
    plan.push({ date: r[cD], ref, symbol, lots, pnl, tax, notes: cN >= 0 ? (r[cN] || '') : '' });
  });
  const adjPlan = aRows.filter(a => { const k = [a.date, (+a.amount).toFixed(2)].join('|'); if (adjExisting.has(k)) return false; adjExisting.add(k); return true; });

  if (!plan.length && !adjPlan.length) return showToast(dup ? `All ${dup} rows already imported` : 'Nothing to import');

  let msg = `Import ${plan.length} trade(s)`;
  if (toCreate.length) msg += `, create ${toCreate.length} strateg${toCreate.length > 1 ? 'ies' : 'y'} (${toCreate.map(c => c.name).join(', ')})`;
  if (adjPlan.length) msg += `, ${adjPlan.length} adjustment(s)`;
  if (dup) msg += `. Skipping ${dup} duplicate(s)`;
  if (!confirm(msg + '?')) return;

  setSyncState('syncing');
  try {
    const idMap = {};
    for (let i = 0; i < toCreate.length; i++) {
      const c = toCreate[i];
      const ref = await addDoc(collection(db, 'strategies'), { name: c.name, threshold: DEFAULT_THRESHOLD, color: c.color, ...(c.tag ? { legacyTag: c.tag } : {}), createdAt: Date.now() + i, ownerId: me.uid });
      idMap['@' + (i + 1)] = ref.id;
    }
    await Promise.all(plan.map(p => addDoc(collection(db, 'trades'), {
      date: p.date, strategyId: (typeof p.ref === 'string' && p.ref[0] === '@') ? idMap[p.ref] : p.ref,
      symbol: p.symbol, lots: p.lots, pnl: p.pnl, tax: p.tax, notes: p.notes, ownerId: me.uid
    })));
    await Promise.all(adjPlan.map(a => addDoc(collection(db, 'adjustments'), { date: a.date, actualPnl: a.actualPnl, amount: a.amount, note: a.note, ownerId: me.uid })));
    showToast(`Imported ${plan.length} trade(s)${adjPlan.length ? ' + ' + adjPlan.length + ' adj' : ''} ✓`);
  } catch (err) { setSyncState('error'); showToast('Import error'); console.error(err); }
};

// ── Auth UI ──────────────────────────────────────────────────────────────────
function showLogin() {
  document.getElementById('splash').classList.add('out');
  document.getElementById('app').classList.add('hidden');
  const lg = document.getElementById('login'); if (lg) lg.classList.add('show');
  appReady = false;
}
function hideLogin() { const lg = document.getElementById('login'); if (lg) lg.classList.remove('show'); }
function authError(msg) {
  const el = document.getElementById('login-err'); if (el) { el.textContent = msg; el.style.display = 'block'; }
  showLogin();
}

window.doLogin = async function () {
  const email = document.getElementById('lg-email').value.trim();
  const pw = document.getElementById('lg-pw').value;
  const err = document.getElementById('login-err');
  if (!email || !pw) { err.textContent = 'Enter email and password'; err.style.display = 'block'; return; }
  err.style.display = 'none';
  try { await signInWithEmailAndPassword(auth, email, pw); }
  catch (e) { err.textContent = loginErr(e); err.style.display = 'block'; }
};
window.doLogout = async function () { try { await signOut(auth); location.reload(); } catch (err) { console.error(err); showToast('Sign-out failed'); } };

// superadmin setup has been disabled — the superadmin already exists.
function loginErr(e) {
  const c = (e && e.code) || '';
  if (c.includes('invalid-credential') || c.includes('wrong-password') || c.includes('user-not-found')) return 'Wrong email or password';
  if (c.includes('email-already-in-use')) return 'That email already has an account — sign in instead';
  if (c.includes('permission')) return 'Setup blocked by security rules — check the superadmin email in your rules';
  return (e && e.message) ? e.message.replace('Firebase: ', '') : 'Something went wrong';
}
async function setDocProfile(uid, data) { await setDoc(doc(db, 'users', uid), data); }

// top-bar identity + view banner
function renderTopUser() {
  const el = document.getElementById('tb-user'); if (!el) return;
  setHTML(el, `<div class="user-chip"><span class="user-name">${esc(me.displayName || me.email)}</span><span class="user-role">${esc(me.role)}</span></div>
    <button class="tb-logout" title="Sign out" onclick="doLogout()"><svg width="15" height="15" viewBox="0 0 15 15" fill="none"><path d="M6 2H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M10 10l3-2.5L10 5M13 7.5H6" stroke="currentColor" stroke-width="1.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`);
  // show/hide manage-only nav
  document.querySelectorAll('[data-page="accounts"]').forEach(b => b.style.display = canManage() ? '' : 'none');
}
function renderViewBanner() {
  let b = document.getElementById('ro-banner');
  if (!b) return;
  if (isRO()) {
    b.style.display = 'flex';
    setHTML(b, `<span>Viewing <b>${esc(viewing.displayName || viewing.email)}</b> — read-only</span>
      <button onclick="exitView()">Back to my account</button>`);
  } else { b.style.display = 'none'; setHTML(b, ''); }
}

// ── Accounts page ─────────────────────────────────────────────────────────────
async function renderAccounts() {
  await loadChildren();
  const el = document.getElementById('acct-list');
  if (!el) return;
  if (!children.length) {
    setHTML(el, `<div class="card" style="grid-column:1/-1;text-align:center;padding:40px"><div style="color:#888;margin-bottom:14px">No accounts yet. Create one to give someone their own isolated journal.</div><button class="btn-primary" onclick="openAccountModal()">Create account</button></div>`);
    return;
  }
  const nameById = { [me.uid]: (me.displayName || me.email) + ' (you)' };
  children.forEach(c => { nameById[c.uid] = c.displayName || c.email; });
  setHTML(el, children.map(c => {
    const isDirect = c.parentId === me.uid;
    const creator = nameById[c.parentId] || '—';
    const canDel = me.role === 'superadmin' && c.role !== 'superadmin';
    return `
    <div class="scard">
      <div class="scard-top">
        <div class="scard-name"><span class="cdot" style="background:${c.role === 'manager' ? '#3b82f6' : '#10b981'}"></span><span>${esc(c.displayName || c.email)}</span></div>
        <div class="scard-acts">
          ${me.role === 'superadmin' && c.role !== 'superadmin' ? `<button class="icon-btn" title="${c.role === 'manager' ? 'Demote to user' : 'Make manager'}" onclick="toggleRole('${c.uid}','${c.role}')">${c.role === 'manager' ? 'M' : 'U'}</button>` : ''}
          ${canDel ? `<button class="icon-btn danger" title="Delete account" onclick="deleteAccount('${c.uid}')"><svg width="13" height="13" viewBox="0 0 13 13" fill="none"><path d="M2.5 3.5h8M5 3.5V2.3h3v1.2M3.5 3.5l.5 7.5h5l.5-7.5" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` : ''}
        </div>
      </div>
      <div class="scard-meta" style="margin-bottom:8px">${esc(c.email)}</div>
      <div class="scard-stats" style="margin-bottom:16px"><span class="spill">${esc(c.role)}</span>${me.role === 'superadmin' && !isDirect ? `<span class="spill">by ${esc(creator)}</span>` : ''}</div>
      <button class="f-btn" style="width:100%;height:36px" onclick="viewAccount('${c.uid}')">View P&amp;L (read-only)</button>
    </div>`;
  }).join(''));
}

window.openAccountModal = function () {
  if (!canManage()) return showToast('Not allowed');
  const roleField = me.role === 'superadmin'
    ? `<div class="mf"><label>Role</label><select id="ac-role"><option value="user">User</option><option value="manager">Manager (can create their own accounts)</option></select></div>`
    : `<input type="hidden" id="ac-role" value="user">`;
  openModal('Create account', `
    <div style="font-size:13px;color:#888;line-height:1.6">Creates a fresh login with its own empty journal. You'll be able to view its P&L (read-only).</div>
    <div class="mf"><label>Display name</label><input type="text" id="ac-name" placeholder="e.g. Desk 2 / partner's client"></div>
    <div class="mrow">
      <div class="mf"><label>Email</label><input type="email" id="ac-email" placeholder="login@email.com"></div>
      <div class="mf"><label>Password</label><input type="text" id="ac-pw" placeholder="min 6 chars"></div>
    </div>
    ${roleField}`,
    `<button class="btn-ghost" onclick="closeModal()">Cancel</button><button class="btn-primary" onclick="createAccount()">Create</button>`);
};

window.createAccount = async function () {
  if (!canManage()) return showToast('Not allowed');
  if (!secondaryAuth) return showToast('Account creation unavailable');
  const name = document.getElementById('ac-name').value.trim();
  const email = document.getElementById('ac-email').value.trim();
  const pw = document.getElementById('ac-pw').value;
  const role = (document.getElementById('ac-role') || {}).value || 'user';
  if (!email || pw.length < 6) return showToast('Email + password (6+ chars) required');
  setSyncState('syncing');
  try {
    // create the auth user on the secondary app so our own session is untouched
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, pw);
    const childUid = cred.user.uid;
    await signOut(secondaryAuth);
    // write its profile from OUR session (so parentId == me.uid passes the rules)
    await setDocProfile(childUid, { email, displayName: name || email, role: (me.role === 'superadmin' ? role : 'user'), parentId: me.uid, createdAt: Date.now() });
    closeModal(); showToast('Account created ✓');
    await loadChildren(); if (curPage === 'accounts') renderAccounts();
  } catch (e) { setSyncState('error'); showToast(loginErr(e)); console.error(e); }
};

window.toggleRole = async function (uid, cur) {
  if (me.role !== 'superadmin') return showToast('Only superadmin can change roles');
  const next = cur === 'manager' ? 'user' : 'manager';
  if (!confirm(`Change this account to "${next}"?`)) return;
  try { await updateDoc(doc(db, 'users', uid), { role: next }); showToast('Role updated'); await loadChildren(); renderAccounts(); }
  catch (e) { showToast('Error'); console.error(e); }
};

window.viewAccount = function (uid) {
  const c = children.find(x => x.uid === uid); if (!c) return;
  setContext(uid, c);
  goPage('dashboard');
};
window.exitView = function () { setContext(me.uid, null); goPage('dashboard'); };

window.deleteAccount = async function (uid) {
  if (me.role !== 'superadmin') return showToast('Only superadmin can delete accounts');
  const c = children.find(x => x.uid === uid); if (!c) return;
  if (c.role === 'superadmin') return showToast('Cannot delete a superadmin');
  if (!confirm(`Delete "${c.displayName || c.email}" and ALL of its trades, strategies, portfolios and adjustments?\n\nThis cannot be undone. The login is disabled (remove it fully under Authentication if you like).`)) return;
  setSyncState('syncing');
  try {
    if (viewing && viewing.uid === uid) setContext(me.uid, null);
    for (const coll of ['trades', 'strategies', 'portfolios', 'adjustments']) {
      const snap = await getDocs(query(collection(db, coll), where('ownerId', '==', uid)));
      for (let i = 0; i < snap.docs.length; i += 400) {
        const b = writeBatch(db);
        snap.docs.slice(i, i + 400).forEach(d => b.delete(doc(db, coll, d.id)));
        await b.commit();
      }
    }
    await deleteDoc(doc(db, 'users', uid));
    showToast('Account deleted');
    await loadChildren(); renderAccounts();
  } catch (e) { setSyncState('error'); showToast('Delete failed — check permissions'); console.error(e); }
};

let toastT;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2500);
}

// ── Init ─────────────────────────────────────────────────────────────────────
boot();

initReports(() => ({
  trades, stratMap, portfolios, adjustments, deltaInfo,
  owner: (viewing ? viewing.displayName || viewing.email : me && (me.displayName || me.email)) || '',
}));
Object.assign(window, { goPage, closeDrawer, closeModal, syncPreview, showToast, showShortcuts });
