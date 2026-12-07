/* Treningsklokke – musikk fra Spotify
   Flyt: logg inn (PKCE, uten server) → velg spillelister → analyser tempo (BPM fra Deezer via ISRC)
   → under økta: hvert musikkavsnitt får sanger i riktig tempo som fyller tiden; Spotify-appen på telefonen spiller. */
{
const TK = window.TK = window.TK || {};
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ls = {
  get(k, d) { try { const v = localStorage.getItem('tk.' + k); return v ? JSON.parse(v) : d } catch (e) { return d } },
  set(k, v) { try { localStorage.setItem('tk.' + k, JSON.stringify(v)) } catch (e) {} },
  del(k) { try { localStorage.removeItem('tk.' + k) } catch (e) {} }
};
const INT = { rolig: 'Rolig', moderat: 'Moderat', hard: 'Hard', maks: 'Maks' };
const ORDER = ['rolig', 'moderat', 'hard', 'maks'];
const SCOPES = 'playlist-read-private playlist-read-collaborative user-read-playback-state user-modify-playback-state user-read-currently-playing';
const REDIRECT = location.origin + location.pathname;
const NOTE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 18V6l11-2v12" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="6.5" cy="18" r="2.8"/><circle cx="17.5" cy="16" r="2.8"/></svg>';

const M = Object.assign({
  on: true, clientId: '', sel: [], modes: {}, device: '', duck: true, duckTo: 30, startMid: false,
  ranges: { rolig: [95, 120], moderat: [120, 138], hard: [138, 158], maks: [158, 190] }
}, ls.get('mus', {}));
const saveM = () => ls.set('mus', M);
let tok = ls.get('sptok', null);           // {a, r, exp}
let lib = ls.get('lib', { at: '', tracks: [] });
let bpmCache = ls.get('bpm', {});          // spotifyId -> bpm (0 = ukjent)
let playlists = [], devices = [], busy = false, msg = '';
/* «Der Spotify spiller nå»: wifi-høyttalere (Google Cast) står ikke i Spotifys enhetsliste.
   Da sendes kommandoene uten enhets-id, og Spotify bruker enheten som spiller akkurat nå. */
const ACTIVE = 'ACTIVE';
const isAct = () => M.device === ACTIVE;
const devQ = pre => M.device && !isAct() ? pre + 'device_id=' + encodeURIComponent(M.device) : '';
const NO_ACT = 'Spotify spiller ikke på noen høyttaler nå – start en sang på høyttaleren i Spotify-appen, og prøv igjen';

/* ---------- Innlogging (PKCE) ---------- */
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rnd = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a).slice(0, n) };
async function login() {
  if (!M.clientId) return;
  const verifier = rnd(64), state = rnd(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem('tk.pkce', JSON.stringify({ verifier, state }));
  const q = new URLSearchParams({ response_type: 'code', client_id: M.clientId, scope: SCOPES, redirect_uri: REDIRECT,
    code_challenge_method: 'S256', code_challenge: challenge, state });
  location.href = 'https://accounts.spotify.com/authorize?' + q;
}
async function tokenReq(body) {
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: M.clientId, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error_description || j.error || 'Innlogging feilet (' + r.status + ')');
  tok = { a: j.access_token, r: j.refresh_token || tok?.r, exp: Date.now() + (j.expires_in - 60) * 1000 };
  ls.set('sptok', tok);
}
async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  let p = {}; try { p = JSON.parse(sessionStorage.getItem('tk.pkce') || '{}') } catch (e) {}
  history.replaceState(null, '', location.pathname + location.hash);
  if (q.get('error')) { msg = 'Spotify sa nei: ' + q.get('error'); return }
  if (!p.state || p.state !== q.get('state')) { msg = 'Innloggingen kunne ikke bekreftes. Prøv igjen.'; return }
  try { await tokenReq({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT, code_verifier: p.verifier }); $('musBox').open = true }
  catch (e) { msg = e.message }
  sessionStorage.removeItem('tk.pkce');
}
function logout() { tok = null; ls.del('sptok'); playlists = []; devices = []; ui() }

