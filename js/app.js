import { createNet } from './net.js?v=15';
import { loadData, poolSize, rollCharacters, searchAnime, animeByIds, searchCharacters, findCharacter, isCorrectGuess } from './anime.js?v=15';
import { t, th, applyI18n, onLang, mountLangButtons } from './i18n.js?v=15';
import { createAuth } from './auth.js?v=15';
import { createAdmin } from './admin.js?v=15';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (typeof u === 'string' && u.startsWith('https://') ? u : '');
const okKey = k => /^[A-Za-z0-9_-]{1,40}$/.test(k);
const MAX_PICKS = 50;
// Sprite metrics in original pixels (sprite height 862): card centre x and card bottom y per pose.
const SP = { idle: { cx: 253, cb: 233 }, yes: { cx: 312, cb: 218 }, no: { cx: 259, cb: 245 } }, SH = 862;
for (const p in SP) { const i = new Image(); i.src = `img/${p}.webp`; }

let net, auth, adm, profile = null, authReady = false;
let pid = null;   // = the signed-in uid (guests get an anonymous account), set once auth is ready
const st = { code: null, info: null, players: {}, game: null, chat: {}, unsubs: [], seenRx: {}, timers: {}, lastStatus: null,
  hostIdx: false, idxSig: '', idxAt: 0, offSince: {}, joined: false, leaving: false, chatSeen: null, poolKey: '' };
let roomIndex = {};

/* ---------- helpers ---------- */
let toastT;
function toast(m) {   // a popover, so it shows above open dialogs too
  const el = $('#toast'); el.textContent = m; clearTimeout(toastT);
  try { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch {}
  requestAnimationFrame(() => el.classList.add('show'));
  toastT = setTimeout(() => { el.classList.remove('show'); toastT = setTimeout(() => { try { el.hidePopover(); } catch {} }, 300); }, 2800);
}
const errText = e => (e?.code ? t(e.code, e.params) : e?.message || 'Error');
async function hash(s) {
  if (crypto?.subtle) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
  let h = 5381; for (const c of s) h = ((h << 5) + h + c.codePointAt(0)) | 0; return 'h' + (h >>> 0).toString(16);
}
const R = p => `rooms/${st.code}/${p}`;
const amHost = () => st.info?.host === pid;
const online = () => Object.entries(st.players).filter(([k, p]) => okKey(k) && p && p.online !== false).sort((a, b) => (a[1].joinedAt || 0) - (b[1].joinedAt || 0));
const myName = () => st.players[pid]?.name || $('#nameIn').value.trim();
// Guests have no name of their own: guest + 4 digits, remembered in this browser.
function guestName() {
  let n; try { n = localStorage.getItem('agw-guest'); } catch {}
  if (!/^\d{4}$/.test(n || '')) { n = String(Math.floor(Math.random() * 10000)).padStart(4, '0'); try { localStorage.setItem('agw-guest', n); } catch {} }
  return 'guest' + n;
}
const isGuest = () => !auth?.user || auth.user.anon;
function requireName() {
  if (!pid) { if (authReady && !auth?.user) { toast(t('anonOff')); openLogin(); } else toast(t('authWait')); return null; }
  if (adm?.banned()) { toast(t('bannedMsg')); return null; }
  if (isGuest()) return guestName();
  const n = $('#nameIn').value.trim().slice(0, 12);
  if (!n) { toast(t('needName')); $('#nameIn').focus(); return null; }
  return n;
}
const say = (type, extra = {}) => net.push(R('chat'), { pid, name: myName(), type, ts: Date.now(), ...extra });
// System lines are stored as a key + params so each viewer reads them in their own language.
const sys = (k, p = {}) => net.push(R('chat'), { type: 'sys', k, p, ts: Date.now() });
// Name with marks: 👑 host before, ✓ account and ⚜ GM after.
const nameTag = (k, p, you = true) => `${k === st.info?.host ? '👑 ' : ''}${esc(p?.name)}${p?.acct ? ' ✓' : ''}${adm?.badge(k) || ''}${you && k === pid ? ' ' + esc(t('you')) : ''}`;
const canKick = k => k !== pid && !adm?.isAdmin(k) && (amHost() || adm?.me());
const picksOf = i => (i?.mode === 'pick' && i.picks ? String(i.picks).split(',').filter(Boolean) : []);
const optsOf = i => ({ from: +i.from || 1, to: +i.to || 50, mainOnly: !!i.mainOnly, picks: picksOf(i), pickMode: i.mode === 'pick', per: +i.perAnime || 0 });
const poolText = i => (i.mode === 'pick' ? t('pickS', { n: i.pickCount ?? picksOf(i).length }) : t('topS', { a: i.from, b: i.to }));
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target.closest('[data-close]')) d.close(); });

/* ---------- home / lobby list ---------- */
function renderRooms() {
  const q = $('#search').value.trim(), ql = q.toLowerCase(), qu = q.toUpperCase();
  const now = Date.now();
  const rows = Object.entries(roomIndex || {}).filter(([c, r]) => okKey(c) && r && now - (r.ts || 0) < 120000)
    .filter(([c, r]) => !q || (r.nameLower || '').includes(ql) || c.startsWith(qu))
    .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
  $('#roomList').innerHTML = rows.length ? rows.map(([c, r]) => {
    const off = r.status !== 'lobby' || r.count >= r.max;
    return `<button class="room${off ? ' off' : ''}" data-code="${esc(c)}" ${off ? 'aria-disabled="true"' : ''}>
      <span class="ico" aria-hidden="true">${r.hasPass ? '🔒' : '🔓'}</span>
      <span><b>${esc(r.name)}</b><small>${esc(poolText(r))} · ${t(r.mainOnly ? 'mainOnly' : 'mainAll')} · ${t(r.status === 'lobby' ? 'waiting' : 'playingS')}</small></span>
      <span class="cnt">${+r.count || 0}/${+r.max || 0}</span></button>`;
  }).join('') : `<div class="empty">${esc(t(q ? 'noMatch' : 'noRooms'))}</div>`;
}
$('#search').addEventListener('input', renderRooms);
$('#roomList').addEventListener('click', e => {
  const b = e.target.closest('.room'); if (!b) return;
  if (b.classList.contains('off')) { toast(t('roomOff')); return; }
  joinRoom(b.dataset.code);
});
$('#searchForm').addEventListener('submit', e => {
  e.preventDefault();
  const q = $('#search').value.trim().toUpperCase();
  if (/^[A-Z0-9]{6}$/.test(q)) joinRoom(q); else toast(t('codeHint'));
});

