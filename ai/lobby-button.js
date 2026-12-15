/* Adds "Play against AI" to the lobby of the game page, inside the Advanced section: opening it unfolds the list of AI opponents, and picking one starts it.
   Load it after app.js:
     <script src="https://YOU.github.io/REPO/ai/lobby-button.js" defer></script>
   It sits next to the other AI files (features.js, model.js, bot-client.js, models.json, cards_meta.json, models/), loads them when an opponent is picked and
   starts the AI in this browser tab; the AI then joins the room through the normal game server like any other player. */
(function () {
  'use strict';
  const SCRIPT = document.currentScript;   // null when the file is injected instead of loaded by a script tag
  const FLAG = '__TACG_AI_LOBBY__', ID = 'lbAI';
  if (window[FLAG]) return;
  window[FLAG] = true;
  /* The AI plays the main game only: it is never offered in rooms of the beta version. The models are loaded from the folder this file was loaded from. */
  const BASE = window.TACG_AI_BASE || (SCRIPT ? SCRIPT.src.replace(/[^/]*$/, '') : '');
  const baseFor = () => BASE;
  const offeredHere = () => !(S && S.version === 'beta') && window.TACG_AI_PROD !== false;
  const STATUS = { loading: 'Loading AI…', waiting: 'AI is in the room', thinking: 'AI is playing…' };

  const STYLE = `
    /* Matches the game page's room screen (the "Excluded cards" row pattern). Every colour is a page design token with the old value as fallback, so it also fits an older page. */
    #${ID} { display: block; margin: 20px 0 0; border: 1px solid var(--c-border, var(--line, rgba(255,255,255,.18))); border-radius: var(--r-md, 5px); font-family: var(--ff-body, inherit); }
    #${ID} .ai-head { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 54px; margin: 0; padding: 0 14px 0 15px; border: 0; border-radius: var(--r-md, 5px); background: none; color: var(--c-text, inherit); font: 500 14px/1.2 var(--ff-body, inherit); text-align: left; cursor: pointer; }
    #${ID} .ai-head:hover:not(:disabled) { background: rgba(255,255,255,.03); }
    #${ID} .ai-head:disabled { cursor: default; }
    #${ID} .ai-head:focus-visible, #${ID} .ai-level:focus-visible { outline: 2px solid var(--c-accent, var(--acc, #ffd23f)); outline-offset: -2px; }
    #${ID} .ai-state { margin-left: auto; max-width: 62%; font: 400 12px/1.3 var(--ff-body, inherit); text-align: right; color: var(--c-text-muted, var(--mut, #9aa1ad)); }
    #${ID} .ai-caret { flex: none; width: 7px; height: 7px; margin: -3px 4px 0 0; border: solid var(--c-text-muted, var(--mut, #9aa1ad)); border-width: 0 2px 2px 0; transform: rotate(45deg); transition: transform .25s ease, margin .25s ease; }
    #${ID}.open .ai-caret { margin-top: 3px; transform: rotate(-135deg); }
    #${ID} .ai-fold { display: grid; grid-template-rows: 0fr; opacity: 0; visibility: hidden; transition: grid-template-rows .28s ease, opacity .2s ease, visibility 0s .28s; }
    #${ID}.open .ai-fold { grid-template-rows: 1fr; opacity: 1; visibility: visible; transition-delay: 0s; }
    #${ID} .ai-clip { min-height: 0; overflow: hidden; }
    #${ID} .ai-levels { display: flex; flex-direction: column; border-top: 1px solid var(--c-border, var(--line, rgba(255,255,255,.18))); }
    #${ID} .ai-level { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 48px; margin: 0; padding: 0 15px; border: 0; border-top: 1px solid var(--c-border, var(--line, rgba(255,255,255,.18))); border-radius: 0; background: none; color: var(--c-text, inherit); font: 400 13px/1.2 var(--ff-body, inherit); text-align: left; cursor: pointer; }
    #${ID} .ai-level:first-child { border-top: 0; }
    #${ID} .ai-level:hover:not(:disabled) { background: rgba(255,255,255,.04); }
    #${ID} .ai-level:disabled { opacity: .6; cursor: default; }
    #${ID} .ai-level small { padding: 4px 8px; border-radius: 4px; background: #302d1b; color: var(--c-accent, var(--acc, #ffd23f)); font: 500 10px/1 var(--ff-body, inherit); letter-spacing: .06em; text-transform: uppercase; }
    #${ID} .ai-name { display: flex; flex-direction: column; gap: 3px; text-align: left; }
    #${ID} .ai-note { font: 400 11px/1.3 var(--ff-body, inherit); color: var(--c-text-muted, var(--mut, #9aa1ad)); }
    /* the in-game switch of Boost (Extreme only): small, in a corner, away from the board */
    #${ID}Boost { position: fixed; left: 12px; bottom: 12px; z-index: 30; display: flex; align-items: center; gap: 10px; max-width: min(330px, calc(100vw - 24px)); padding: 8px 12px; border: 1px solid var(--c-border, var(--line, rgba(255,255,255,.18))); border-radius: var(--r-md, 5px); background: var(--c-surface, rgba(18,20,26,.94)); color: var(--c-text, inherit); font: 400 12px/1.35 var(--ff-body, inherit); }
    #${ID}Boost.hidden { display: none; }
    #${ID}Boost .ai-switch { flex: none; position: relative; width: 36px; height: 20px; margin: 0; padding: 0; border: 1px solid var(--c-border, var(--line, rgba(255,255,255,.3))); border-radius: 10px; background: rgba(255,255,255,.08); cursor: pointer; transition: background .2s ease; }
    #${ID}Boost .ai-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--c-text-muted, var(--mut, #9aa1ad)); transition: transform .2s ease, background .2s ease; }
    #${ID}Boost .ai-switch[aria-checked="true"] { background: #302d1b; border-color: var(--c-accent, var(--acc, #ffd23f)); }
    #${ID}Boost .ai-switch[aria-checked="true"]::after { transform: translateX(16px); background: var(--c-accent, var(--acc, #ffd23f)); }
    #${ID}Boost .ai-switch:disabled { opacity: .55; cursor: default; }
    #${ID}Boost .ai-switch:focus-visible { outline: 2px solid var(--c-accent, var(--acc, #ffd23f)); outline-offset: 2px; }
    #${ID}Boost .ai-boost-text { display: flex; flex-direction: column; gap: 1px; }
    #${ID}Boost .ai-boost-text b { font-weight: 500; }
    #${ID}Boost .ai-boost-text span { color: var(--c-text-muted, var(--mut, #9aa1ad)); }
    @media (prefers-reduced-motion: reduce) { #${ID} .ai-caret, #${ID} .ai-fold, #${ID}Boost .ai-switch, #${ID}Boost .ai-switch::after { transition: none; } }`;

  let bot = null, botRoom = null, botBoost = false, scriptsReady = null, scriptsBase = null, ui = null, shownBase = null, resumed = null;
  /* The AI lives in this tab, so reloading the page kills it, but its seat in the room stays (the server keeps the seat and its token while a player is disconnected).
     The token is kept in sessionStorage (this tab only, gone when the tab is closed) so that the AI can take its seat back after a reload. */
  const KEY = 'tacg.ai.' + ID;
  const saved = {
    get() { try { const v = JSON.parse(sessionStorage.getItem(KEY)); return v && v.code && v.token && v.level ? v : null; } catch { return null; } },
    set(v) { try { sessionStorage.setItem(KEY, JSON.stringify(v)); } catch { /* storage unavailable: no resume */ } },
    clear() { try { sessionStorage.removeItem(KEY); } catch { /* nothing to clear */ } },
  };
  const indexes = {}, requested = {};   // per AI location: the list of difficulty levels

  const el = (tag, props, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
  const load = (base, src) => new Promise((resolve, reject) => {
    const script = el('script', { src: base + src, onload: resolve, onerror: () => reject(new Error('Could not load ' + src)) });
    document.head.appendChild(script);
  });
  /* the AI scripts define globals (features, model, bot), so one page can only hold one version of them. extreme-decide.js is only for Boost: when it cannot be loaded the AI still plays. */
  const loadAll = base => {
    if (window.__TACG_AI_SCRIPTS__ && window.__TACG_AI_SCRIPTS__ !== base) return Promise.reject(new Error('reload the page to load the AI again'));
    window.__TACG_AI_SCRIPTS__ = base; scriptsBase = base;
    return scriptsReady || (scriptsReady = load(base, 'cardfacts.js').then(() => load(base, 'tactics.js')).then(() => load(base, 'features.js')).then(() => load(base, 'model.js')).then(() => load(base, 'extreme-decide.js').catch(() => null)).then(() => load(base, 'bot-client.js')).catch(e => { scriptsReady = null; scriptsBase = null; window.__TACG_AI_SCRIPTS__ = null; throw e; }));
  };

  let styled = false; const ensureStyle = () => { if (!styled) { styled = true; document.head.appendChild(el('style', { textContent: STYLE })); } };

  const stopBot = () => { if (bot) { bot.stop(); bot = null; botRoom = null; botBoost = false; } saved.clear(); syncBoost(); };

  /* ---- the panel ---- */
  function build() {
    const anchor = document.getElementById('lbAdv');
    if (!anchor || ui) return !!ui;
    ensureStyle();
    const state = el('span', { className: 'ai-state' }), caret = el('span', { className: 'ai-caret', ariaHidden: 'true' })   // drawn in CSS;
    const toggle = el('button', { type: 'button', className: 'ai-head', id: ID + 'Toggle' }, el('span', { textContent: 'Play against AI' }), state, caret);
    const levels = el('div', { className: 'ai-levels', role: 'group', ariaLabel: 'AI difficulty' });
    const fold = el('div', { className: 'ai-fold', id: ID + 'List' }, el('div', { className: 'ai-clip' }, levels));
    const root = el('div', { id: ID, className: 'advbox hidden' }, toggle, fold);
    toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', ID + 'List');
    toggle.onclick = () => setOpen(!root.classList.contains('open'));
    anchor.after(root);
    new MutationObserver(sync).observe(anchor, { attributes: true, attributeFilter: ['class'] });   // follows the Advanced button
    ui = { root, toggle, state, levels };
    return true;
  }

  function setOpen(open) {
    ui.root.classList.toggle('open', open);
    ui.toggle.setAttribute('aria-expanded', open);
  }

  function renderLevels(index) {
    ui.levels.textContent = '';
    for (const level of index.levels) {
      const button = el('button', { type: 'button', className: 'ai-level' }, el('span', { className: 'ai-name' }, el('span', { textContent: level.label }), ...(level.note ? [el('span', { className: 'ai-note', textContent: level.note })] : [])));
      if (level.note) button.title = level.note;
      if (level.id === index.default) button.append(el('small', { textContent: 'recommended' }));
      button.dataset.level = level.id; button.onclick = () => startBot(level.id);
      ui.levels.appendChild(button);
    }
  }

  function setBusy(busy) {
    if (!ui) return;
    ui.toggle.disabled = busy;
    for (const b of ui.levels.children) b.disabled = busy;
  }

  function onStatus(state, text) {
    if (state === 'error' || state === 'stopped') { bot = null; botRoom = null; botBoost = false; saved.clear(); syncBoost(); }
    if (!ui) return;
    if (state === 'error' || state === 'stopped') {
      setBusy(false);
      ui.state.textContent = state === 'error' ? 'AI failed: ' + text + ' (pick one to retry)' : '';
    } else ui.state.textContent = STATUS[state] || text;
  }

  /* the page keeps its own seat in `session` (app.js); its token never leaves this browser except to the game server */
  const hostToken = room => (typeof session !== 'undefined' && session && session.code === room ? session.token : undefined);

  /* ---- Boost: lend this computer to the Extreme AI, switched on and off during the game only ---- */
  const boostUi = { on: false, busy: false, why: '' }; let boostBox = null;
  function onBoostChange(ev) { boostUi.on = !!ev.on; boostUi.busy = false; boostUi.why = ev.why || ''; renderBoost(); }
  function buildBoost() {
    if (boostBox) return;
    ensureStyle();
    const button = el('button', { type: 'button', className: 'ai-switch', id: ID + 'BoostSwitch', ariaLabel: 'Boost: let this computer help the AI think' });
    button.setAttribute('role', 'switch');
    const title = el('b'), detail = el('span');
    const root = el('div', { id: ID + 'Boost', className: 'hidden' }, button, el('span', { className: 'ai-boost-text' }, title, detail));
    button.onclick = async () => { if (!bot || boostUi.busy) return; boostUi.busy = true; boostUi.why = ''; renderBoost(); try { await bot.setBoost(!boostUi.on); } finally { boostUi.busy = false; renderBoost(); } };
    document.body.appendChild(root); boostBox = { root, button, title, detail };
  }
  function renderBoost() {
    if (!boostBox) return;
    const { root, button, title, detail } = boostBox;
    button.setAttribute('aria-checked', String(boostUi.on)); button.disabled = boostUi.busy;
    title.textContent = 'Boost' + (boostUi.on ? ': on' : '');
    detail.textContent = boostUi.busy ? 'Starting the search on this computer\u2026' : boostUi.why ? 'Not available: ' + boostUi.why : boostUi.on ? 'This computer is helping the AI think.' : 'Let this computer help the AI think deeper.';
    root.classList.remove('hidden');
  }
  /* shown only while a game with an Extreme AI is on (not in the lobby, not afterwards) */
  function syncBoost() {
    const live = !!(S && !spec && S.phase && S.phase !== 'lobby' && S.phase !== 'over' && bot && botBoost && S.code === botRoom);
    if (!live) { if (boostBox) boostBox.root.classList.add('hidden'); return; }
    buildBoost(); renderBoost();
  }

  /* picks `level` for the room, or (after a reload) puts the AI back in the seat it had: `session` is { code, token } */
  function launch(level, session) {
    if (!S || bot) return;
    if (ui) { setBusy(true); setOpen(false); ui.state.textContent = STATUS.loading; }
    if (!session && S.searching) send({ t: 'search', on: false });
    const base = baseFor(), room = S.code, entry = ((indexes[base] || {}).levels || []).find(l => l.id === level) || {};
    const proof = hostToken(room);   // the host's own seat token: how the server knows this AI was started from the host's page (Extreme is only helped then)
    loadAll(base).then(() => {
      if (!S || S.code !== room) return onStatus('stopped');
      botRoom = room; botBoost = !!entry.boost; boostUi.on = false; boostUi.busy = false; boostUi.why = '';
      bot = TACGBot.start({ server: (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host, room, session: session || undefined, model: base, level, hostToken: proof,
        boost: entry.boost ? { workerUrl: location.origin + '/extreme-worker.js', onChange: onBoostChange } : undefined,
        onStatus: o => onStatus(o.state, o.text), onSession: s => saved.set({ code: s.code, token: s.token, level }) });
    }).catch(e => onStatus('error', e.message));
  }
  const startBot = level => launch(level, null);

  /* once the host's page is back in the room it was in before the reload, the AI takes its seat back (tried once per saved seat: a failure must not be retried every second) */
  function resume() {
    if (bot || !S || spec || !offeredHere()) return;   // no host check: only the tab that started the AI has a saved seat, and a running game has no host field
    const s = saved.get(); if (!s) return;
    if (s.code !== S.code) { saved.clear(); return; }
    if (resumed === s.token) return;
    resumed = s.token; launch(s.level, { code: s.code, token: s.token });
  }

  /* the list of difficulty levels is a tiny file; fetched once per AI location, the first time a lobby of that kind is shown */
  function fetchIndex(base) {
    if (requested[base]) return;
    requested[base] = true;
    fetch(base + 'models.json', { credentials: 'same-origin' }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(json => { indexes[base] = json; sync(); })
      .catch(() => { requested[base] = false; /* this AI is simply not offered */ });
  }

  /* A room with add-on packs gets an AI only if its model was trained on every one of them (models.json "packs", written by build_web.js) and this server plays each of them
     by its rules (the lobby's pack list marks such a pack `verified`): a card played by hand is one the AI cannot read. */
  function packsKnown(index) {
    const chosen = (S && S.settings && Array.isArray(S.settings.packs)) ? S.settings.packs : [];
    if (!chosen.length) return true;
    const known = new Set(Array.isArray(index.packs) ? index.packs : []), verified = new Set((S && Array.isArray(S.packs) ? S.packs : []).filter(p => p && p.verified).map(p => p.id));
    return chosen.every(id => known.has(id) && verified.has(id));
  }

  /* shown to the host of a room with a free seat (or with the AI in it), while Advanced is open */
  function sync() {
    if (!build()) return;
    const base = baseFor(), offered = offeredHere();
    if (offered) fetchIndex(base);
    const index = offered ? indexes[base] : null;
    if (index && shownBase !== base) { renderLevels(index); shownBase = base; }
    const advanced = document.getElementById('lbAdv'), advancedOpen = !advanced.classList.contains('hidden');
    const isHost = S && !spec && me === S.host, seatFree = S && !(S.filled[0] && S.filled[1]);
    const show = !!index && advancedOpen && isHost && (seatFree || !!bot) && packsKnown(index);
    ui.root.classList.toggle('hidden', !show);
    if (!show) setOpen(false);
  }

  function install() {
    if (typeof renderLobby !== 'function') return;
    const original = renderLobby;
    renderLobby = function () { original.apply(this, arguments); sync(); resume(); };
    setInterval(() => { if (bot && (!S || S.code !== botRoom || spec)) stopBot(); else resume(); syncBoost(); }, 1000);
    if (S) sync();   // this file can be injected after the room's first state arrived: show the panel now, not at the next re-render
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install); else install();
})();