/* ---------- Spotify API ---------- */
async function api(path, opt = {}, retry = 2) {
  if (!tok) throw new Error('Ikke koblet til Spotify');
  if (Date.now() > tok.exp) await tokenReq({ grant_type: 'refresh_token', refresh_token: tok.r });
  const r = await fetch(path.startsWith('http') ? path : 'https://api.spotify.com/v1' + path, { ...opt,
    headers: { Authorization: 'Bearer ' + tok.a, ...(opt.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (r.status === 401 && retry) { tok.exp = 0; return api(path, opt, retry - 1) }
  if (r.status === 429 && retry) { await new Promise(f => setTimeout(f, (+r.headers.get('Retry-After') || 2) * 1000)); return api(path, opt, retry - 1) }
  if (r.status === 204 || r.status === 202) return null;
  const j = await r.json().catch(() => null);
  if (!r.ok) { const e = new Error((j?.error?.message || j?.error_description || 'Spotify-feil') + ' (' + r.status + ')'); e.status = r.status; e.reason = j?.error?.reason; throw e }
  return j;
}
async function loadPlaylists() {
  const out = []; let url = '/me/playlists?limit=50';
  while (url && out.length < 500) { const j = await api(url); out.push(...j.items.filter(Boolean)); url = j.next }
  playlists = out.map(p => ({ id: p.id, name: p.name, n: p.tracks?.total ?? p.items?.total ?? 0, own: p.owner?.display_name || '' }));
}
async function loadDevices() {
  const j = await api('/me/player/devices'); devices = j?.devices || [];
  if (!isAct() && !devices.some(d => d.id === M.device)) { const d = devices.find(d => d.is_active) || devices.find(d => d.type === 'Smartphone') || devices[0]; M.device = d?.id || ''; saveM() }
}
async function playlistTracks(id) {
  // Spotify har endret navn: /items med «item» (nytt) og /tracks med «track» (gammelt). Vi leser begge, uten feltfilter.
  const out = []; let url = `/playlists/${id}/items?limit=50`, tried = false;
  while (url) {
    let j;
    try { j = await api(url) } catch (e) {
      if (!tried && [400, 403, 404, 410].includes(e.status)) { tried = true; url = `/playlists/${id}/tracks?limit=50`; continue }
      throw e;
    }
    tried = true;
    for (const it of j.items || []) {
      const t = it.item || it.track;
      if (t && t.id && !t.is_local && (t.type || 'track') === 'track') out.push(t);
    }
    url = j.next;
  }
  return out;
}
/* ---------- Tempo (BPM) fra Deezer ---------- */
let jn = 0;
function jsonp(url) {
  return new Promise((ok, no) => {
    const cb = '__dz' + (++jn) + Date.now(), s = document.createElement('script');
    const done = v => { clearTimeout(t); delete window[cb]; s.remove(); v instanceof Error ? no(v) : ok(v) };
    const t = setTimeout(() => done(new Error('tidsavbrudd')), 9000);
    window[cb] = d => done(d);
    s.onerror = () => done(new Error('nettfeil'));
    s.src = url + (url.includes('?') ? '&' : '?') + 'output=jsonp&callback=' + cb;
    document.head.appendChild(s);
  });
}
const wait = ms => new Promise(f => setTimeout(f, ms));
async function findBpm(t) {
  const isrc = t.external_ids?.isrc;
  if (isrc) { const d = await jsonp('https://api.deezer.com/track/isrc:' + encodeURIComponent(isrc)); if (d && !d.error && d.bpm > 0) return Math.round(d.bpm); }
  const q = `artist:"${(t.artists?.[0]?.name || '').replace(/"/g, '')}" track:"${t.name.replace(/"/g, '')}"`;
  const s = await jsonp('https://api.deezer.com/search?limit=1&q=' + encodeURIComponent(q));
  const id = s?.data?.[0]?.id; if (!id) return 0;
  const d = await jsonp('https://api.deezer.com/track/' + id);
  return d?.bpm > 0 ? Math.round(d.bpm) : 0;
}
function classify(t) {
  const mode = M.modes[t.pl] || 'auto';
  if (mode !== 'auto') return mode;
  if (!t.bpm) return '';
  for (const k of [1, 2, .5]) { const b = t.bpm * k; for (const i of ORDER) { const [lo, hi] = M.ranges[i]; if (b >= lo && b < hi) return i } }
  return '';
}
async function analyse() {
  if (busy) return; busy = true; msg = '';
  const prog = (txt, f) => { const p = $('mProg'); if (p) { p.hidden = false; p.querySelector('i').style.width = (f * 100).toFixed(1) + '%'; $('mProgTxt').textContent = txt } };
  try {
    const all = new Map();
    for (const [n, id] of M.sel.entries()) {
      const pl = playlists.find(p => p.id === id);
      prog(`Henter sanger fra «${pl?.name || id}» …`, n / M.sel.length * .2);
      for (const t of await playlistTracks(id)) if (!all.has(t.id)) all.set(t.id, { id: t.id, uri: t.uri, name: t.name, ar: t.artists?.map(a => a.name).join(', ') || '', d: t.duration_ms, pl: id, _t: t });
    }
    const list = [...all.values()], todo = list.filter(t => !(t.id in bpmCache) && (M.modes[t.pl] || 'auto') === 'auto');
    let done = 0;
    const worker = async () => {
      while (todo.length) {
        const t = todo.shift();
        try { bpmCache[t.id] = await findBpm(t._t) } catch (e) { /* prøv igjen neste analyse */ }
        done++; if (done % 10 === 0) ls.set('bpm', bpmCache);
        prog(`Finner tempo: ${done} av ${done + todo.length} sanger`, .2 + .8 * done / (done + todo.length));
        await wait(450);   // Deezer tåler ca. 50 kall per 5 s; 3 parallelle × ≤3 kall
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    ls.set('bpm', bpmCache);
    lib = { at: new Date().toLocaleString('nb-NO', { dateStyle: 'short', timeStyle: 'short' }), tracks: list.map(({ _t, ...t }) => ({ ...t, bpm: bpmCache[t.id] || 0 })) };
    ls.set('lib', lib);
    if (!list.length) msg = 'Fant ingen sanger i de valgte spillelistene. Trykk «Sjekk musikk» og send meg resultatet.';
  } catch (e) { msg = 'Analysen stoppet: ' + e.message }
  busy = false; ui();
}
const counts = () => { const c = { rolig: 0, moderat: 0, hard: 0, maks: 0, '': 0 }; for (const t of lib.tracks) c[classify(t)]++; return c };

/* ---------- Under økta ---------- */
let segs = [], blocks = [], used = new Set(), cur = -1, baseVol = null, ducked = false, duckT = 0, poll = 0, active = false, curTracks = [];
const ready = () => M.on && tok && lib.tracks.length;
function planBlocks(list) {
  // Nytt musikkavsnitt når tempoet endres, eller når intervallet (eller det forrige) er langt (≥ 60 s).
  blocks = []; let b = null;
  list.forEach((s, k) => {
    if (s.t === 'ready') { s.b = -1; return }
    const prev = list[k - 1];
    let fresh;
    if (prev && prev.t === 'swap') fresh = false;                       // øvelsen fortsetter musikken som startet i byttet
    else if (s.t === 'swap') { const nx = s.to || list[k + 1] || s; const before = list[k - 1];
      fresh = !b || s.i !== b.i || nx.s >= 60 || (before && before.s >= 60) }
    else fresh = !b || s.i !== b.i || s.s >= 60 || (prev && prev.s >= 60);
    if (fresh) { b = { i: s.i, start: k, dur: 0 }; blocks.push(b) }
    b.dur += s.s; s.b = blocks.length - 1;
  });
}
const shuffle = a => { for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1));[a[k], a[j]] = [a[j], a[k]] } return a };
function pick(want, needSec) {
  const by = i => shuffle(lib.tracks.filter(t => classify(t) === i && !used.has(t.id)));
  const near = ORDER.slice().sort((a, b) => Math.abs(ORDER.indexOf(a) - ORDER.indexOf(want)) - Math.abs(ORDER.indexOf(b) - ORDER.indexOf(want)));
  let pool = [...by(want)], out = [], sum = 0;
  const fill = () => { while (pool.length && sum < needSec * 1000 + 5000 && out.length < 40) { const t = pool.shift(); out.push(t); used.add(t.id); sum += t.d } };
  fill();
  for (const i of near.slice(1)) { if (sum >= needSec * 1000) break; pool = by(i); fill() }
  if (sum < needSec * 1000) { pool = by(''); fill() }
  if (sum < needSec * 1000) { used.clear(); pool = shuffle(lib.tracks.filter(t => !out.includes(t))); fill() }
  return out;
}
async function playBlock(k, segIndex) {
  const b = blocks[k]; if (!b) return;
  let need = 0; for (let j = segIndex; j < segs.length && segs[j].b === k; j++) need += segs[j].s;
  const tr = pick(b.i, need); if (!tr.length) return;
  curTracks = tr; cur = k;
  try {
    await playUris(tr);
    status(tr[0]);
    clearTimeout(poll); poll = setTimeout(nowPlaying, 2500);
  } catch (e) { status(null, why(e)) }
}
const why = e => e.status === 403 && /premium/i.test(e.message + e.reason) ? 'Spotify krever Premium for å styre avspilling'
  : (e.reason === 'NO_ACTIVE_DEVICE' || e.status === 404) && isAct() ? NO_ACT
  : e.reason === 'NO_ACTIVE_DEVICE' || e.status === 404 ? 'Fant ikke Spotify – åpne Spotify-appen, trykk play og pause én gang, og prøv igjen'
  : 'Musikk: ' + e.message;
async function playUris(tr) {
  const body = JSON.stringify({ uris: tr.map(t => t.uri), position_ms: M.startMid ? Math.min(45000, Math.floor(tr[0].d / 4)) : 0 });
  const go = () => api('/me/player/play' + devQ('?'), { method: 'PUT', body });
  try { return await go() } catch (e) {
    if (!(e.status === 404 || e.reason === 'NO_ACTIVE_DEVICE') || isAct()) throw e;   // «spiller nå»: aldri bytt til telefonen i det stille
    M.device = ''; await loadDevices();                       // enhets-id kan ha endret seg: finn telefonen på nytt
    if (!M.device) throw e;
    await api('/me/player', { method: 'PUT', body: JSON.stringify({ device_ids: [M.device], play: false }) }).catch(() => {});
    await wait(700);
    return go();
  }
}
function status(t, err) {
  const el = $('np'); if (!el) return;
  if (err) { el.innerHTML = NOTE + '<span></span>'; el.lastChild.textContent = err; return }
  if (!t) { el.textContent = ''; return }
  el.innerHTML = NOTE + '<span></span>';
  el.lastChild.textContent = `${t.name} – ${t.ar}${t.bpm ? ' · ' + t.bpm + ' BPM' : ''}`;
}
async function nowPlaying() {
  if (!active) return;
  try {
    const j = await api('/me/player/currently-playing');
    const id = j?.item?.id, t = lib.tracks.find(x => x.id === id);
    if (t) status(t); else if (j?.item) status({ name: j.item.name, ar: j.item.artists?.map(a => a.name).join(', ') || '' });
  } catch (e) {}
  clearTimeout(poll); poll = setTimeout(nowPlaying, 10000);
}
async function setVol(v) { if (!M.device) return; try { await api(`/me/player/volume?volume_percent=${Math.round(v)}` + devQ('&'), { method: 'PUT' }) } catch (e) {} }

TK.onStart = async list => {
  active = !!ready(); segs = list; cur = -1; used.clear(); status(null);
  if (!active) {
    if (M.on && M.clientId) status(null, !tok ? 'Musikk: ikke koblet til Spotify (se «Musikk fra Spotify»)' : 'Musikk: ingen sanger analysert – velg spillelister og trykk «Analyser tempo»');
    return;
  }
  planBlocks(segs);
  try {
    await loadDevices();
    const d = isAct() ? (await api('/me/player').catch(() => null))?.device : devices.find(d => d.id === M.device);
    baseVol = d?.supports_volume !== false ? (d?.volume_percent ?? null) : null;
    const dev = devQ('&');
    api('/me/player/shuffle?state=false' + dev, { method: 'PUT' }).catch(() => {});
    api('/me/player/repeat?state=off' + dev, { method: 'PUT' }).catch(() => {});
    if (!M.device) status(null, 'Fant ikke Spotify – åpne Spotify-appen, trykk play og pause én gang, og prøv igjen');
    else if (isAct() && !d) status(null, NO_ACT);
  } catch (e) { status(null, 'Musikk: ' + e.message) }
};
TK.onSegment = (k, o) => {
  if (!active) return; const s = segs[k]; if (!s || s.b < 0) return;
  if (o.manual || s.b !== cur) playBlock(s.b, k);
};
TK.onPause = p => {
  if (!active) return;
  const dev = devQ('?');
  api(p ? '/me/player/pause' + dev : '/me/player/play' + dev, { method: 'PUT' }).catch(() => {});
};
const end = () => {
  if (!active) return; active = false; clearTimeout(poll); clearTimeout(duckT);
  const dev = devQ('?');
  setTimeout(() => api('/me/player/pause' + dev, { method: 'PUT' }).catch(() => {}), 3500);
  if (ducked && baseVol != null) setVol(baseVol); ducked = false;
};
TK.onFinish = end; TK.onStop = () => { end(); status(null) };
TK.duck = on => {
  if (!active || !M.duck || baseVol == null) return;
  clearTimeout(duckT);
  if (on && !ducked) { ducked = true; setVol(Math.min(baseVol, baseVol * M.duckTo / 100)) }
  if (!on && ducked) duckT = setTimeout(() => { ducked = false; setVol(baseVol) }, 600);
};

/* ---------- Oppsett-panel ---------- */
function ui() {
  const box = $('musUi'); if (!box) return;
  document.body.classList.toggle('mus', !!(M.on && tok));
  TK.rerender?.();
  const err = msg ? `<p class="mErr">${esc(msg)}</p>` : '';
  if (location.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    box.innerHTML = `<p class="note">Spotify krever at appen åpnes fra en https-adresse (f.eks. GitHub Pages), ikke som lokal fil.</p>`; return;
  }
  if (!M.clientId) {
    box.innerHTML = `${err}<ol class="mSteps">
      <li>Gå til <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a> og logg inn med Spotify-kontoen din.</li>
      <li>Trykk <b>Create app</b>. Navn: Treningsklokke. Under <b>Redirect URIs</b> limer du inn:<div class="mCopy"><code id="mRedir"></code><button class="btn" id="mCpR">Kopier</button></div>Kryss av for <b>Web API</b>, godta vilkårene og lagre.</li>
      <li>Kopier <b>Client ID</b> fra appen og lim den inn her:</li></ol>
      <div class="mRow"><input id="mCid" placeholder="Client ID" autocomplete="off" spellcheck="false"><button class="btn pri" id="mCidOk">Lagre</button></div>`;
    $('mRedir').textContent = REDIRECT;
    $('mCpR').onclick = async e => { try { await navigator.clipboard.writeText(REDIRECT); e.target.textContent = 'Kopiert' } catch (x) { e.target.textContent = 'Merk og kopier' } };
    $('mCidOk').onclick = () => { const v = $('mCid').value.trim(); if (/^[0-9a-f]{32}$/i.test(v)) { M.clientId = v; saveM(); msg = ''; ui() } else { msg = 'Client ID skal være 32 tegn (0–9, a–f).'; ui() } };
    return;
  }
  if (!tok) {
    box.innerHTML = `${err}<p class="note">Koble til, så kan klokka spille treningsmusikken din i riktig tempo. Krever Spotify Premium.</p>
      <div class="mRow"><button class="btn pri" id="mIn">Koble til Spotify</button><button class="btn" id="mReset">Endre Client ID</button></div>`;
    $('mIn').onclick = login; $('mReset').onclick = () => { M.clientId = ''; saveM(); ui() };
    return;
  }
  const c = counts(), tot = lib.tracks.length;
  box.innerHTML = `${err}
    <label class="ck mOn"><input type="checkbox" id="mOnCk"${M.on ? ' checked' : ''}> Spill musikk under økta</label>
    <h3>1. Spillelister med treningsmusikk</h3>
    <div id="mPl" class="mPl"><p class="note">Henter spillelister …</p></div>
    <div class="mRow"><button class="btn pri" id="mAn"${busy ? ' disabled' : ''}>Analyser tempo</button><span class="note" id="mLib">${tot ? `${tot} sanger analysert ${esc(lib.at)}` : 'Ikke analysert ennå'}</span></div>
    <div class="mProg" id="mProg" hidden><div><i></i></div><span id="mProgTxt"></span></div>
    ${tot ? `<div class="mCnt">${ORDER.map(i => `<span><b>${c[i]}</b> ${INT[i]}</span>`).join('')}<span><b>${c['']}</b> ukjent tempo</span></div>` : ''}
    <h3>2. Tempo (BPM) for hver intensitet</h3>
    <div class="mRng">${ORDER.map(i => `<label>${INT[i]}<span><input type="number" inputmode="numeric" data-r="${i}" data-x="0" value="${M.ranges[i][0]}">–<input type="number" inputmode="numeric" data-r="${i}" data-x="1" value="${M.ranges[i][1]}"></span></label>`).join('')}</div>
    <p class="note">Sanger med halvt eller dobbelt tempo teller også (80 BPM passer til 160). Velg intensitet per intervall i listen over.</p>
    <h3>3. Avspilling</h3>
    <div class="mRow"><select id="mDev" aria-label="Spotify-enhet"><option value="">Henter enheter …</option></select><button class="btn" id="mDevR">Oppdater</button></div>
    <p class="note">Åpne Spotify-appen på telefonen før du starter økta, ellers finner ikke klokka den. Wifi-høyttaler: start en sang på høyttaleren i Spotify-appen, og velg «Der Spotify spiller nå» her.</p>
    <label class="ck"><input type="checkbox" id="mDuck"${M.duck ? ' checked' : ''}> Skru ned musikken når klokka snakker</label>
    <label class="ck"><input type="checkbox" id="mMid"${M.startMid ? ' checked' : ''}> Start sangene et stykke inn (hopp over rolig intro)</label>
    <div class="mRow"><button class="btn pri" id="mDiag">Sjekk musikk</button><button class="btn" id="mTest">Test: spill en Hard-sang</button><button class="btn" id="mOut">Koble fra Spotify</button></div>`;
  $('mOnCk').onchange = e => { M.on = e.target.checked; saveM(); document.body.classList.toggle('mus', M.on); TK.rerender?.() };
  $('mAn').onclick = analyse;
  box.querySelectorAll('[data-r]').forEach(el => el.onchange = () => { const v = Math.max(40, Math.min(250, +el.value || 0)); M.ranges[el.dataset.r][+el.dataset.x] = v; saveM(); ui() });
  $('mDuck').onchange = e => { M.duck = e.target.checked; saveM() };
  $('mMid').onchange = e => { M.startMid = e.target.checked; saveM() };
  $('mDev').onchange = e => { M.device = e.target.value; saveM() };
  $('mDevR').onclick = () => devUi();
  $('mOut').onclick = logout;
  $('mDiag').onclick = diagnose;
  $('mTest').onclick = async () => {
    try {
      if (!lib.tracks.length) throw new Error('Ingen sanger analysert ennå – trykk «Analyser tempo» først.');
      await loadDevices(); used.clear();
      const tr = pick('hard', 240); if (!tr.length) throw new Error('Fant ingen sanger.');
      await playUris(tr); msg = 'Spiller nå: ' + tr[0].name + ' – ' + tr[0].ar + (tr[0].bpm ? ' · ' + tr[0].bpm + ' BPM' : '');
    } catch (e) { msg = e.status ? why(e) : e.message }
    ui();
  };
  plUi(); devUi(true);
}
async function diagnose() {
  const out = [], line = (ok, t) => out.push((ok ? 'OK – ' : 'FEIL – ') + t);
  const show = () => { msg = ''; const el = $('mDiagOut') || Object.assign(document.createElement('pre'), { id: 'mDiagOut', className: 'mDiag' }); $('musUi').prepend(el); el.textContent = out.join('\n') };
  line(location.protocol === 'https:', 'Adresse: ' + REDIRECT + ' (skal stå slik under Redirect URIs hos Spotify)');
  line(!!M.clientId, 'Client ID lagret'); line(!!tok, 'Innlogget i Spotify'); show();
  if (!tok) return;
  try { const me = await api('/me'); line(true, 'Konto: ' + (me.display_name || me.id) + (me.product ? ' – abonnement: ' + me.product : '')); if (me.product && me.product !== 'premium') line(false, 'Styring av avspilling krever Premium') }
  catch (e) { line(false, 'Kontoinfo: ' + e.message) } show();
  line(M.sel.length > 0, M.sel.length + ' spillelister valgt');
  const c = counts(); line(lib.tracks.length > 0, `${lib.tracks.length} sanger analysert (Rolig ${c.rolig}, Moderat ${c.moderat}, Hard ${c.hard}, Maks ${c.maks}, ukjent ${c['']})`);
  if (M.sel[0]) { try { const t = await playlistTracks(M.sel[0]); line(t.length > 0, `Les spilleliste: ${t.length} sanger` + (t[0] ? ` (f.eks. «${t[0].name}», ISRC ${t[0].external_ids?.isrc ? 'finnes' : 'mangler – tempo søkes på navn'})` : '')) } catch (e) { line(false, 'Les spilleliste: ' + e.message) } show() }
  try { const d = await jsonp('https://api.deezer.com/track/3135556'); line(d && d.bpm !== undefined, 'Tempo-kilde (Deezer) svarer') } catch (e) { line(false, 'Tempo-kilde (Deezer): ' + e.message) } show();
  try { if (!isAct()) M.device = ''; await loadDevices(); line(devices.length > 0, devices.length ? 'Enheter: ' + devices.map(d => d.name + (d.is_active ? ' (aktiv)' : '')).join(', ') : 'Ingen Spotify-enhet funnet – åpne Spotify-appen og trykk play/pause én gang') }
  catch (e) { line(false, 'Enheter: ' + e.message) } show();
  try { const p = await api('/me/player'); line(!!p?.device, p?.device ? 'Spotify spiller nå på: ' + p.device.name + ' (' + p.device.type + ')' + (p.device.supports_volume === false ? ' – lydstyrken kan ikke styres herfra' : '') : 'Spotify spiller ikke på noen enhet akkurat nå') }
  catch (e) { line(false, 'Spiller nå: ' + e.message) } show();
  devUi(true);
}
async function plUi() {
  const el = $('mPl'); if (!el) return;
  try { if (!playlists.length) await loadPlaylists() } catch (e) { el.innerHTML = `<p class="mErr">${esc(e.message)}</p>`; return }
  if (!playlists.length) { el.innerHTML = '<p class="note">Fant ingen spillelister på kontoen.</p>'; return }
  el.innerHTML = playlists.map(p => `<div class="mPi"><label class="ck"><input type="checkbox" data-p="${esc(p.id)}"${M.sel.includes(p.id) ? ' checked' : ''}><span><b></b><small>${p.n} sanger</small></span></label>
    <select data-m="${esc(p.id)}" aria-label="Tempo for spillelisten"><option value="auto">Finn tempo</option>${ORDER.map(i => `<option value="${i}"${M.modes[p.id] === i ? ' selected' : ''}>Alt er ${INT[i]}</option>`).join('')}</select></div>`).join('');
  el.querySelectorAll('.mPi').forEach((row, k) => row.querySelector('b').textContent = playlists[k].name);
  el.onchange = e => {
    const p = e.target.dataset.p, m = e.target.dataset.m;
    if (p) { M.sel = e.target.checked ? [...new Set([...M.sel, p])] : M.sel.filter(x => x !== p); saveM() }
    if (m) { M.modes[m] = e.target.value; saveM(); if (lib.tracks.length) ui() }
  };
}
async function devUi(quiet) {
  const el = $('mDev'); if (!el) return;
  try { await loadDevices() } catch (e) { if (!quiet) msg = e.message }
  el.innerHTML = (devices.length ? devices.map(d => `<option value="${esc(d.id)}"${d.id === M.device ? ' selected' : ''}></option>`).join('') : '<option value="">Ingen enhet – åpne Spotify-appen</option>')
    + `<option value="${ACTIVE}"${isAct() ? ' selected' : ''}>Der Spotify spiller nå (wifi-høyttaler)</option>`;
  devices.forEach((d, k) => { if (el.options[k]) el.options[k].textContent = `${d.name} (${d.type === 'Smartphone' ? 'mobil' : d.type})${d.is_active ? ' – aktiv' : ''}` });
}

const css = document.createElement('style');
css.textContent = `#musUi h3{font:800 16px Figtree,sans-serif;margin:20px 0 8px}
#musUi .ck{display:flex;align-items:center;gap:10px;font-weight:600;min-height:44px}#musUi input[type=checkbox]{width:22px;height:22px;flex:none}
.mRow{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
.mRow input,.mRow select,.mPi select{height:44px;border:1px solid var(--line);border-radius:10px;background:var(--card);padding:0 10px;font-size:16px;flex:1 1 220px}
.mSteps{padding-left:20px;margin:10px 0}.mSteps li{margin:0 0 10px}.mSteps a{color:var(--stake)}
.mCopy{display:flex;gap:8px;align-items:center;margin:6px 0;flex-wrap:wrap}.mCopy code{background:var(--card);padding:10px;border-radius:8px;overflow-wrap:anywhere;flex:1 1 200px;font-size:14px}
.mPl{display:grid;gap:6px;max-height:340px;overflow:auto;padding-right:4px}
.mPi{display:grid;grid-template-columns:minmax(0,1fr) 150px;gap:8px;align-items:center;background:var(--card);border-radius:10px;padding:4px 8px}
.mPi span{display:grid;line-height:1.25}.mPi b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mPi small{color:var(--mute)}
.mPi select{flex:none;height:40px;font-size:15px;background:var(--bg)}
.mProg{display:grid;gap:4px;margin:6px 0}.mProg div{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.mProg i{display:block;height:100%;width:0;background:var(--stake);transition:width .3s}
.mProg span{font-size:14px;color:var(--mute)}
.mCnt{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:15px;margin:6px 0}.mCnt b{font:700 22px 'Barlow Condensed',sans-serif}
.mRng{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 16px}
.mRng label{display:grid;gap:4px;font-weight:600;font-size:15px}.mRng span{display:flex;align-items:center;gap:6px}
.mRng input{width:100%;height:44px;border:1px solid var(--line);border-radius:10px;background:var(--card);text-align:center;font-size:16px}
.mErr{background:#ffe1df;color:#7a120c;padding:10px 12px;border-radius:10px;font-size:15px}
.mOn{font-size:17px}
.mDiag{background:var(--card);border-radius:10px;padding:12px;font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0}
@media(max-width:600px){.mPi{grid-template-columns:minmax(0,1fr)}.mPi select{width:100%}}`;
document.head.appendChild(css);

(async () => { await handleRedirect(); ui() })();
}