/* ---------- create / room settings dialog ---------- */
const cf = $('#createForm');
let dlgMode = 'create', pickIds = [], pickT, pickShown = 0, pickQ = null;
function syncDialog() {
  $('#cPassWrap').hidden = dlgMode === 'edit' || cf.vis.value !== 'lock';
  const pick = cf.pmode.value === 'pick';
  $('#cTopWrap').hidden = pick; $('#cPickWrap').hidden = !pick;
  $('#cCustom').hidden = cf.rng.value !== 'custom';
  $('#cPerWrap').hidden = $('#cRole').value === 'main';
  $('#cTitle').textContent = t(dlgMode === 'edit' ? 'settingsTitle' : 'createTitle');
  $('#cSubmit').textContent = t(dlgMode === 'edit' ? 'save' : 'createBtn');
  $('#pickChips').dataset.empty = t('pickEmpty');
  const opts = dialogOpts(), cap = poolSize(opts);
  $('#pickCount').textContent = t('pickCount', { n: pickIds.length, c: cap ?? '…' });
  $('#cPoolNote').textContent = cap === null ? '' : cap < 2 ? t('notEnough', { n: 2, c: cap }) : t('poolEnough', { c: Math.min(cap, 8) });
}
function dialogOpts() {
  let from = 1, to = 50;
  if (cf.rng.value === 'custom') { from = Math.max(1, +$('#cFrom').value | 0); to = Math.min(5000, +$('#cTo').value | 0); }
  else [from, to] = cf.rng.value.split('-').map(Number);
  const pickMode = cf.pmode.value === 'pick';
  return { from, to, mainOnly: $('#cRole').value === 'main', picks: pickMode ? pickIds : [], pickMode, per: +$('#cPer').value };
}
async function renderChips() {
  const list = await animeByIds(pickIds).catch(() => []);
  $('#pickChips').innerHTML = list.map(a => `<span class="chipX"><span>${esc(a.title)}</span><button type="button" data-unpick="${esc(a.id)}" aria-label="${esc(t('pickRemove', { t: a.title }))}">✕</button></span>`).join('');
  syncDialog();
}
// Shows search results 50 at a time; "show more" appends the next 50 without rebuilding the list.
const PAGE = 50;
async function renderPickList(more = false) {
  const q = $('#pickSearch').value.trim();
  if (!more || q !== pickQ) { pickShown = 0; pickQ = q; }
  let res;
  try { res = await searchAnime(q, pickShown, PAGE); } catch (e) { $('#pickList').innerHTML = `<p class="note">${esc(errText(e))}</p>`; return; }
  if ($('#pickSearch').value.trim() !== q) return;
  const on = new Set(pickIds.map(String));
  const rows = res.items.map(a => `<button type="button" data-pick="${esc(a.id)}" class="${on.has(String(a.id)) ? 'on' : ''}">${safeUrl(a.img) ? `<img src="${esc(safeUrl(a.img))}" alt="" loading="lazy">` : ''}<span>${esc(a.title)}<small>${esc(t('pickMeta', { rank: a.rank, m: a.main, a: a.all }))}${a.romaji ? ' · ' + esc(a.romaji) : ''}</small></span></button>`).join('');
  const list = $('#pickList');
  list.querySelector('.moreBtn')?.remove();
  if (pickShown === 0) list.innerHTML = res.total ? rows : `<p class="note">${esc(t('pickNone'))}</p>`;
  else list.insertAdjacentHTML('beforeend', rows);
  pickShown += res.items.length;
  const left = res.total - pickShown;
  if (left > 0) list.insertAdjacentHTML('beforeend', `<button type="button" class="moreBtn">${esc(t('showMore', { n: left }))}</button>`);
}
$('#pickSearch').addEventListener('input', () => { clearTimeout(pickT); pickT = setTimeout(renderPickList, 120); });
$('#pickList').addEventListener('click', e => {
  if (e.target.closest('.moreBtn')) { renderPickList(true); return; }
  const b = e.target.closest('[data-pick]'); if (!b) return;
  const id = b.dataset.pick, i = pickIds.indexOf(id);
  if (i >= 0) pickIds.splice(i, 1);
  else if (pickIds.length >= MAX_PICKS) { toast(t('pickMax')); return; }
  else pickIds.push(id);
  b.classList.toggle('on', i < 0);
  renderChips();
});
$('#pickChips').addEventListener('click', e => {
  const b = e.target.closest('[data-unpick]'); if (!b) return;
  const id = b.dataset.unpick;
  pickIds = pickIds.filter(x => x !== id);
  $('#pickList').querySelector(`[data-pick="${CSS.escape(id)}"]`)?.classList.remove('on');
  renderChips();
});
$('#pickClear').addEventListener('click', () => { pickIds = []; $('#pickList').querySelectorAll('.on').forEach(b => b.classList.remove('on')); renderChips(); });
cf.addEventListener('change', syncDialog);
cf.addEventListener('input', e => { if (e.target.matches('#cFrom,#cTo')) syncDialog(); });

function openDialog(mode) {
  dlgMode = mode; $('#cErr').textContent = '';
  $('#cRoomOnly').hidden = mode === 'edit';
  const i = mode === 'edit' ? st.info : null;
  if (i) {
    cf.pmode.value = i.mode === 'pick' ? 'pick' : 'top';
    const preset = ['1-50', '1-500', '1-1000', '1-3000'].includes(`${i.from}-${i.to}`) ? `${i.from}-${i.to}` : 'custom';
    cf.rng.value = preset; $('#cFrom').value = i.from; $('#cTo').value = i.to;
    $('#cMax').value = String(i.max); $('#cRole').value = i.mainOnly ? 'main' : 'all'; $('#cPer').value = String(+i.perAnime || 200);
    pickIds = picksOf(i);
  }
  $('#pickSearch').value = '';
  syncDialog(); renderChips(); renderPickList();
  $('#dlgCreate').showModal();
}
$('#createBtn').addEventListener('click', () => { if (requireName()) openDialog('create'); });
$('#settingsBtn').addEventListener('click', () => { if (amHost() && st.info?.status === 'lobby') openDialog('edit'); });

cf.addEventListener('submit', async e => {
  e.preventDefault();
  const err = k => { $('#cErr').textContent = t(k); };
  const o = dialogOpts(), pick = cf.pmode.value === 'pick';
  if (pick && !pickIds.length) return err('errPick');
  if (!pick && !(o.to - o.from >= 9)) return err('errRange');
  const pool = { mode: pick ? 'pick' : 'top', from: o.from, to: o.to, picks: pick ? pickIds.join(',') : '', pickCount: pick ? pickIds.length : 0,
    mainOnly: o.mainOnly, perAnime: o.per, max: +$('#cMax').value };
  if (dlgMode === 'edit') {
    if (!amHost() || st.info?.status !== 'lobby') return $('#dlgCreate').close();
    pool.max = Math.max(pool.max, online().length);
    await net.update(R('info'), pool);
    $('#dlgCreate').close(); toast(t('saved')); sys('sSettings');
    return;
  }
  const name = $('#cName').value.trim().slice(0, 20), vis = cf.vis.value, pass = $('#cPass').value;
  if (!name) return err('errRoomName');
  if (vis === 'lock' && !pass) return err('errPass');
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  for (let i = 0; i < 6; i++) { code = Array.from({ length: 6 }, () => A[Math.floor(Math.random() * A.length)]).join(''); if (!(await net.get(`rooms/${code}/info`))) break; }
  const info = { name, nameLower: name.toLowerCase(), hidden: vis === 'hidden', passHash: vis === 'lock' ? await hash(code + pass) : '',
    ...pool, host: pid, status: 'lobby', created: Date.now() };
  await net.set(`rooms/${code}/info`, info);
  $('#dlgCreate').close();
  joinRoom(code, true);
});

