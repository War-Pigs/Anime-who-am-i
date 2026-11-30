// Admin (GM) tools. Who is an admin lives at admins/{uid}: true, set only in the Firebase console
// (the rules allow no writes to it from the game). Admins can see every room, close rooms, kick, ban,
// and post an announcement that everyone sees. Bans live at bans/{uid}; announcements at announce.
import { t } from './i18n.js?v=15';

const fmtDate = ms => { try { return new Date(ms).toLocaleString(); } catch { return ''; } };
const DUR = { '10m': 600000, '1h': 3600000, 'forever': 0 };

export function createAdmin({ net, $, esc, toast, getPid, joinRoom, onChange }) {
  const S = { admins: {}, ban: null, ann: null, rooms: null, bans: null, tab: 'rooms', annT: null };
  let unBan = null, watched = undefined;
  const isAdmin = k => !!k && S.admins?.[k] === true;
  const me = () => isAdmin(getPid());

  net.on('admins', v => { S.admins = v && typeof v === 'object' ? v : {}; syncBtn(); onChange('admins'); });
  net.on('announce', v => { S.ann = v && typeof v === 'object' ? v : null; renderAnn(); if ($('#dlgAdmin').open && S.tab === 'ann') renderTab(); });

  function watchMe(pid) {
    if (pid === watched) return;
    watched = pid; unBan?.(); unBan = null; S.ban = null; renderBanBar();
    if (pid) unBan = net.on(`bans/${pid}`, v => { S.ban = v || null; renderBanBar(); onChange('ban'); });
    syncBtn();
  }
  function syncBtn() {
    const b = $('#adminBtn'); if (!b) return;
    b.hidden = !me();
    if (!me() && $('#dlgAdmin').open) $('#dlgAdmin').close();
  }

  /* ----- bars everyone sees ----- */
  function renderAnn() {
    const bar = $('#annBar'), a = S.ann;
    clearTimeout(S.annT);
    let gone = true;
    if (a && a.text && (!+a.until || +a.until > Date.now())) {
      let dis; try { dis = localStorage.getItem('agw-ann-off'); } catch {}
      gone = dis === String(a.at);
      if (+a.until) S.annT = setTimeout(renderAnn, Math.min(+a.until - Date.now() + 50, 2 ** 31 - 1));
    }
    bar.hidden = gone;
    if (!gone) bar.querySelector('p').textContent = a.text;
  }
  $('#annClose').addEventListener('click', () => { try { localStorage.setItem('agw-ann-off', String(S.ann?.at)); } catch {} renderAnn(); });
  function renderBanBar() {
    const bar = $('#banBar');
    bar.hidden = !S.ban;
    if (S.ban) bar.textContent = S.ban.reason ? t('bannedBarR', { r: S.ban.reason }) : t('bannedBar');
  }

  /* ----- badge after a name ----- */
  const badge = k => (isAdmin(k) ? ` <span class="gm" title="Game Master">⚜ GM</span>` : '');

  /* ----- panel ----- */
  $('#adminBtn').addEventListener('click', () => { if (!me()) return; $('#dlgAdmin').showModal(); setTab(S.tab); });
  $('#admTabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); });
  function setTab(tab) {
    S.tab = tab;
    document.querySelectorAll('#admTabs [data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    if (tab === 'rooms') loadRooms(); else if (tab === 'bans') loadBans(); else renderTab();
  }
  async function loadRooms() { $('#admBody').innerHTML = `<p class="note">${esc(t('admLoading'))}</p>`; try { S.rooms = (await net.get('rooms')) || {}; } catch (e) { S.rooms = {}; toast(t('admNoPerm')); } if (S.tab === 'rooms') renderTab(); }
  async function loadBans() { $('#admBody').innerHTML = `<p class="note">${esc(t('admLoading'))}</p>`; try { S.bans = (await net.get('bans')) || {}; } catch (e) { S.bans = {}; toast(t('admNoPerm')); } if (S.tab === 'bans') renderTab(); }

  function renderTab() {
    const body = $('#admBody');
    if (S.tab === 'rooms') {
      const rows = Object.entries(S.rooms || {}).filter(([c, r]) => /^[A-Z0-9]{6}$/.test(c) && r?.info)
        .sort((a, b) => (b[1].info.created || 0) - (a[1].info.created || 0));
      body.innerHTML = `<div class="admBar"><span>${esc(t('admRoomCount', { n: rows.length }))}</span><button type="button" class="btn small" data-act="reload">${esc(t('admReload'))}</button></div>` +
        (rows.length ? rows.map(([c, r]) => {
          const i = r.info, ps = Object.entries(r.players || {}).filter(([, p]) => p && typeof p === 'object');
          const vis = i.passHash ? '🔒' : i.hidden ? '🙈' : '🔓';
          const stt = t(i.status === 'lobby' ? 'waiting' : 'playingS');
          return `<div class="admRoom"><div class="admHead"><span class="ico" aria-hidden="true">${vis}</span><div><b>${esc(i.name)}</b><small>${esc(c)} · ${esc(stt)} · ${esc(t('admPlayersN', { n: ps.filter(([, p]) => p.online !== false).length }))}</small></div>
            <button type="button" class="btn small" data-act="join" data-code="${esc(c)}">${esc(t('admJoin'))}</button>
            <button type="button" class="btn small dangerBtn" data-act="close" data-code="${esc(c)}">${esc(t('admClose'))}</button></div>
            <ul class="admPlayers">${ps.map(([k, p]) => `<li><span>${k === i.host ? '👑 ' : ''}${esc(p.name)}${p.acct ? ' ✓' : ''}${badge(k)}${p.online === false ? ` <small>(${esc(t('admOffline'))})</small>` : ''}</span>${isAdmin(k) || k === getPid() ? '' :
              `<span class="admActs"><button type="button" data-act="kick" data-code="${esc(c)}" data-uid="${esc(k)}">${esc(t('kick'))}</button><button type="button" class="ban" data-act="ban" data-code="${esc(c)}" data-uid="${esc(k)}">${esc(t('admBan'))}</button></span>`}</li>`).join('') || `<li class="note">${esc(t('admEmpty'))}</li>`}</ul></div>`;
        }).join('') : `<div class="empty">${esc(t('noRooms'))}</div>`);
    } else if (S.tab === 'bans') {
      const rows = Object.entries(S.bans || {}).filter(([, b]) => b && typeof b === 'object').sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
      body.innerHTML = `<div class="admBar"><span>${esc(t('admBanCount', { n: rows.length }))}</span><button type="button" class="btn small" data-act="reloadBans">${esc(t('admReload'))}</button></div>` +
        (rows.length ? `<ul class="admPlayers">${rows.map(([k, b]) => `<li><span><b>${esc(b.name)}</b><small>${esc(b.reason || t('admNoReason'))} · ${esc(fmtDate(b.at))}</small></span><span class="admActs"><button type="button" data-act="unban" data-uid="${esc(k)}">${esc(t('admUnban'))}</button></span></li>`).join('')}</ul>`
          : `<div class="empty">${esc(t('admNoBans'))}</div>`);
    } else {
      const a = S.ann, live = a && a.text && (!+a.until || +a.until > Date.now());
      body.innerHTML = `<label class="fld"><span>${esc(t('admAnnText'))}</span><textarea id="annIn" maxlength="200" rows="3" placeholder="${esc(t('admAnnPh'))}"></textarea></label>
        <label class="fld"><span>${esc(t('admAnnDur'))}</span><select id="annDur"><option value="10m">${esc(t('admD10m'))}</option><option value="1h" selected>${esc(t('admD1h'))}</option><option value="forever">${esc(t('admDForever'))}</option></select></label>
        <div class="dlgBtns left"><button type="button" class="btn primary" data-act="post">${esc(t('admPost'))}</button>${live ? `<button type="button" class="btn ghost" data-act="unpost">${esc(t('admUnpost'))}</button>` : ''}</div>
        <p class="note">${live ? esc(t('admAnnNow', { text: a.text, until: +a.until ? fmtDate(+a.until) : t('admDForever') })) : esc(t('admAnnNone'))}</p>`;
    }
  }

  // Close: first tap arms the button, second tap closes.
  let armed = null, armT = null;
  const disarm = () => { clearTimeout(armT); armed = null; renderTab(); };
  $('#admBody').addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b || !me()) return;
    const { act, code, uid } = b.dataset;
    if (act === 'reload') return loadRooms();
    if (act === 'reloadBans') return loadBans();
    if (act === 'join') { $('#dlgAdmin').close(); return joinRoom(code); }
    if (act === 'close') {
      if (armed !== code) { clearTimeout(armT); if (armed) renderTab(); armed = code; const nb = $('#admBody').querySelector(`[data-act="close"][data-code="${code}"]`); nb.textContent = t('admCloseSure'); nb.classList.add('armed'); armT = setTimeout(disarm, 3000); return; }
      clearTimeout(armT); armed = null;
      await closeRoom(code); toast(t('admClosed', { code })); return loadRooms();
    }
    if (act === 'kick') { await kick(code, uid, 'sKickedGM'); toast(t('admKickedT')); return loadRooms(); }
    if (act === 'ban') return openBan(code, uid);
    if (act === 'unban') { await net.remove(`bans/${uid}`).catch(err => toast(err.message)); toast(t('admUnbanned')); return loadBans(); }
    if (act === 'post') {
      const text = $('#annIn').value.trim().slice(0, 200); if (!text) return toast(t('admAnnEmpty'));
      const d = DUR[$('#annDur').value] ?? 3600000, at = Date.now();
      try { await net.set('announce', { text, at, until: d ? at + d : 0, by: getPid() }); toast(t('admPosted')); } catch (err) { toast(t('admNoPerm')); }
      return renderTab();
    }
    if (act === 'unpost') { await net.remove('announce').catch(() => toast(t('admNoPerm'))); return renderTab(); }
  });

  async function sysTo(code, k, p) { try { await net.push(`rooms/${code}/chat`, { type: 'sys', k, p, ts: Date.now() }); } catch {} }
  async function kick(code, uid, key) {
    const name = (await net.get(`rooms/${code}/players/${uid}/name`).catch(() => null)) || '?';
    try { await net.remove(`rooms/${code}/players/${uid}`); } catch { toast(t('admNoPerm')); return; }
    await sysTo(code, key, { name });
  }
  // Tell everyone first (they leave with a message), then delete piece by piece.
  async function closeRoom(code) {
    try { await net.set(`rooms/${code}/info/closed`, true); } catch { toast(t('admNoPerm')); return; }
    await new Promise(r => setTimeout(r, 1200));
    const players = (await net.get(`rooms/${code}/players`).catch(() => null)) || {};
    const upd = { info: null, game: null, chat: null };
    for (const k of Object.keys(players)) upd[`players/${k}`] = null;
    try { await net.update(`rooms/${code}`, upd); } catch (e) { console.warn(e); }
    await net.remove(`roomIndex/${code}`).catch(() => {});
  }

  /* ----- ban dialog ----- */
  let banTarget = null;
  async function openBan(code, uid) {
    const name = (await net.get(`rooms/${code}/players/${uid}/name`).catch(() => null)) || '?';
    banTarget = { code, uid, name };
    $('#banWho').textContent = t('admBanWho', { name });
    $('#banReason').value = ''; $('#dlgBan').showModal(); $('#banReason').focus();
  }
  $('#banForm').addEventListener('submit', async e => {
    e.preventDefault(); if (!banTarget || !me()) return;
    const { code, uid, name } = banTarget; banTarget = null;
    const reason = $('#banReason').value.trim().slice(0, 120);
    try { await net.set(`bans/${uid}`, { name: String(name).slice(0, 30), reason, at: Date.now(), by: getPid() }); }
    catch { $('#dlgBan').close(); return toast(t('admNoPerm')); }
    $('#dlgBan').close();
    await kick(code, uid, 'sBanned');
    toast(t('admBannedT', { name })); loadRooms();
  });

  return {
    isAdmin, me, badge, watchMe,
    banned: () => !!S.ban,
    rerender() { renderAnn(); renderBanBar(); if ($('#dlgAdmin').open) setTab(S.tab); }
  };
}
