(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./tactics'));
  else root.TACGFeatures = factory(root.TACGTactics);   // the page loads cardfacts.js, tactics.js and then this file
})(typeof self !== 'undefined' ? self : this, function (Tactics) {
  'use strict';

  const FRONT = 4, BACK = 2, BOARD = 2 * (FRONT + BACK), EQ = 3, HAND = 12, SETS = 6, TXT_N = 128, MULL_MAX = 5, NUM_CHOICES = 12;
  /* 4: the tactics inputs (NTS state / NTA action numbers from tactics.js: lethal, Helidrop, Equip, Masquerade, Don, Rhodes Island, Delphine) and action targets everywhere they make sense (a play knows the card
     opposite its tile, a prompt knows the card that asked it, a Masquerade choice knows the card it offers). Models of version 3 are carried over by tools/upgrade_models.js. */
  const FEATURE_VERSION = 4;   // bump whenever the meaning of any feature changes, so old weights are refused instead of misread
  const SET_BUCKETS = 32, N_SCALARS = 32;
  const TILE_BLOCKED = /cannot play a card on that tile/i;   // the server's refusal text for a tile an enemy effect blocks
  const DEFAULT_MAX_HP = 20;   // engine.js START_HP: the HP cap (and starting HP) when a room does not say otherwise (test/hp_rule.js checks it)
  const D_SLOT = 18, D_HAND = 6, NS = N_SCALARS + SET_BUCKETS, NA = 29, NAI = 9, NTS = Tactics.NTS, NTA = Tactics.NTA;
  /* Synergy features of every action (see encodeActions): how the card an action is about fits the board, the hand, the Locations and the enemy. They are NOT part of the
     layout key: the network reads them through extra tensors that start at zero, so models trained before them load and play exactly as before. */
  const NSYN = 12, REL_HELPS = 1, REL_FETCH = 2, REL_COUNTER = 4, REL_HURTS = 8, REL_FAMILY = 16;
  const popcount = x => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
  const T = { END: 0, PLAY: 1, ATTACK: 2, MANUAL: 3, ACTIVE: 4, LOCATION: 5, MULLIGAN: 6, PCARD: 7, PCHOICE: 8, PDONE: 9, PNUM: 10, START: 11 };
  const NTYPES = 12;
  const RANGE = { Short: 0, Medium: 1, Long: 2 };

  function txtBucket(s) {
    s = String(s == null ? '' : s).toLowerCase().replace(/\d+/g, '#').trim();
    if (!s) return 0;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return 1 + (h % (TXT_N - 1));
  }

  function hash32(s, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h;
  }

  /* HP a hit does to the player (an estimate: effects the view does not show can still change it) */
  function damageToPlayer(view, id) {
    const st = (view.stats && view.stats[id]) || {}, a = typeof st.a === 'number' && isFinite(st.a) ? st.a : 0, opp = 1 - view.you;
    const asleep = (view.st && view.st.asleep) || [];
    let blockers = 0;
    for (let i = 0; i < FRONT; i++) { const z = view.zones[`front${opp}_${i}`]; if (z && z.ids && z.ids.length && !asleep.includes(z.ids[0])) blockers++; }
    return st.r === 'Medium' && blockers ? Math.ceil(a / 2) : a;   // engine.js: Medium range halves the damage to the player, rounded UP (rulebook: Decimal Operations), when an enemy front-row card can block (test/damage_rule.js checks this against the engine)
  }

  /* With probability `variety` a Location pick is replaced by a uniformly random one, so no single Location is always chosen.
     Used in training (so every Location is experienced and learned) and when playing (so the AI is not predictable). Other decisions are untouched. */
  function varyLocation(dec, index, variety, rnd) {
    return dec.kind === 'location' && variety > 0 && (rnd || Math.random)() < variety ? Math.floor((rnd || Math.random)() * dec.actions.length) : index;
  }

  /* the room's HP cap, which is also the starting HP */
  const roomMaxHp = view => { const m = Math.round(Number(view.settings && view.settings.maxHp)); return m > 0 ? m : DEFAULT_MAX_HP; };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const n0 = v => (typeof v === 'number' && isFinite(v) ? v : 0);

  function create(meta) {
    const NC = meta.keys.length + 1, W = Math.ceil(NC / 32), S = meta.static[1].length;
    const idxByKey = new Map(meta.keys.map((k, i) => [k, i + 1])), ignoredSettings = new Set(meta.ignoredSettings || ['idle', 'board']);
    const typeOf = meta.types;
    const mainIdx = [], extraIdx = [];

    /* Card-to-card relations, from the card analysis in meta.relations (cardinfo.js): rel[a * NC + b] holds bits "a helps b", "a fetches b", "a counters b", "a hurts b", "same faction".
       A meta without relations (an old web package) just has none: every synergy feature is then 0. */
    const rel = new Uint8Array(NC * NC), R = meta.relations, prov = new Int32Array(NC), want = new Int32Array(NC);
    if (R) {
      const inCat = R.catNames.map(() => []);
      R.cats.forEach((list, i) => { for (const c of list) inCat[c].push(i); });
      const link = (from, relType, to) => { if (from === to || !from || !to) return; if (relType === 4) rel[to * NC + from] |= REL_HELPS; else rel[from * NC + to] |= [REL_HELPS, REL_FETCH, REL_COUNTER, REL_HURTS][relType]; };
      for (const [from, relType, c] of R.edges) for (const to of inCat[c]) link(from, relType, to);
      for (const [from, relType, to] of R.nameEdges) link(from, relType, to);
      for (let a = 1; a < NC; a++) for (let b = 1; b < NC; b++) if (a !== b && R.fam[a] && R.fam[a] === R.fam[b]) rel[a * NC + b] |= REL_FAMILY;
      for (let i = 1; i < NC; i++) { prov[i] = R.prov[i] | 0; want[i] = R.want[i] | 0; }
    }
    /* the cards a game can hold: the base cards, plus those of the add-on packs the game was started with (view.settings.packs). A pack card of the table is never
       "unseen" in a game without its pack, so a game without packs is encoded exactly as by a table without pack cards. */
    const packMain = new Map(), packExtra = new Map(), packOf = key => { const m = /^pack_([a-z0-9][a-z0-9-]{0,39})_/.exec(key); return m ? m[1] : null; };
    meta.kinds.forEach((k, i) => {
      const p = i ? packOf(meta.keys[i - 1]) : null, into = (base, byPack) => (p ? (byPack.get(p) || byPack.set(p, []).get(p)) : base).push(i);
      if (k === 'main') into(mainIdx, packMain); else if (k === 'extra') into(extraIdx, packExtra);
    });
    const inGame = (view, base, byPack) => {
      const ids = view.settings && Array.isArray(view.settings.packs) ? view.settings.packs : [];
      return ids.length && byPack.size ? base.concat(...ids.map(id => byPack.get(id) || [])) : base;
    };

    const L = {
      FEATURE_VERSION, NC, W, S, FRONT, BACK, BOARD, EQ, HAND, SETS, TXT_N, D_SLOT, D_HAND, NS, NA, NAI, NSYN, NTS, NTA, NTYPES, MULL_MAX,
      I_SLOT: 0, I_EQ: BOARD, I_HAND: BOARD + BOARD * EQ, I_LOC: BOARD + BOARD * EQ + HAND, I_TITLE: BOARD + BOARD * EQ + HAND + 2,
      I_SETS: BOARD + BOARD * EQ + HAND + 3, NI: BOARD + BOARD * EQ + HAND + 3 + SETS * W,
      F_SLOT: 0, F_HAND: BOARD * D_SLOT, F_SCAL: BOARD * D_SLOT + HAND * D_HAND, NF: BOARD * D_SLOT + HAND * D_HAND + NS,
    };

    const idxOfCard = (view, id) => { const c = view.cards && view.cards[id]; return c ? idxByKey.get(c.key) || 0 : 0; };
    const tactics = Tactics.create(meta, { damageToPlayer });   // what the moves are worth (lethal, Helidrop, Equip ...); inputs of the network next to the raw board
    /* the card standing opposite front tile `slot` of `seat` (the lane an attack from there would face), as a card index; 0 when the lane is empty */
    const laneCard = (view, seat, slot) => { const z = view.zones[`front${seat}_${3 - slot}`]; return z && z.ids.length ? idxOfCard(view, z.ids[0]) : 0; };
    const idxOfOption = (view, o) => {
      const c = view.cards && view.cards[o.id];
      if (c && idxByKey.has(c.key)) return idxByKey.get(c.key);
      const stem = String(o.img || '').split('?')[0].split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
      return idxByKey.get(stem) || meta.names[o.name] || 0;
    };

    /* where every field base card stands, from the viewer's perspective: side 0 = me, 1 = opponent */
    function boardMap(view) {
      const you = view.you, out = [], where = new Map();
      for (const side of [0, 1]) {
        const seat = side === 0 ? you : 1 - you;
        for (const [row, n] of [['front', FRONT], ['back', BACK]]) {
          for (let i = 0; i < n; i++) {
            const z = view.zones[`${row}${seat}_${i}`], ids = (z && z.ids) || [];
            out.push(ids);
            if (ids.length) where.set(ids[0], { side, row, slot: i, board: out.length - 1 });
          }
        }
      }
      return { slots: out, where };
    }

    const chosenOf = (view, ctx) => (ctx && ctx.pid === (view.prompt && view.prompt.id) ? ctx.chosen : []);

    function zoneGroup(view, zone) {
      const you = view.you, m = /^(hand|gy|neut|front|back)([01])/.exec(zone || '');
      if (!m) return 5;
      const mine = +m[2] === you;
      if (m[1] === 'hand') return mine ? 0 : 5;
      if (m[1] === 'front' || m[1] === 'back') return mine ? 1 : 3;
      return mine ? 2 : 4;
    }

    function promptActions(view, ctx) {
      const p = view.prompt, chosen = chosenOf(view, ctx), out = [];
      if (p.kind === 'cards') {
        for (const o of p.options) if (!chosen.includes(o.id)) out.push({ type: T.PCARD, pick: o.id, option: o });
        if (chosen.length >= p.min && chosen.length < p.max) out.push({ type: T.PDONE });
      } else if (p.kind === 'choice') {
        p.options.forEach((o, pos) => out.push({ type: T.PCHOICE, msg: { t: 'choose', pid: p.id, ans: [o.value] }, label: o.label, value: o.value, pos, n: p.options.length }));
      } else {
        const span = p.max - p.min, step = Math.max(1, Math.ceil(span / (NUM_CHOICES - 1)));
        const values = []; for (let v = p.min; v <= p.max; v += step) values.push(v);
        if (values[values.length - 1] !== p.max) values.push(p.max);
        values.forEach((v, pos) => out.push({ type: T.PNUM, msg: { t: 'choose', pid: p.id, ans: [v] }, pos, n: values.length, value: v, span }));
      }
      return out;
    }

    /* turns a chosen prompt action into either a message to send or the updated partial selection */
    function resolvePrompt(view, ctx, action) {
      const p = view.prompt;
      if (action.msg) return { send: action.msg };
      const chosen = chosenOf(view, ctx).slice();
      if (action.type === T.PCARD) {
        chosen.push(action.pick);
        const left = p.options.filter(o => !chosen.includes(o.id));
        if (chosen.length >= p.max || !left.length) return { send: { t: 'choose', pid: p.id, ans: chosen } };
        if (left.length <= p.min - chosen.length) return { send: { t: 'choose', pid: p.id, ans: chosen.concat(left.map(o => o.id)) } };
        return { pending: { pid: p.id, chosen } };
      }
      return { send: { t: 'choose', pid: p.id, ans: chosen } };
    }

    function mainActions(view) {
      const you = view.you, out = [{ type: T.END, msg: { t: 'endTurn' } }];
      const hand = view.zones['hand' + you].ids;
      for (const id of hand) {
        const c = view.costs && view.costs[id];
        if (!c || !c.ok) continue;
        const ty = typeOf[idxOfCard(view, id)];
        if (ty === 'unit' || ty === 'summon') {
          let free = 0;
          for (let i = 0; i < FRONT; i++) {
            const z = view.zones[`front${you}_${i}`];
            if (z && !z.ids.length) { out.push({ type: T.PLAY, msg: { t: 'play', id, to: `front${you}_${i}` }, id, tile: i, paid: c.paid, hp: c.hp }); free++; }
          }
          if (!free) out.push({ type: T.PLAY, msg: { t: 'play', id }, id, tile: -1, paid: c.paid, hp: c.hp });
        } else out.push({ type: T.PLAY, msg: { t: 'play', id }, id, tile: -1, paid: c.paid, hp: c.hp });
      }
      for (const [id, a] of Object.entries(view.atk || {})) {
        if (a.why) continue;
        for (const target of a.t || []) out.push({ type: T.ATTACK, msg: { t: 'attack', id, target }, id, target });
        if (a.p) out.push({ type: T.ATTACK, msg: { t: 'attack', id, target: 'P' }, id, target: 'P' });
        if (a.s) out.push({ type: T.ATTACK, msg: { t: 'attack', id, target: 'S' }, id, target: 'S' });
      }
      for (const [id, list] of Object.entries(view.acts || {})) {
        for (const a of list) if (a.ok) out.push({ type: a.key === 'manual' ? T.MANUAL : T.ACTIVE, msg: { t: 'activate', id, key: a.key, i: a.i }, id, ability: a });
      }
      return out;
    }

    function mulliganActions(view) {
      const hand = view.zones['hand' + view.you].ids.slice(0, MULL_MAX), out = [];
      for (let mask = 0; mask < 1 << hand.length; mask++) {
        const ids = hand.filter((_, i) => mask >> i & 1);
        out.push({ type: T.MULLIGAN, msg: { t: 'mulligan', ids }, ids });
      }
      return out;
    }

    /* The decision the viewer faces right now, or null if it is not their move. ctx: { pid, chosen } for multi-select prompts, { banned } for rejected messages. */
    function decision(view, ctx) {
      const you = view.you;
      if (!(you === 0 || you === 1) || !view.zones) return null;
      let kind, actions;
      if (view.phase === 'location') {
        if (view.pick !== you) return null;
        kind = 'location'; actions = view.zones.locpool.ids.map(id => ({ type: T.LOCATION, msg: { t: 'pickLocation', id }, id }));
      } else if (view.phase === 'mulligan') {
        if (!view.mull || view.mull.done[you]) return null;
        kind = 'mulligan'; actions = mulliganActions(view);
      } else if (view.phase === 'setup') {   // a Location's choice before the first draw (The Sarcophagus)
        if (!view.prompt) return null;
        kind = 'prompt'; actions = promptActions(view, ctx);
      } else if (view.phase === 'playing') {
        if (view.prompt) { kind = 'prompt'; actions = promptActions(view, ctx); }
        else if (view.waiting || view.turn.p !== you) return null;
        else if (view.turn.phase === 'start') { kind = 'start'; actions = [{ type: T.START, msg: { t: 'startPhase' } }]; }
        else if (!view.myTurn) return null;
        else { kind = 'main'; actions = mainActions(view); }
      } else return null;
      const banned = ctx && ctx.banned;
      if (banned && banned.size) { const kept = actions.filter(a => !a.msg || !banned.has(JSON.stringify(a.msg))); if (kept.length) actions = kept; }
      return actions.length ? { kind, actions } : null;
    }

    /* Remembers that `sent` was refused by the server, so the next decision does not offer it again.
       A refused play on a tile blocked by an enemy effect (e.g. Firewhistle) is refused for every card, so the whole tile is banned: banning one card/tile pair
       at a time let a large hand exhaust the reject limit and end the game as an error. */
    function banRejected(ctx, dec, sent, reason) {
      ctx.banned.add(JSON.stringify(sent));
      if (sent.t !== 'play' || !sent.to || !TILE_BLOCKED.test(String(reason || ''))) return;
      for (const a of (dec && dec.actions) || []) if (a.msg && a.msg.t === 'play' && a.msg.to === sent.to) ctx.banned.add(JSON.stringify(a.msg));
    }

    function encodeState(view, ctx) {
      const you = view.you, opp = 1 - you, I = new Int32Array(L.NI), F = new Float32Array(L.NF);
      const { slots } = boardMap(view);
      const stats = view.stats || {}, flags = view.flags || {}, turn = view.turn || { n: 0 };
      const asleep = new Set((view.st && view.st.asleep) || []), silenced = new Set((view.st && view.st.silenced) || []);
      const acts = view.acts || {}, atk = view.atk || {};

      for (let s = 0; s < BOARD; s++) {
        const ids = slots[s]; if (!ids.length) continue;
        const base = ids[0], idx = idxOfCard(view, base), st = stats[base] || {}, fl = flags[base] || {}, o = L.F_SLOT + s * D_SLOT;
        I[L.I_SLOT + s] = idx;
        for (let k = 1; k < ids.length && k <= EQ; k++) I[L.I_EQ + s * EQ + k - 1] = idxOfCard(view, ids[k]);
        const mine = s < FRONT + BACK, myActs = (mine && acts[base]) || [];
        F[o] = 1; F[o + 1] = n0(st.a) / 10; F[o + 2] = n0(st.d) / 10;
        F[o + 3] = (n0(st.a) - n0(st.ra)) / 10; F[o + 4] = (n0(st.d) - n0(st.rd)) / 10;
        if (st.r in RANGE) F[o + 5 + RANGE[st.r]] = 1;
        F[o + 8] = asleep.has(base) ? 1 : 0; F[o + 9] = silenced.has(base) ? 1 : 0;
        F[o + 10] = Math.min(n0(fl.att), 2) / 2; F[o + 11] = fl.pt === turn.n ? 1 : 0;
        if (typeof fl.cd === 'number') { F[o + 12] = Math.min(fl.cd, 10) / 5; F[o + 13] = 1; }
        F[o + 14] = Math.min(ids.length - 1, 3) / 3;
        F[o + 15] = mine && atk[base] && !atk[base].why ? 1 : 0;
        F[o + 16] = myActs.some(a => a.ok && a.key === 'manual') ? 1 : 0;
        F[o + 17] = Math.min(myActs.filter(a => a.ok).length, 3) / 3;
      }

      const hand = view.zones['hand' + you].ids, dp = n0(view.dp && view.dp[you]);
      for (let h = 0; h < Math.min(hand.length, HAND); h++) {
        const id = hand[h], c = view.costs && view.costs[id], o = L.F_HAND + h * D_HAND;
        I[L.I_HAND + h] = idxOfCard(view, id);
        if (!c) continue;
        const paid = typeof c.paid === 'number' ? c.paid : 0;
        F[o] = c.ok ? 1 : 0; F[o + 1] = paid / 10; F[o + 2] = clamp((dp - paid) / 10, -1, 1);
        F[o + 3] = c.paid === 'all' ? 1 : 0; F[o + 4] = c.paid === '?' ? 1 : 0; F[o + 5] = n0(c.hp) / 10;
      }

      const seen = new Uint8Array(NC), setBits = (set, idxs) => { for (const i of idxs) if (i) I[L.I_SETS + set * W + (i >> 5)] |= 1 << (i & 31); };
      for (const id in view.cards) { const i = idxOfCard(view, id); if (i) seen[i] = 1; }
      const pile = z => ((view.zones[z] && view.zones[z].ids) || []).map(id => idxOfCard(view, id));
      setBits(0, pile('gy' + you)); setBits(1, pile('gy' + opp)); setBits(2, pile('neut' + you)); setBits(3, pile('neut' + opp));
      const mains = inGame(view, mainIdx, packMain), extras = inGame(view, extraIdx, packExtra);
      setBits(4, mains.filter(i => !seen[i])); setBits(5, extras.filter(i => !seen[i]));
      I[L.I_LOC] = pile('loc' + you)[0] || 0; I[L.I_LOC + 1] = pile('loc' + opp)[0] || 0;

      const p = view.prompt, chosen = chosenOf(view, ctx), sc = L.F_SCAL;
      const count = z => (view.zones[z] && (view.zones[z].ids ? view.zones[z].ids.length : view.zones[z].n)) || 0;
      const side = (seat, row, n) => { let c = 0; for (let i = 0; i < n; i++) if (count(`${row}${seat}_${i}`)) c++; return c; };
      const hp = view.hp || [0, 0], hpMe = n0(hp[you]), hpOpp = n0(hp[opp]);
      const unseen = mains.filter(i => !seen[i]).length;
      const vals = [
        hpMe / 30, hpOpp / 30, (hpMe - hpOpp) / 30, roomMaxHp(view) / 30, dp / 10, Math.min(n0(turn.n) / 40, 1.5),
        view.turn && view.turn.p === you ? 1 : 0, view.phase === 'playing' ? 1 : 0, view.phase === 'location' ? 1 : 0, view.phase === 'mulligan' ? 1 : 0,
        hand.length / 8, count('hand' + opp) / 8, count('deck') / 150, count('extra') / 12, view.first === you ? 1 : 0, count('deck') < 12 ? 1 : 0,
        side(you, 'front', FRONT) / FRONT, side(opp, 'front', FRONT) / FRONT, side(you, 'back', BACK) / BACK, side(opp, 'back', BACK) / BACK,
        p && p.kind === 'cards' ? 1 : 0, p && p.kind === 'choice' ? 1 : 0, p && p.kind === 'number' ? 1 : 0,
        p ? n0(p.min) / 5 : 0, p ? Math.min(n0(p.max), 10) / 5 : 0, chosen.length / 5,
        view.phase === 'mulligan' && view.mull && view.mull.done[1 - you] ? 1 : 0,
        count('gy' + opp) / 50, count('gy' + you) / 50, unseen / 150,
        count('neut' + you) / 20, count('neut' + opp) / 20,
      ];
      for (let i = 0; i < N_SCALARS; i++) F[sc + i] = vals[i];
      /* every setting other than the idle timer is a "key=value" fact; two hashes per fact keep collisions between facts rare */
      for (const [k, v] of Object.entries(view.settings || {})) {
        if (ignoredSettings.has(k) || Array.isArray(v) || v === undefined || v === null) continue;   // list settings (add-on card packs) are not facts the AI was trained on; an unset one (the engine keeps `excluded: undefined`) vanishes in JSON, so the live bot never sees it and training must not either
        const fact = k + '=' + v;
        F[sc + N_SCALARS + hash32(fact, 0x811c9dc5) % SET_BUCKETS] = 1; F[sc + N_SCALARS + hash32(fact, 0x9747b28c) % SET_BUCKETS] = 1;
      }
      I[L.I_TITLE] = p ? txtBucket(p.title) : 0;
      return { i: I, f: F, x: tactics.stateFeatures(view) };
    }

    /* What the card an action is about has to do with the cards around it. All 0 when the card table has no relations. Values are small counts scaled to [0, 1] (the Location terms are -1..1). */
    function synergyContext(view) {
      const you = view.you, opp = 1 - you, mine = [], theirs = [], hand = [], gy = [];
      for (const [seat, out] of [[you, mine], [opp, theirs]]) for (const [row, n] of [['front', FRONT], ['back', BACK]]) for (let i = 0; i < n; i++) {
        const z = view.zones[`${row}${seat}_${i}`]; if (z && z.ids && z.ids.length) out.push({ id: z.ids[0], idx: idxOfCard(view, z.ids[0]) });
      }
      for (const id of view.zones['hand' + you].ids) hand.push({ id, idx: idxOfCard(view, id) });
      for (const id of (view.zones['gy' + you] && view.zones['gy' + you].ids) || []) gy.push(idxOfCard(view, id));
      const locMe = ((view.zones['loc' + you] && view.zones['loc' + you].ids) || [])[0], locOpp = ((view.zones['loc' + opp] && view.zones['loc' + opp].ids) || [])[0];
      return { mine, theirs, hand, gy, locMe: locMe ? idxOfCard(view, locMe) : 0, locOpp: locOpp ? idxOfCard(view, locOpp) : 0 };
    }

    /* the 12 synergy features of card `x` (index) acting from `self` (the id of the acting card, so that it does not count itself) */
    function synergyOf(sc, x, selfId, out, o, target) {
      if (!x || !R) return;
      const r = (a, b) => rel[a * NC + b], either = (a, b, m) => ((r(a, b) | r(b, a)) & m) !== 0;
      let provNow = sc.locMe ? prov[sc.locMe] : 0, wantNow = 0, helpB = 0, helpH = 0, fetchGy = 0, counters = 0, threatened = 0, conflict = 0, family = 0;
      for (const c of sc.mine) { if (c.id === selfId || !c.idx) continue; provNow |= prov[c.idx]; wantNow |= want[c.idx]; if (either(x, c.idx, REL_HELPS)) helpB++; if (either(x, c.idx, REL_HURTS)) conflict++; if (r(x, c.idx) & REL_FAMILY) family++; }
      for (const c of sc.hand) { if (c.id === selfId || !c.idx) continue; provNow |= prov[c.idx]; wantNow |= want[c.idx]; if (either(x, c.idx, REL_HELPS)) helpH++; if (either(x, c.idx, REL_HURTS)) conflict++; }
      for (const c of sc.gy) if (c && r(x, c) & REL_FETCH) fetchGy++;
      for (const c of sc.theirs) { if (!c.idx) continue; if (r(x, c.idx) & REL_COUNTER) counters++; if (r(c.idx, x) & (REL_COUNTER | REL_HURTS)) threatened++; }
      const k = v => Math.min(v, 3) / 3, w = want[x], p = prov[x];
      out[o] = k(helpB); out[o + 1] = k(helpH); out[o + 2] = k(fetchGy); out[o + 3] = k(counters); out[o + 4] = k(threatened); out[o + 5] = k(conflict);
      if (sc.locMe) { const b = r(sc.locMe, x); out[o + 6] = b & (REL_HELPS | REL_FETCH) ? 1 : b & REL_HURTS ? -1 : b & REL_FAMILY ? 0.5 : 0; }
      if (sc.locOpp) out[o + 7] = r(sc.locOpp, x) & (REL_COUNTER | REL_HURTS) ? -1 : r(x, sc.locOpp) & REL_COUNTER ? 1 : 0;
      out[o + 8] = k(family);
      out[o + 9] = w ? popcount(w & provNow) / popcount(w) : 0;
      out[o + 10] = p ? popcount(p & wantNow) / popcount(p) : 0;
      if (target) out[o + 11] = (r(x, target) & REL_COUNTER ? 1 : 0) - (r(target, x) & REL_COUNTER ? 1 : 0);
    }

    /* Features of every legal action, packed row by row: ints [type, src, tgt, txt, set x5], floats [NA], synergy floats [NSYN] (returned as `s`) */
    function encodeActions(view, dec, ctx) {
      const you = view.you, opp = 1 - you, n = dec.actions.length, I = new Int32Array(n * NAI), F = new Float32Array(n * NA), SY = new Float32Array(n * NSYN), X = new Float32Array(n * NTA), sc = R ? synergyContext(view) : null;
      const { where } = boardMap(view), stats = view.stats || {}, dp = n0(view.dp && view.dp[you]), oppHp = n0(view.hp && view.hp[opp]);
      const chosen = chosenOf(view, ctx), p = view.prompt;
      dec.actions.forEach((a, r) => {
        const io = r * NAI, fo = r * NA;
        let src = 0, tgt = 0, txt = 0, set = [];
        F[fo + 1] = dp / 10;
        switch (a.type) {
          case T.PLAY: {
            src = idxOfCard(view, a.id); const paid = typeof a.paid === 'number' ? a.paid : 0;
            F[fo] = paid / 10; F[fo + 1] = clamp((dp - paid) / 10, 0, 2); F[fo + 28] = n0(a.hp) / 10;   // part of the cost can be paid in HP
            if (a.tile >= 0) { F[fo + 2 + a.tile] = 1; tgt = laneCard(view, opp, a.tile); }   // the card this one would face across the table
            break;
          }
          case T.ATTACK: {
            src = idxOfCard(view, a.id);
            const as = stats[a.id] || {}, atkV = n0(as.a); F[fo + 6] = atkV / 10;
            if (a.target === 'P' || a.target === 'S') {
              const dmg = damageToPlayer(view, a.id);
              F[fo + (a.target === 'P' ? 12 : 13)] = 1; F[fo + 7] = oppHp / 30; F[fo + 16] = dmg / 30;
              F[fo + 15] = a.target === 'P' && dmg >= oppHp ? 1 : 0;
            } else {
              tgt = idxOfCard(view, a.target);
              const ts = stats[a.target] || {}, w = where.get(a.target), defV = n0(ts.d);
              F[fo + 7] = defV / 10; F[fo + 8] = clamp((atkV - defV) / 10, -1, 1);
              F[fo + 17] = view.st && view.st.asleep && view.st.asleep.includes(a.target) ? 1 : 0;
              if (w && w.row === 'back') { F[fo + 14] = 1; F[fo + 9] = 1; }
              else F[fo + (atkV > defV ? 9 : atkV === defV ? 10 : 11)] = 1;
            }
            break;
          }
          case T.MANUAL: case T.ACTIVE:
            src = idxOfCard(view, a.id); txt = txtBucket(a.ability.label);
            { const w = where.get(a.id); if (w && w.side === 0 && w.row === 'front') tgt = laneCard(view, opp, w.slot); }
            F[fo] = n0(a.ability.cost) / 10; F[fo + 1] = clamp((dp - n0(a.ability.cost)) / 10, 0, 2);
            F[fo + 18] = Math.min(n0(a.ability.count), 3) / 3; F[fo + 19] = Math.min(n0(a.ability.i), 3) / 3;
            break;
          case T.LOCATION: src = idxOfCard(view, a.id); break;
          case T.MULLIGAN: set = a.ids.map(id => idxOfCard(view, id)); F[fo + 20] = a.ids.length / MULL_MAX; break;
          case T.PCARD:
            src = idxOfOption(view, a.option); F[fo + 22 + zoneGroup(view, a.option.zone)] = 1;
            tgt = idxOfCard(view, Tactics.promptSrc(p));   // the card whose effect asked: an Equip prompt knows who equips
            set = chosen.map(id => { const o = p.options.find(x => x.id === id); return o ? idxOfOption(view, o) : 0; });
            F[fo + 21] = chosen.length / 5;
            break;
          case T.PCHOICE:
            txt = txtBucket(a.label); F[fo + 20] = a.n > 1 ? a.pos / (a.n - 1) : 0;
            if (typeof a.value === 'string' && view.cards && view.cards[a.value]) src = idxOfCard(view, a.value);   // a choice that names a card (a Masquerade card to play)
            tgt = idxOfCard(view, Tactics.promptSrc(p));
            break;
          case T.PNUM: F[fo + 20] = a.n > 1 ? a.pos / (a.n - 1) : 0; F[fo] = a.span ? (a.value - p.min) / a.span : 0; tgt = idxOfCard(view, Tactics.promptSrc(p)); break;
          case T.PDONE:
            set = chosen.map(id => { const o = p.options.find(x => x.id === id); return o ? idxOfOption(view, o) : 0; });
            F[fo + 21] = chosen.length / 5;
            break;
          default: break;
        }
        tactics.actionFeatures(view, a, T, X, r * NTA, p);
        I[io] = a.type; I[io + 1] = src; I[io + 2] = tgt; I[io + 3] = txt;
        for (let k = 0; k < MULL_MAX; k++) I[io + 4 + k] = set[k] || 0;
        if (sc) {
          if (a.type === T.MULLIGAN) {   // the cards that are kept: how well they work together
            const kept = view.zones['hand' + you].ids.filter(id => !a.ids.includes(id)).map(id => idxOfCard(view, id)).filter(Boolean); let pairs = 0, linked = 0;
            for (let x = 0; x < kept.length; x++) for (let y = x + 1; y < kept.length; y++) { pairs++; if ((rel[kept[x] * NC + kept[y]] | rel[kept[y] * NC + kept[x]]) & REL_HELPS) linked++; }
            SY[r * NSYN + 1] = pairs ? Math.min(linked, 3) / 3 : 0;
          } else if (src && (a.type === T.PLAY || a.type === T.ATTACK || a.type === T.MANUAL || a.type === T.ACTIVE || a.type === T.PCARD)) synergyOf(sc, src, a.id, SY, r * NSYN, a.type === T.ATTACK && tgt ? tgt : 0);
        }
      });
      return { i: I, f: F, s: SY, x: X };
    }

    /* The moves of a main-phase decision that are worth trying for real whatever the network thinks of them (the Extreme search's candidate list is the network's top moves, and a network that has not
       learned a combo scores its first step low): affordable Helidrop plays, equips and Helidrop grants, Masquerade-capable plays, a sweep (Delphine), and attacks that would win the game. */
    function tacticalPicks(view, dec) {
      const out = [];
      if (!dec || dec.kind !== 'main' || !tactics.enabled) return out;
      const snap = tactics.snapshot(view), B = tactics.bitsOf;
      const { FACT } = Tactics;
      dec.actions.forEach((a, i) => {
        if (a.type === T.PLAY) { const b = B(idxOfCard(view, a.id)); if (b & (FACT.HELI | FACT.HELI_GRANT | FACT.EQUIP | FACT.EQUIP_ALL | FACT.MASQ | FACT.NEUT_FAC | FACT.DON)) out.push(i); }
        else if (a.type === T.MANUAL || a.type === T.ACTIVE) { const l = String(a.ability.label || ''); if (/equip|helidrop|neutrali[sz]e all/i.test(l)) out.push(i); }
        else if (a.type === T.ATTACK && a.target === 'P' && snap.oppHp > 0 && damageToPlayer(view, a.id) >= snap.oppHp) out.push(i);
      });
      return out;
    }

    return { layout: L, decision, resolvePrompt, banRejected, encodeState, encodeActions, txtBucket, tacticalPicks, tactics };
  }

  /* Loop guard. A repeatable ability that costs nothing (e.g. the Museum's "move a card") can be used any number of times, so an AI that finds it
     attractive can shuffle cards back and forth until the turn's decision cap. Each such ability may be used at most `maxUses` times per turn
     (paid abilities are limited by DP anyway, and one-use abilities by the game). One guard per player; the counts reset when the turn changes. */
  const MAX_FREE_REPEATS = 2;
  /* An inference-time nudge against ending the turn early: DP that is not spent is lost at the end of the turn. Lowers the score of the END action by `bias`
     while a card could still be played; changes nothing when bias is 0 or the decision is not a main-phase one. Returns the scores to choose from. */
  function endBias(q, dec, bias) {
    if (!(bias > 0) || !dec || dec.kind !== 'main') return q;
    let end = -1, playable = false;
    for (let i = 0; i < dec.actions.length; i++) { const t = dec.actions[i].type; if (t === T.END) end = i; else if (t === T.PLAY) playable = true; }
    if (end < 0 || !playable) return q;
    const out = Array.from(q); out[end] -= bias; return out;
  }

  function createTurnGuard(maxUses = MAX_FREE_REPEATS) {
    let turn = null, uses = {};
    const key = msg => `${msg.id}|${msg.key}|${msg.i}`;
    const looping = a => a.msg.t === 'activate' && a.ability && a.ability.repeat && !a.ability.cost && (uses[key(a.msg)] || 0) >= maxUses;
    return {
      observe(view) { const now = view.turn ? `${view.turn.n}:${view.you}` : 'setup'; if (now !== turn) { turn = now; uses = {}; } },
      /* the decision without the actions that would repeat an ability too often (a decision is never left empty) */
      filter(dec) {
        if (!dec || dec.kind !== 'main') return dec;
        const kept = dec.actions.filter(a => !looping(a));
        return kept.length && kept.length < dec.actions.length ? Object.assign({}, dec, { actions: kept }) : dec;
      },
      /* call with every message that is sent */
      record(msg) { if (msg && msg.t === 'activate') uses[key(msg)] = (uses[key(msg)] || 0) + 1; },
    };
  }

  /* counts the decisions each seat has made in the current turn; the other seat answering in between must not reset a seat's count */
  function createTurnCounter() {
    let turn = null, counts = [0, 0];
    return { count(turnId, seat) { if (turnId !== turn) { turn = turnId; counts = [0, 0]; } return ++counts[seat]; } };
  }

  return { create, createTurnGuard, createTurnCounter, endBias, MAX_FREE_REPEATS, txtBucket, damageToPlayer, varyLocation, roomMaxHp, DEFAULT_MAX_HP, T, NTYPES, NTS, NTA };
});