/* ---------- join / leave ---------- */
function askPass(code, want) {
  return new Promise(res => {
    const d = $('#dlgPass'), f = $('#passForm');
    $('#passIn').value = ''; $('#passErr').textContent = '';
    const done = v => { f.onsubmit = null; d.onclose = null; if (d.open) d.close(); res(v); };
    f.onsubmit = async e => { e.preventDefault(); if ((await hash(code + $('#passIn').value)) === want) done(true); else $('#passErr').textContent = t('wrongPass'); };
    d.onclose = () => done(false);
    d.showModal();
  });
}
async function joinRoom(code, created = false) {
  const name = requireName(); if (!name) return;
  const info = await net.get(`rooms/${code}/info`);
  if (!info) return toast(t('notFound'));
  const players = (await net.get(`rooms/${code}/players`)) || {};
  const mine = players[pid];
  const others = Object.entries(players).filter(([k, p]) => k !== pid && p && p.online !== false);
  if (!created && !mine) {
    if (!others.length) return toast(t('noOne'));
    if (info.status !== 'lobby') return toast(t('isPlaying'));
    if (others.length >= info.max && !adm.me()) return toast(t('isFull'));
    if (info.passHash && !adm.me() && !(await askPass(code, info.passHash))) return;
  }
  const taken = new Set(Object.entries(players).filter(([k]) => k !== pid).map(([, p]) => p?.name));
  let nm = mine?.name || name, i = 2;
  if (isGuest()) while (taken.has(nm)) nm = 'guest' + String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  else while (taken.has(nm)) nm = name.slice(0, 9) + ' ' + i++;
  await net.update(`rooms/${code}/players/${pid}`, { name: nm, online: true, acct: !isGuest(), joinedAt: mine?.joinedAt || Date.now() });
  net.onDisconnect(`rooms/${code}/players/${pid}/online`, false);
  enter(code);
  if (!mine) sys('sJoined', { name: nm });
}
function enter(code) {
  Object.assign(st, { code, info: null, players: {}, game: null, chat: {}, seenRx: {}, rxReady: false, lastStatus: null, hostIdx: false, idxSig: '', offSince: {}, joined: false, leaving: false, chatSeen: null, poolKey: '' });
  $('#vHome').hidden = true; $('#vRoom').hidden = false; $('#noteBtn').hidden = false; renderAuth();
  history.replaceState(null, '', '#' + code);
  $('#stage').innerHTML = ''; $('#lobbyStage').innerHTML = ''; $('#chatLog').innerHTML = '';
  st.unsubs = [
    net.on(R('info'), v => { if (!v) return leaveLocal(t('closed')); if (v.closed) return leaveLocal(t('closedGM')); st.info = v; onState(); }),
    net.on(R('players'), v => {
      st.players = v || {};
      if (st.players[pid]) st.joined = true; else if (st.joined && !st.leaving) return leaveLocal(t('kicked'));
      onState();
    }),
    net.on(R('game'), v => { st.game = v; onState(); }),
    net.on(R('chat'), v => { st.chat = v || {}; renderChat(); })
  ];
  loadNote();
}
function leaveLocal(msg) {
  st.unsubs.forEach(u => { try { u(); } catch {} }); st.unsubs = [];
  if (st.code) { net.cancelDisconnect(`rooms/${st.code}/players/${pid}/online`); net.cancelDisconnect(`roomIndex/${st.code}`); }
  Object.values(st.timers).forEach(clearTimeout);
  st.code = null; st.info = null;
  document.querySelectorAll('dialog[open]').forEach(d => d.close());
  $('#vRoom').hidden = true; $('#vHome').hidden = false; $('#noteBtn').hidden = true; toggleNotes(false); renderAuth();
  history.replaceState(null, '', location.pathname + location.search);
  if (msg) toast(msg);
}
$('#leaveBtn').addEventListener('click', async () => {
  const code = st.code; if (!code) return;
  st.leaving = true;
  const others = online().filter(([k]) => k !== pid);
  const wasHost = amHost(), name = myName();
  if (!others.length) {   // last one out closes the room (piece by piece: the rules allow no single write over a whole room)
    const upd = { info: null, game: null, chat: null };
    for (const k of Object.keys(st.players)) upd[`players/${k}`] = null;
    try { await net.update(`rooms/${code}`, amHost() ? upd : { [`players/${pid}`]: null }); } catch (e) { console.warn(e); }
    await net.remove(`roomIndex/${code}`).catch(() => {});
  }
  else {
    if (st.info.status === 'playing' && st.game?.turn === pid) await advanceFrom(pid, {}, new Set([pid]));
    if (wasHost) { await net.set(R('info/host'), others[0][0]); await net.remove(`roomIndex/${code}`); }
    await sys('sLeft', { name });
    await net.remove(R(`players/${pid}`));
  }
  leaveLocal();
});
$('#codeChip').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(st.code); toast(t('copiedCode', { code: st.code })); } catch { toast(t('codeIs', { code: st.code })); }
});

/* ---------- host duties ---------- */
function hostDuties() {
  const info = st.info, P = st.players;
  if (!info) return;
  const hostOk = P[info.host] && P[info.host].online !== false;
  if (!hostOk) {
    const c = online();
    if (c[0]?.[0] === pid) net.tx(R('info/host'), cur => (cur && P[cur] && P[cur].online !== false ? undefined : pid))
      .then(v => { if (v === pid) sys('sNewHost', { name: myName() }); });
  }
  if (!amHost()) { st.hostIdx = false; return; }
  const now = Date.now(), g = st.game;
  if (info.status === 'playing' && g?.turn && !P[g.turn] && st.skipFor !== g.turn) {   // kicked/banned on their turn
    st.skipFor = g.turn;
    const nx = nextTurn(g.turn);
    net.update(`rooms/${st.code}`, nx ? { 'game/turn': nx } : { 'info/status': 'ended', 'game/endedAt': Date.now() })
      .then(() => sys(nx ? 'sTurn' : 'sAllDone', { name: P[nx]?.name }));
  }
  if (info.status === 'lobby') {
    for (const [k, p] of Object.entries(P)) {
      if (k === pid || !p || p.online !== false) { delete st.offSince[k]; continue; }
      st.offSince[k] ??= now;
      if (now - st.offSince[k] > 20000) { delete st.offSince[k]; net.remove(R(`players/${k}`)); }
    }
  }
  syncIndex();
}
function syncIndex(force) {
  const info = st.info; if (!info || !amHost()) return;
  if (info.hidden) { if (!st.idxSig) { net.remove(`roomIndex/${st.code}`); st.idxSig = 'hidden'; } return; }
  const entry = { name: info.name, nameLower: info.nameLower, hasPass: !!info.passHash, mode: info.mode || 'top', from: info.from, to: info.to, pickCount: info.pickCount || 0,
    mainOnly: !!info.mainOnly, max: info.max, status: info.status === 'lobby' ? 'lobby' : 'playing', count: online().length };
  const sig = JSON.stringify(entry);
  if (!force && sig === st.idxSig && Date.now() - st.idxAt < 30000) return;
  st.idxSig = sig; st.idxAt = Date.now();
  net.set(`roomIndex/${st.code}`, { ...entry, ts: Date.now() });
  if (!st.hostIdx) { net.onDisconnect(`roomIndex/${st.code}`, null); st.hostIdx = true; }
}
setInterval(() => { if (st.code) hostDuties(); }, 10000);

/* ---------- state → screen ---------- */
function onState() {
  const info = st.info; if (!info || !st.code) return;
  hostDuties();
  $('#rName').textContent = info.name;
  $('#codeChip').textContent = st.code;
  $('#rSet').textContent = `${t(info.passHash ? 'visLockS' : info.hidden ? 'visHiddenS' : 'visOpenS')} · ${poolText(info)} · ${t(info.mainOnly ? 'mainOnly' : 'mainAll')}${!info.mainOnly && +info.perAnime && +info.perAnime < 200 ? ' · ' + t('perS', { n: +info.perAnime }) : ''}`;
  renderPoolBox();
  const lobby = info.status === 'lobby';
  $('#lobbyPane').hidden = !lobby; $('#gamePane').hidden = lobby;
  if (lobby) renderLobby(); else renderGame();
  playReactions();
  if (info.status === 'ended') recordStats();   // status and end time may arrive in either order: retry on every update
  if (info.status !== st.lastStatus) {
    if (info.status === 'ended') showResults();
    if (info.status === 'lobby' && $('#dlgResult').open) $('#dlgResult').close();
    st.lastStatus = info.status;
  }
}
async function renderPoolBox() {
  const picks = picksOf(st.info), key = picks.join(',');
  $('#poolBox').hidden = !picks.length;
  if (!picks.length || key === st.poolKey) { if (picks.length) $('#poolSum').textContent = t('poolTitle', { n: picks.length }); return; }
  st.poolKey = key;
  $('#poolSum').textContent = t('poolTitle', { n: picks.length });
  const list = await animeByIds(picks).catch(() => []);
  if (st.poolKey === key) $('#poolList').innerHTML = list.map(a => `<li>${esc(a.title)}</li>`).join('');
}
function renderLobby() {
  const info = st.info, list = online();
  $('#pCount').textContent = `${list.length}/${info.max}`;
  $('#pList').innerHTML = list.map(([k, p]) => `<li><span>${nameTag(k, p)}</span>${canKick(k) ? `<button data-kick="${esc(k)}" aria-label="${esc(t('kickAria', { name: p.name }))}">${esc(t('kick'))}</button>` : ''}</li>`).join('');
  const cap = poolSize(optsOf(info)), short = cap !== null && cap < list.length;
  $('#startBtn').hidden = !amHost(); $('#settingsBtn').hidden = !amHost();
  $('#startBtn').disabled = list.length < 2 || short;
  $('#startNote').textContent = short ? t('notEnough', { n: list.length, c: cap }) : amHost() ? t(list.length < 2 ? 'needMore' : 'ready') : t('waitHost');
  renderStage($('#lobbyStage'), list.map(([k, p]) => ({ k, p })), 'lobby');
}
$('#pList').addEventListener('click', e => {
  const b = e.target.closest('[data-kick]'); if (!b || !canKick(b.dataset.kick)) return;
  const n = st.players[b.dataset.kick]?.name; net.remove(R(`players/${b.dataset.kick}`)); sys(amHost() ? 'sKicked' : 'sKickedGM', { name: n });
});

function renderGame() {
  const info = st.info, g = st.game || {}, P = st.players, status = info.status;
  const order = (g.order || '').split(',').filter(k => P[k]);
  const list = (order.length ? order : online().map(([k]) => k)).map(k => ({ k, p: P[k] }));
  renderStage($('#stage'), list, status, g.turn);
  const me = P[pid] || {}, myTurn = status === 'playing' && g.turn === pid;
  const tn = P[g.turn]?.name;
  const banner = $('#turnBanner');
  if (status === 'rolling') banner.textContent = t('dealing', { p: g.progress || 0, n: g.n || list.length });
  else if (status === 'ended') {
    const win = Object.values(P).find(p => p?.solved && +p.place === 1);
    banner.textContent = win ? t('endedWin', { name: win.name }) : t('ended');
  }
  else if (myTurn) banner.innerHTML = t('myTurn');
  else if (me.solved) banner.innerHTML = th('solvedWatch', { name: tn }, esc);
  else banner.innerHTML = tn ? th('otherTurn', { name: tn }, esc) : '';
  $('#guessBtn').disabled = !myTurn || !!me.solved;
  $('#endTurnBtn').disabled = status !== 'playing' || !(myTurn || amHost());
  $('#endTurnBtn').textContent = t(myTurn || !amHost() ? 'endTurn' : 'skipTurn');
  $('#endGameBtn').hidden = !(amHost() && status === 'playing');
  document.querySelectorAll('.rx').forEach(b => { b.disabled = status !== 'playing'; });
  const ended = status === 'ended';   // after the game: replay / results instead of turn controls
  $('#reactsBox').hidden = ended; $('#turnBtnsBox').hidden = ended; $('#endBtns').hidden = !ended;
  $('#again2Btn').hidden = !amHost();
  $('#endNote').textContent = amHost() ? '' : t('waitAgain');
}

/* ---------- stage of chibis ---------- */
function renderStage(el, list, mode, turn) {
  const n = Math.max(1, list.length), W = el.clientWidth || 800;
  const perRow = W < 600 ? Math.min(n, 3) : n;
  const S = Math.round(Math.max(130, Math.min(250, (W - 30) / (perRow * 0.78))));
  const keep = new Set();
  for (const { k, p } of list) {
    if (!okKey(k) || !p) continue;
    keep.add(k);
    let slot = el.querySelector(`[data-pid="${k}"]`);
    if (!slot) {
      slot = document.createElement('div'); slot.className = 'slot'; slot.dataset.pid = k;
      slot.innerHTML = '<div class="fig"><img class="spr" alt="" src="img/idle.webp"><div class="card"></div></div><div class="tag"></div>';
      el.appendChild(slot); slot.dataset.pose = 'idle';
    }
    if (+slot.dataset.s !== S) { slot.dataset.s = S; const f = slot.querySelector('.fig'); f.style.width = S * 0.7 + 'px'; f.style.height = S + 'px'; setPose(slot, slot.dataset.pose || 'idle'); }
    const c = p.char, reveal = mode === 'ended' || k !== pid || p.solved;
    let ck, html;
    if (mode === 'lobby') { ck = 'q'; html = '<span class="qm">?</span>'; }
    else if (!c) { ck = 'ld'; html = '<span class="ld"></span>'; }
    else if (!reveal) { ck = 'qo'; html = '<span class="qm">?</span>'; }
    else { ck = 'c' + c.id; html = safeUrl(c.img) ? `<img src="${esc(safeUrl(c.img))}" alt="${esc(c.name)}" draggable="false">` : `<span>${esc(c.name)}</span>`; }
    const card = slot.querySelector('.card');
    if (slot.dataset.ck !== ck) {
      setCardInfo(card, ck.startsWith('c') ? c : null, ck === 'qo'); const flip = slot.dataset.ck === 'qo' && ck.startsWith('c') && k === pid; slot.dataset.ck = ck; card.innerHTML = html; card.classList.remove('flip'); if (flip) { void card.offsetWidth; card.classList.add('flip'); } }
    slot.querySelector('.tag').innerHTML = nameTag(k, p);
    slot.classList.toggle('me', k === pid);
    slot.classList.toggle('turn', mode === 'playing' && turn === k);
    slot.classList.toggle('solved', !!p.solved);
    slot.classList.toggle('off', p.online === false);
  }
  for (const s of [...el.children]) if (!keep.has(s.dataset.pid)) s.remove();
}
function setPose(slot, pose) {
  const m = SP[pose] || SP.idle, S = +slot.dataset.s || 200, k = S / SH, img = slot.querySelector('.spr'), card = slot.querySelector('.card');
  slot.dataset.pose = pose;
  if (!img.src.endsWith(`img/${pose}.webp`)) img.src = `img/${pose}.webp`;
  img.style.height = S + 'px'; img.style.left = (S * 0.35 - m.cx * k) + 'px';
  const w = S * 0.21, h = S * 0.28;
  Object.assign(card.style, { width: w + 'px', height: h + 'px', left: (S * 0.35 - w / 2) + 'px', top: (m.cb * k - h) + 'px' });
}
function slotOf(k) { return document.querySelector(`#${st.info?.status === 'lobby' ? 'lobbyStage' : 'stage'} [data-pid="${k}"]`); }
function playReactions() {
  for (const [k, p] of Object.entries(st.players)) {
    if (!okKey(k)) continue;
    const ts = +p?.rx?.ts || 0;
    if (!st.rxReady) { st.seenRx[k] = ts; continue; }
    if (ts <= (st.seenRx[k] ?? 0)) continue;
    st.seenRx[k] = ts;
    const rx = p.rx;
    const slot = slotOf(k); if (!slot) continue;
    clearTimeout(st.timers[k]);
    slot.querySelector('.think')?.remove();
    slot.classList.remove('pop', 'happy', 'sad'); void slot.offsetWidth;
    setPose(slot, { yes: 'yes', no: 'no', happy: 'yes', sad: 'no' }[rx.t] || 'idle');
    slot.classList.add(rx.t === 'happy' ? 'happy' : rx.t === 'sad' ? 'sad' : 'pop');
    if (rx.t === 'maybe') { const d = document.createElement('div'); d.className = 'think'; d.textContent = '?'; slot.querySelector('.fig').appendChild(d); }
    if (rx.t === 'happy') confetti(slot);
    slot.querySelector('.gcard')?.remove();
    if (rx.g && (rx.t === 'happy' || rx.t === 'sad')) {
      const gc = document.createElement('div'); gc.className = 'gcard' + (rx.t === 'sad' ? ' wrong' : ' right');
      const u = safeUrl(rx.g.img);
      setCardInfo(gc, { name: rx.g.name, img: u, anime: rx.g.anime || '' });
      gc.innerHTML = `${u ? `<img src="${esc(u)}" alt="" draggable="false">` : '<span class="gq">?</span>'}<b>${esc(rx.g.name)}</b>${rx.t === 'sad' ? '<i aria-hidden="true">✗</i>' : ''}`;
      slot.querySelector('.fig').appendChild(gc);
      setTimeout(() => gc.remove(), 4500);
    }
    st.timers[k] = setTimeout(() => { setPose(slot, 'idle'); slot.classList.remove('pop', 'happy', 'sad'); slot.querySelector('.think')?.remove(); }, 3000);
  }
  if (Object.keys(st.players).length) st.rxReady = true;
}
function confetti(slot) {
  const box = document.createElement('div'); box.className = 'confetti';
  const cols = ['#ff6f9f', '#6b4fd0', '#2fb877', '#f2b632', '#4fb3ff'];
  box.innerHTML = Array.from({ length: 26 }, (_, i) => `<i style="background:${cols[i % 5]};--x:${Math.round(Math.random() * 240 - 120)}px;--y:${Math.round(Math.random() * -200 + 40)}px"></i>`).join('');
  slot.querySelector('.fig').appendChild(box); setTimeout(() => box.remove(), 1400);
}
let rsz; addEventListener('resize', () => { clearTimeout(rsz); rsz = setTimeout(() => st.code && onState(), 150); });

/* ---------- card hover info + Alt preview (like a tabletop game) ---------- */
// Hover a card: small info box. Hold Alt (or long-press on touch): big card in the middle of the screen.
// Your own hidden card carries no data at all, only data-own, so it can only ever show "?".
function setCardInfo(el, c, own = false) {
  for (const k of ['cn', 'ca', 'cr', 'ci', 'own']) delete el.dataset[k];
  if (own) { el.dataset.own = '1'; return; }
  if (!c) return;
  el.dataset.cn = c.name || ''; el.dataset.ca = c.anime || ''; if (c.rank) el.dataset.cr = c.rank; el.dataset.ci = safeUrl(c.img);
}
function infoAttrs(c) { return `data-cn="${esc(c.name || '')}" data-ca="${esc(c.anime || '')}"${c.rank ? ` data-cr="${+c.rank}"` : ''} data-ci="${esc(safeUrl(c.img))}"`; }
const tip = document.createElement('div'); tip.className = 'cardTip'; tip.hidden = true; document.body.append(tip);
const big = document.createElement('div'); big.className = 'cardBig'; big.hidden = true; document.body.append(big);
let hoverEl = null, altDown = false, lastXY = [0, 0], touchTimer = null, tipTimer = null;
const infoOf = el => el?.closest?.('[data-cn],[data-own]');
function fillTip(el) {
  const touch = matchMedia('(hover: none)').matches;
  if (el.dataset.own) tip.innerHTML = `<b class="tq">?</b><span>${esc(t('yourCard'))}</span>`;
  else tip.innerHTML = `<b>${esc(el.dataset.cn)}</b><span>${esc(el.dataset.ca)}${el.dataset.cr ? ' · Top #' + esc(el.dataset.cr) : ''}</span>`;
  tip.insertAdjacentHTML('beforeend', `<small>${esc(t(touch ? 'tipHintTouch' : 'tipHint'))}</small>`);
}
function placeTip(x, y) {
  const r = tip.getBoundingClientRect(), pad = 14;
  let L = x + pad, T = y + pad;
  if (L + r.width > innerWidth - 8) L = x - r.width - pad;
  if (T + r.height > innerHeight - 8) T = y - r.height - pad;
  tip.style.left = Math.max(8, L) + 'px'; tip.style.top = Math.max(8, T) + 'px';
}
function showBig(el) {
  if (!el) return;
  if (el.dataset.own) big.innerHTML = `<div class="bigCard own"><span>?</span></div><p>${esc(t('yourCard'))}</p>`;
  else big.innerHTML = `<div class="bigCard">${el.dataset.ci ? `<img src="${esc(el.dataset.ci)}" alt="">` : `<span>${esc(el.dataset.cn)}</span>`}</div><p><b>${esc(el.dataset.cn)}</b><br>${esc(el.dataset.ca)}${el.dataset.cr ? ' · Top #' + esc(el.dataset.cr) : ''}</p>`;
  big.hidden = false; tip.hidden = true;
}
const hideBig = () => { big.hidden = true; };
document.addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  lastXY = [e.clientX, e.clientY];
  const el = infoOf(e.target);
  if (el !== hoverEl) { hoverEl = el; if (el) fillTip(el); }
  altDown = e.altKey;
  if (!el) { tip.hidden = true; hideBig(); return; }
  if (altDown) showBig(el); else { hideBig(); tip.hidden = false; placeTip(e.clientX, e.clientY); }
});
addEventListener('keydown', e => {
  if (e.key !== 'Alt') return;
  altDown = true;
  if (hoverEl) { e.preventDefault(); showBig(hoverEl); }   // stop the browser menu only while pointing at a card
});
addEventListener('keyup', e => {
  if (e.key !== 'Alt') return;
  altDown = false;
  if (hoverEl) { e.preventDefault(); hideBig(); tip.hidden = false; placeTip(...lastXY); }
});
addEventListener('blur', () => { altDown = false; hideBig(); tip.hidden = true; });
addEventListener('scroll', () => { tip.hidden = true; }, { passive: true });
// Touch: tap = info box for a moment, press and hold = big card until the finger lifts.
document.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'touch') return;
  const el = infoOf(e.target); clearTimeout(touchTimer);
  if (!el) { tip.hidden = true; return; }
  touchTimer = setTimeout(() => { touchTimer = null; showBig(el); }, 380);
  fillTip(el); tip.hidden = false; placeTip(e.clientX, e.clientY);
  clearTimeout(tipTimer); tipTimer = setTimeout(() => { tip.hidden = true; }, 2600);
});
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, e => { if (e.pointerType === 'touch') { clearTimeout(touchTimer); hideBig(); } });
document.addEventListener('contextmenu', e => { if (infoOf(e.target)) e.preventDefault(); });

/* ---------- chat & reactions ---------- */
function renderChat() {
  const log = $('#chatLog'), near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  const items = Object.entries(st.chat).filter(([, m]) => m && typeof m === 'object').sort((a, b) => (a[1].ts || 0) - (b[1].ts || 0) || (a[0] < b[0] ? -1 : 1)).slice(-120);
  const RX = { yes: `<span class="pill yes">✓ ${esc(t('yes'))}</span>`, no: `<span class="pill no">✗ ${esc(t('no'))}</span>`, maybe: `<span class="pill maybe">? ${esc(t('maybe'))}</span>` };
  log.innerHTML = items.map(([, m]) => {
    if (m.type === 'sys') return `<div class="msg sys">${esc(m.k ? t(m.k, m.p || {}) : m.text)}</div>`;
    const gm = adm?.badge(m.pid) || '';
    if (RX[m.type]) return `<div class="msg react"><b>${esc(m.name)}</b>${gm}${RX[m.type]}</div>`;
    if (m.type === 'guess') return `<div class="msg guess${m.ok ? ' ok' : ''}">${safeUrl(m.img) ? `<img src="${esc(safeUrl(m.img))}" alt="" ${infoAttrs({ name: m.text, img: m.img, anime: m.ganime })}>` : ''}<span><b>${esc(m.name)}</b>${gm} ${esc(t('guessed'))} <b>${esc(m.text)}</b>${m.ganime ? `<small>${esc(m.ganime)}</small>` : ''}<em>${esc(t(m.ok ? 'correct' : 'wrong'))}</em></span></div>`;
    return `<div class="msg"><b>${esc(m.name)}</b>${gm}<b>:</b> ${esc(m.text)}</div>`;
  }).join('');
  if (near || st.chatSeen === null) log.scrollTop = log.scrollHeight;
  const firstLoad = st.chatSeen === null; st.chatSeen ??= new Set();
  for (const [key, m] of items) {
    if (st.chatSeen.has(key)) continue; st.chatSeen.add(key);
    if (!firstLoad && m.type === 'msg' && okKey(m.pid || '')) bubble(m.pid, m.text);
  }
}
function bubble(k, text) {
  const slot = slotOf(k); if (!slot) return;
  slot.querySelector('.bubble')?.remove();
  const b = document.createElement('div'); b.className = 'bubble'; b.textContent = text; slot.prepend(b);
  setTimeout(() => b.remove(), 6000);
}
$('#chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('#chatIn').value.trim().slice(0, 120); if (!v || !st.code) return;
  if (adm.banned()) return toast(t('bannedMsg'));
  $('#chatIn').value = ''; say('msg', { text: v });
});
let rxAt = 0;
document.querySelector('.reacts').addEventListener('click', e => {
  const b = e.target.closest('[data-rx]'); if (!b || !st.code || Date.now() - rxAt < 350) return;
  rxAt = Date.now();
  net.set(R(`players/${pid}/rx`), { t: b.dataset.rx, ts: Date.now() });
  say(b.dataset.rx);
});

/* ---------- game flow ---------- */
$('#startBtn').addEventListener('click', async () => {
  if (!amHost()) return;
  const info = st.info, ps = online();
  if (ps.length < 2) return;
  try { await loadData(); } catch (e) { return toast(errText(e)); }
  const cap = poolSize(optsOf(info));
  if (cap !== null && cap < ps.length) return toast(t('notEnough', { n: ps.length, c: cap }));
  $('#startBtn').disabled = true;
  const reset = { 'info/status': 'rolling', game: { progress: 0, n: ps.length }, chat: null };
  for (const k of Object.keys(st.players)) Object.assign(reset, { [`players/${k}/char`]: null, [`players/${k}/solved`]: null, [`players/${k}/place`]: null, [`players/${k}/turns`]: 0, [`players/${k}/rx`]: null });
  await net.update(`rooms/${st.code}`, reset);
  let chars;
  try { chars = await rollCharacters(ps.length, optsOf(info), i => net.set(R('game/progress'), i)); }
  catch (e) { toast(errText(e)); await net.update(`rooms/${st.code}`, { 'info/status': 'lobby', game: null }); return; }
  const order = ps.map(([k]) => k).sort(() => Math.random() - 0.5);
  const upd = { 'info/status': 'playing', game: { turn: order[0], order: order.join(','), solved: 0, gid: Math.random().toString(36).slice(2, 10) } };
  ps.forEach(([k], i) => { upd[`players/${k}/char`] = chars[i]; });
  await net.update(`rooms/${st.code}`, upd);
  sys('sStart', { name: st.players[order[0]]?.name });
});
function nextTurn(from, done = new Set()) {
  const order = (st.game?.order || '').split(','), P = st.players, i = order.indexOf(from);
  for (let s = 1; s <= order.length; s++) {
    const k = order[(i + s) % order.length];
    if (P[k] && P[k].online !== false && !P[k].solved && !done.has(k)) return k;
  }
  return null;
}
async function advanceFrom(cur, upd = {}, done = new Set()) {
  upd[`players/${cur}/turns`] = (st.players[cur]?.turns || 0) + 1;
  const nx = nextTurn(cur, done);
  if (nx) upd['game/turn'] = nx; else { upd['info/status'] = 'ended'; upd['game/endedAt'] = Date.now(); }
  await net.update(`rooms/${st.code}`, upd);
  if (nx && nx !== cur) sys('sTurn', { name: st.players[nx]?.name });
  if (!nx) sys('sAllDone');
}
$('#endTurnBtn').addEventListener('click', () => {
  const g = st.game; if (!g || st.info.status !== 'playing') return;
  if (g.turn === pid || amHost()) advanceFrom(g.turn);
});
$('#endGameBtn').addEventListener('click', async () => { if (amHost()) { await net.update(`rooms/${st.code}`, { 'info/status': 'ended', 'game/endedAt': Date.now() }); sys('sHostEnded'); } });

/* guess dialog with instant search over anime.json */
// My wrong guesses this game, read back from the room chat (so they survive a reload and reset with a new game).
function myWrongGuesses() {
  const ids = new Set(), names = new Set();
  for (const m of Object.values(st.chat || {})) {
    if (!m || m.type !== 'guess' || m.pid !== pid || m.ok) continue;
    if (m.gid != null) ids.add(+m.gid);
    if (m.text) names.add(String(m.text).toLowerCase());
  }
  return { ids, names };
}
const GPAGE = 30;
let guessSel = null, searchT, suggs = [], guessShown = 0, guessQ = null;
$('#guessBtn').addEventListener('click', () => {
  guessSel = null; suggs = []; $('#guessIn').value = ''; $('#sugg').innerHTML = ''; $('#guessErr').textContent = '';
  $('#dlgGuess').showModal(); $('#guessIn').focus();
});
function suggRow(c) {
  return `<button type="button" data-id="${+c.id}" data-name="${esc(c.name)}">${safeUrl(c.img) ? `<img src="${esc(safeUrl(c.img))}" alt="" loading="lazy">` : ''}<span>${esc(c.name)}${c.alt ? `<small>${esc(c.alt)}</small>` : ''}</span></button>`;
}
async function renderSugg(more = false) {
  const q = $('#guessIn').value.trim(), box = $('#sugg');
  if (!more || q !== guessQ) { guessShown = 0; guessQ = q; suggs = []; }
  if (q.length < 2) { box.innerHTML = ''; return; }
  let res;
  try { res = await searchCharacters(q, { offset: guessShown, limit: GPAGE, exclude: myWrongGuesses().ids }); }
  catch { box.innerHTML = `<p class="note">${esc(t('searchFail'))}</p>`; return; }
  if ($('#guessIn').value.trim() !== q) return;
  let prev = guessShown ? suggs[suggs.length - 1]?.group ?? null : undefined, html = '';
  for (const c of res.items) {
    const g = c.group ?? null;
    if (g !== prev) {
      if (g) html += `<div class="sgHead">${esc(t('sgGroup', { t: g, n: c.groupCount }))}</div>`;
      else if (res.items.some(x => x.group)) html += `<div class="sgHead">${esc(t('sgNames'))}</div>`;
      prev = g;
    }
    html += suggRow(c);
  }
  box.querySelector('.moreBtn')?.remove();
  if (!guessShown) box.innerHTML = res.total ? html : `<p class="note">${esc(t('notInList'))}</p>`;
  else box.insertAdjacentHTML('beforeend', html);
  suggs.push(...res.items); guessShown += res.items.length;
  const left = res.total - guessShown;
  if (left > 0) box.insertAdjacentHTML('beforeend', `<button type="button" class="moreBtn">${esc(t('showMoreC', { n: left }))}</button>`);
}
$('#guessIn').addEventListener('input', () => {
  guessSel = null; $('#guessErr').textContent = ''; clearTimeout(searchT);
  searchT = setTimeout(() => renderSugg(false), 150);
});
$('#sugg').addEventListener('click', e => {
  if (e.target.closest('.moreBtn')) { renderSugg(true); return; }
  const b = e.target.closest('button[data-id]'); if (!b) return;
  guessSel = suggs.find(c => +c.id === +b.dataset.id) || null; $('#guessIn').value = b.dataset.name;
  $('#sugg').querySelectorAll('button[data-id]').forEach(x => x.classList.toggle('sel', x === b));
});
$('#guessForm').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('#guessIn').value.trim();
  if (!text) { $('#guessErr').textContent = t('guessEmpty'); return; }
  const me = st.players[pid], g = st.game;
  if (!me?.char || g?.turn !== pid || st.info.status !== 'playing') { $('#dlgGuess').close(); return; }
  const pick = guessSel && guessSel.name === text ? guessSel : null;
  const ok = isCorrectGuess(text, pick?.id, me.char);
  let gx = ok ? { id: me.char.id, name: me.char.name, img: me.char.img || '', anime: me.char.anime || '' } : pick;
  if (!gx) { try { gx = await findCharacter(text); } catch {} }
  if (!ok) {   // same wrong answer twice: warn, keep the dialog open, don't spend the turn
    const w = myWrongGuesses();
    if ((gx && w.ids.has(+gx.id)) || w.names.has((gx?.name || text).toLowerCase())) { $('#guessErr').textContent = t('alreadyGuessed', { name: gx?.name || text }); return; }
  }
  $('#dlgGuess').close();
  const gid = gx?.id != null && Number.isFinite(+gx.id) ? +gx.id : null;
  gx = gx ? { name: String(gx.name).slice(0, 60), img: safeUrl(gx.img), anime: String(gx.anime || '').slice(0, 80) } : { name: text.slice(0, 60), img: '', anime: '' };
  await say('guess', { text: gx.name, ok, img: gx.img, ganime: gx.anime, gid });
  if (ok) {
    const place = await net.tx(R('game/solved'), c => (c || 0) + 1);
    await net.set(R(`players/${pid}/rx`), { t: 'happy', ts: Date.now(), g: gx });
    await advanceFrom(pid, { [`players/${pid}/solved`]: true, [`players/${pid}/place`]: place || 1 }, new Set([pid]));
  } else {
    await net.set(R(`players/${pid}/rx`), { t: 'sad', ts: Date.now(), g: gx });
    await advanceFrom(pid);
  }
});

function showResults() {
  const P = st.players;
  const list = Object.entries(P).filter(([k, p]) => okKey(k) && p?.char)
    .sort((a, b) => (a[1].place || 99) - (b[1].place || 99) || (a[1].turns || 0) - (b[1].turns || 0));
  $('#resultList').innerHTML = list.map(([k, p]) => `<li><div class="res">${safeUrl(p.char.img) ? `<img src="${esc(safeUrl(p.char.img))}" alt="" ${infoAttrs(p.char)}>` : ''}<div><b>${esc(p.name)}${k === pid ? ' ' + esc(t('you')) : ''}</b>${adm?.badge(k) || ''} ${esc(t('isChar'))} <b>${esc(p.char.name)}</b><small>${esc(p.char.anime)} · Top #${+p.char.rank || '?'} · ${esc(p.solved ? t('resSolved', { place: +p.place, turns: +p.turns || 0 }) : t('resNot'))}</small></div></div></li>`).join('');
  $('#againBtn').hidden = !amHost();
  if (!$('#dlgResult').open) $('#dlgResult').showModal();
}
async function playAgain() {
  if (!amHost()) return;
  const upd = { 'info/status': 'lobby', game: null, chat: null };
  for (const k of Object.keys(st.players)) Object.assign(upd, { [`players/${k}/char`]: null, [`players/${k}/solved`]: null, [`players/${k}/place`]: null, [`players/${k}/turns`]: null, [`players/${k}/rx`]: null });
  await net.update(`rooms/${st.code}`, upd);
}
$('#againBtn').addEventListener('click', playAgain);
$('#again2Btn').addEventListener('click', playAgain);
$('#viewResBtn').addEventListener('click', () => { if (st.info?.status === 'ended') showResults(); });

/* ---------- private notebook (this browser only, one per room) ---------- */
const ta = $('#noteTa'), gutter = $('#noteGutter'), mirror = $('#noteMirror');
const noteKey = () => 'agw-note-' + (st.code || '');
let noteSaveT, numT;
function numberLines() {   // one number per real line, tall enough for lines that wrap
  const lines = ta.value.split('\n');
  mirror.style.width = Math.max(0, ta.clientWidth - 24) + 'px';
  mirror.innerHTML = lines.map(l => `<div>${esc(l) || '&#8203;'}</div>`).join('');
  const hs = [...mirror.children].map(d => d.offsetHeight || 24);
  gutter.innerHTML = hs.map((h, i) => `<div style="height:${h}px">${i + 1}</div>`).join('') + '<div style="height:40px"></div>';
  gutter.scrollTop = ta.scrollTop;
}
const renumber = () => { cancelAnimationFrame(numT); numT = requestAnimationFrame(numberLines); };
function loadNote() { try { ta.value = localStorage.getItem(noteKey()) || ''; } catch { ta.value = ''; } renumber(); }
ta.addEventListener('input', () => {
  renumber(); clearTimeout(noteSaveT);
  noteSaveT = setTimeout(() => { try { localStorage.setItem(noteKey(), ta.value); } catch {} }, 250);
});
ta.addEventListener('scroll', () => { gutter.scrollTop = ta.scrollTop; });
new ResizeObserver(renumber).observe(ta);
function toggleNotes(open = $('#notePanel').hidden) {
  $('#notePanel').hidden = !open; $('#noteBtn').setAttribute('aria-expanded', String(open));
  if (open) { renumber(); ta.focus(); }
}
$('#noteBtn').addEventListener('click', () => toggleNotes());
$('#noteClose').addEventListener('click', () => toggleNotes(false));
function mark(sym) {   // put ✓/✗ at the start of the current line (replacing an old mark), or on a new line
  const v = ta.value;
  if (document.activeElement !== ta && v && !v.endsWith('\n')) ta.value = v + '\n';
  const pos = document.activeElement === ta ? ta.selectionStart : ta.value.length;
  const start = ta.value.lastIndexOf('\n', pos - 1) + 1;
  const rest = ta.value.slice(start).replace(/^[✓✗] /, '');
  const had = ta.value.length - start - rest.length;
  ta.value = ta.value.slice(0, start) + sym + ' ' + rest;
  ta.focus(); const c = Math.max(start + 2, pos - had + 2); ta.setSelectionRange(c, c);
  ta.dispatchEvent(new Event('input'));
}
$('#noteYes').addEventListener('mousedown', e => e.preventDefault());   // keep the caret in the textarea
$('#noteNo').addEventListener('mousedown', e => e.preventDefault());
$('#noteYes').addEventListener('click', () => mark('✓'));
$('#noteNo').addEventListener('click', () => mark('✗'));
$('#noteCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(ta.value); toast(t('noteCopied')); } catch {} });
let clearArmT = null;
$('#noteClear').addEventListener('click', e => {   // two taps: first arms, second clears
  const b = e.currentTarget;
  if (!clearArmT) { b.classList.add('danger'); b.textContent = t('noteClearConfirm'); clearArmT = setTimeout(disarm, 3000); return; }
  disarm(); ta.value = ''; ta.dispatchEvent(new Event('input')); ta.focus();
});
function disarm() { clearTimeout(clearArmT); clearArmT = null; const b = $('#noteClear'); b.classList.remove('danger'); b.textContent = t('noteClear'); }

/* ---------- accounts: sign-in, profile, stats ---------- */
const AUTH_ERR = { 'auth/invalid-email': 'aeEmail', 'auth/invalid-credential': 'aeCred', 'auth/wrong-password': 'aeCred', 'auth/user-not-found': 'aeCred',
  'auth/invalid-login-credentials': 'aeCred', 'auth/email-already-in-use': 'aeInUse', 'auth/weak-password': 'aeWeak', 'auth/popup-closed-by-user': 'aePopup',
  'auth/cancelled-popup-request': 'aePopup', 'auth/popup-blocked': 'aeBlocked', 'auth/too-many-requests': 'aeMany', 'auth/network-request-failed': 'aeNet',
  'auth/unauthorized-domain': 'aeDomain', 'auth/operation-not-allowed': 'aeNotAllowed', 'auth/credential-already-in-use': 'aeInUse' };
const authErr = e => (AUTH_ERR[e?.code] ? t(AUTH_ERR[e.code]) : t('aeOther', { code: e?.code || e?.message || '?' }));
const accountName = () => (profile?.name || auth?.user?.name || (auth?.user?.email || '').split('@')[0] || '').slice(0, 12);
async function loadProfile() {
  profile = null;
  if (!isGuest()) { try { profile = await net.get(`users/${pid}/profile`); } catch {} }
  renderAuth();
}
function renderAuth() {
  const u = auth?.user, box = $('#authBox'); if (!box) return;
  const busy = !!st.code;
  const inp = $('#nameIn');
  if (!u) {   // anonymous sign-in failed (switched off in Firebase): still offer signing in
    box.innerHTML = `<button id="loginBtn" class="btn small primary" ${busy ? 'disabled' : ''}>${esc(t('login'))}</button>`;
    if (!authReady) return;
    inp.value = ''; inp.readOnly = true;
    $('#nameNote').innerHTML = `<span class="authWarn">${esc(t('anonOff'))}</span> <button type="button" class="linkBtn" data-login>${esc(t('login'))}</button>`;
    return;
  }
  if (u.anon) box.innerHTML = `<button id="loginBtn" class="btn small primary" ${busy ? 'disabled' : ''} title="${esc(busy ? t('leaveFirst') : '')}">${esc(t('login'))}</button>`;
  else {
    const nm = accountName(), av = safeUrl(u.photo) ? `<img src="${esc(safeUrl(u.photo))}" alt="" referrerpolicy="no-referrer">` : esc((nm || '?').slice(0, 1).toUpperCase());
    box.innerHTML = `<button id="profileBtn" class="acctBtn" ${busy ? 'disabled' : ''} title="${esc(busy ? t('leaveFirst') : t('profile'))}"><span class="avatar">${av}</span><span class="acctName">${esc(nm)}</span></button>`;
  }
  if (u.anon) { inp.value = guestName(); inp.readOnly = true; $('#nameNote').innerHTML = `${esc(t('guestNote'))} <button type="button" class="linkBtn" data-login ${busy ? 'disabled' : ''}>${esc(t('login'))}</button>`; }
  else { if (inp.readOnly || !inp.value) inp.value = accountName(); inp.readOnly = false; $('#nameNote').textContent = ''; }
}
$('#nameIn').addEventListener('change', async () => {   // account names are saved to the profile, usable on every device
  if (isGuest()) return;
  const n = $('#nameIn').value.trim().slice(0, 12); if (!n) return;
  profile = { ...(profile || {}), name: n };
  try { await net.set(`users/${pid}/profile`, profile); } catch (e) { console.warn(e); }
  renderAuth();
});
document.addEventListener('click', e => {
  if (e.target.closest('#loginBtn,[data-login]')) openLogin();
  else if (e.target.closest('#profileBtn')) openProfile();
});
const lf = $('#loginForm');
function syncLogin() {
  const up = lf.lmode.value === 'up';
  $('#lNameWrap').hidden = !up; $('#forgotBtn').hidden = up;
  $('#lPass').autocomplete = up ? 'new-password' : 'current-password';
  $('#lSubmit').textContent = t(up ? 'signUpBtn' : 'signInBtn');
}
function openLogin() {
  if (st.code) return toast(t('leaveFirst'));
  $('#lErr').textContent = ''; $('#lMsg').textContent = ''; syncLogin();
  const g = window.AUTH_GOOGLE === true; $('#googleBtn').hidden = !g; $('#dlgLogin .orLine').hidden = !g;
  $('#dlgLogin').showModal();
}
lf.addEventListener('change', syncLogin);
const loggedIn = u => { $('#dlgLogin').close(); toast(t('welcome', { name: accountName() || u.name || u.email })); };
$('#googleBtn').addEventListener('click', async () => {
  $('#lErr').textContent = '';
  try { const u = await auth.google(); await loadProfile(); loggedIn(u); } catch (e) { $('#lErr').textContent = authErr(e); }
});
lf.addEventListener('submit', async e => {
  e.preventDefault(); $('#lErr').textContent = ''; $('#lMsg').textContent = '';
  const up = lf.lmode.value === 'up', email = $('#lEmail').value.trim(), pass = $('#lPass').value, name = $('#lName').value.trim().slice(0, 12);
  if (!email) return ($('#lErr').textContent = t('needEmail'));
  if (up && !name) return ($('#lErr').textContent = t('needDisplayName'));
  $('#lSubmit').disabled = true;
  try {
    const u = up ? await auth.signUp(name, email, pass) : await auth.signIn(email, pass);
    if (up) { profile = { name }; try { await net.set(`users/${u.uid}/profile`, profile); } catch {} }
    await loadProfile(); loggedIn(u);
  } catch (err) { $('#lErr').textContent = authErr(err); }
  $('#lSubmit').disabled = false;
});
$('#forgotBtn').addEventListener('click', async () => {
  $('#lErr').textContent = ''; $('#lMsg').textContent = '';
  const email = $('#lEmail').value.trim(); if (!email) return ($('#lErr').textContent = t('needEmail'));
  try { await auth.reset(email); $('#lMsg').textContent = t('resetSent', { email }); } catch (err) { $('#lErr').textContent = authErr(err); }
});
async function openProfile() {
  if (st.code) return toast(t('leaveFirst'));
  const u = auth.user, nm = accountName();
  $('#pAvatar').innerHTML = safeUrl(u.photo) ? `<img src="${esc(safeUrl(u.photo))}" alt="" referrerpolicy="no-referrer">` : esc((nm || '?').slice(0, 1).toUpperCase());
  $('#pName').textContent = nm; $('#pEmail').textContent = u.email || ''; $('#pUid').textContent = u.uid;
  let s = null; try { s = await net.get(`users/${pid}/stats`); } catch {}
  s ||= { games: 0, solved: 0, firsts: 0, turns: 0 };
  const avg = s.solved ? (s.turns / s.solved).toFixed(1) : '–';
  $('#statGrid').innerHTML = [['sGames', s.games], ['sSolved', s.solved], ['sFirsts', s.firsts], ['sAvg', avg]]
    .map(([k, v]) => `<div><b>${esc(v)}</b><span>${esc(t(k))}</span></div>`).join('');
  $('#dlgProfile').showModal();
}
$('#uidCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(auth.user.uid); toast(t('uidCopied')); } catch { toast(auth.user.uid); } });
$('#signOutBtn').addEventListener('click', async () => { $('#dlgProfile').close(); await auth.signOut(); profile = null; toast(t('signedOut')); });
// Each signed-in player records their own result once per game. The database rules check every number
// against the finished room (played in it, really solved, really first, +1 game only), so it can't be edited freely.
async function recordStats() {
  if (isGuest()) return;
  const me = st.players[pid], g = st.game, path = `users/${pid}/stats`;
  if (!me?.char || !g?.endedAt || !String(g.order || '').includes(',')) return;
  const key = st.code + ':' + g.endedAt;
  if (st.statsKey === key) return;
  st.statsKey = key;
  try {
    let cur = await net.get(path);
    if (!cur) { cur = { games: 0, solved: 0, firsts: 0, turns: 0, lastAt: 0, lastRoom: 'none' }; await net.set(path, cur); }
    if (+g.endedAt <= +cur.lastAt) return;   // already counted
    await net.set(path, { games: cur.games + 1, solved: cur.solved + (me.solved ? 1 : 0), firsts: cur.firsts + (+me.place === 1 ? 1 : 0),
      turns: cur.turns + (me.solved ? (+me.turns || 0) : 0), lastAt: +g.endedAt, lastRoom: st.code });
  } catch (e) { console.warn('stats not saved', e); }
}

/* ---------- language ---------- */
function setModeTag() {
  if (!net) return;
  $('#modeTag').textContent = t(net.mode === 'firebase' ? 'modeOnline' : 'modeLocal');
  $('#modeTag').title = net.mode === 'firebase' ? '' : t('modeLocalTip');
}
onLang(() => {
  setModeTag(); renderRooms(); renderAuth(); adm?.rerender(); if ($('#dlgLogin').open) syncLogin();
  if (st.code) { st.poolKey = ''; onState(); renderChat(); if ($('#dlgResult').open) showResults(); }
  if ($('#dlgCreate').open) { syncDialog(); renderChips(); renderPickList(); }
});

/* ---------- boot ---------- */
(async () => {
  mountLangButtons($('#langs'));
  applyI18n();
  loadData().then(() => { if (st.code) onState(); }).catch(e => toast(errText(e)));
  net = await createNet();
  setModeTag();
  adm = createAdmin({ net, $, esc, toast, getPid: () => pid, joinRoom: c => joinRoom(c), onChange: why => {
    if (why === 'ban' && adm.banned() && st.code) {   // banned while in a room: step out
      const code = st.code; st.leaving = true; net.remove(`rooms/${code}/players/${pid}`).catch(() => {}); leaveLocal(t('bannedMsg'));
    }
    if (st.code) { onState(); renderChat(); }
  } });
  auth = await createAuth(net);
  await auth.ready();
  authReady = true;
  if (!auth.user) { renderAuth(); toast(t('anonOff')); }   // anonymous sign-in is off in the Firebase console
  auth.onChange(u => { if (st.code && u?.uid !== pid) return; pid = u?.uid || null; adm.watchMe(pid); loadProfile(); });
  net.on('roomIndex', v => { roomIndex = v || {}; renderRooms(); });
  setInterval(renderRooms, 30000);
  net.onConnected(c => { if (c && st.code && st.players[pid]) { net.set(R(`players/${pid}/online`), true); net.onDisconnect(R(`players/${pid}/online`), false); st.hostIdx = false; syncIndex(true); } });
  const h = location.hash.slice(1).toUpperCase();
  if (/^[A-Z0-9]{6}$/.test(h)) {
    $('#search').value = h; renderRooms();
    await loadProfile();
    if ($('#nameIn').value.trim()) joinRoom(h); else toast(t('hashHint'));
  }
  $('#logo').addEventListener('click', e => { e.preventDefault(); });
})();
