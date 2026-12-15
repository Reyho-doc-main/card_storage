(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TACGModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* width of the value head's hidden layer (used by PPO; DQN ignores the head) */
  const VALUE_HIDDEN = 64;
  /* width of the synergy layer's matchup vector (the layer itself is described at its tensors in specFor) */
  const SYN_HIDDEN = 16;
  /* width of the bottleneck of the per-card skip into the head (the two tensors Wsk1 and Wsk2 in specFor) */
  const SKIP_HIDDEN = 16;
  /* The size of a new model: wider than the first versions (PREVIOUS_CFG, which saved models keep: a manifest carries its own cfg) so that it can hold card-specific combos, plus the slot attention (`att`:
     the width of the attention from an action to the board's 12 slots, 0 = none, which is what models saved before it have). */
  /* a wider network for when the default one stops improving (train_ppo.js --size large): about 2.5 times the work per decision, so only worth it with the time to train it */
  const LARGE_CFG = { E: 48, T: 16, slot: 96, hand: 96, set: 48, loc: 32, s1: 640, s2: 640, act: 256, head: 640, att: 48 };
  const DEFAULT_CFG = { E: 32, T: 12, slot: 64, hand: 64, set: 32, loc: 24, s1: 384, s2: 384, act: 192, head: 384, att: 32 };
  const PREVIOUS_CFG = { E: 24, T: 12, slot: 64, hand: 64, set: 32, loc: 24, s1: 256, s2: 256, act: 128, head: 256 };

  /* Every learned tensor: [name, shape, init kind]. Order is the storage order in weights.bin. */
  function specFor(L, cfg) {
    const cv = cfg.E + L.S, dinSlot = cv + cfg.E + L.D_SLOT, dinHand = cv + L.D_HAND;
    const stateIn = L.BOARD * cfg.slot + cfg.hand + L.SETS * cfg.set + 2 * cfg.loc + L.NS + cfg.T;
    const actIn = L.NTYPES + 3 * cv + cfg.T + L.NA;
    return [
      ['EMB', [L.NC, cfg.E], 'emb'], ['TXT', [L.TXT_N, cfg.T], 'emb'],
      ['Wslot', [dinSlot, cfg.slot], 'w'], ['bslot', [cfg.slot], 'b'],
      ['Whand', [dinHand, cfg.hand], 'w'], ['bhand', [cfg.hand], 'b'],
      ['Wset', [L.SETS, cv, cfg.set], 'w'], ['bset', [L.SETS, cfg.set], 'b'],
      ['Wloc', [cv, cfg.loc], 'w'], ['bloc', [cfg.loc], 'b'],
      ['W1', [stateIn, cfg.s1], 'w'], ['b1', [cfg.s1], 'b'],
      ['W2', [cfg.s1, cfg.s2], 'w'], ['b2', [cfg.s2], 'b'],
      /* Location gates (FiLM): the two Locations decide how every hidden unit of the state network is scaled and shifted, h = h * (1 + gamma) + beta, so each
         pairing of Locations works like its own mode of the network instead of a few extra inputs among thousands. All zero at the start: exactly the network without gates. */
      ['Wg1', [2 * cfg.loc, 2 * cfg.s1], 'zero'], ['bg1', [2 * cfg.s1], 'b'],
      ['Wg2', [2 * cfg.loc, 2 * cfg.s2], 'zero'], ['bg2', [2 * cfg.s2], 'b'],
      /* Tactics inputs (features.js NTS / NTA: lethal, Helidrop, Equip, Masquerade, Don ...): added to the first layer of the state / action network. All zero at the start, so a model that was trained
         without them plays as before until it is trained further. */
      ['Wxs', [L.NTS, cfg.s1], 'zero'], ['Wxa', [L.NTA, cfg.act], 'zero'],
      ['Wa1', [actIn, cfg.act], 'w'], ['ba1', [cfg.act], 'b'],
      ...(cfg.att > 0 ? [
        /* Slot attention: every action looks at the 12 board slots (their own embeddings, not the compressed state), so that Equip, Manual, Play and prompt choices can read the units they are about.
           The output projection Ao starts at zero: the layer is added to the action's hidden vector (a residual), which makes it exactly nothing until it has learned something. */
        ['Aq', [cfg.act, cfg.att], 'w'], ['Ak', [cfg.slot, cfg.att], 'w'], ['Av', [cfg.slot, cfg.att], 'w'], ['Ao', [cfg.att, cfg.act], 'zero'],
      ] : []),
      ['Wa2', [cfg.act, cfg.act], 'w'], ['ba2', [cfg.act], 'b'],
      ['Wp', [cfg.s2, cfg.act], 'w'], ['bp', [cfg.act], 'b'],
      ['Wh1s', [cfg.s2, cfg.head], 'w'], ['Wh1a', [cfg.act, cfg.head], 'w'], ['Wh1i', [cfg.act, cfg.head], 'w'], ['bh1', [cfg.head], 'b'],
      ['Wh2', [cfg.head, 1], 'out'], ['bh2', [1], 'b'],
      ...(L.NSYN > 0 ? [
        /* Synergy layer. The 12 synergy features of an action (features.js: how its card fits the board, hand, Locations and enemy) enter the action's first layer directly (Wsyn),
           and through a matchup vector g = tanh(card . Rsa + features . Rsb + myLocation . Rlm + opponentLocation . Rlo + state . Rst) that is added back as g . Wsg: the same card scores
           differently against a different Location matchup. Every tensor that decides whether the layer does anything (Wsyn, Rsb, Rst, Rlo, Wsg) starts at zero, so a model without
           the layer, completed with these, plays exactly as before until it is trained further. */
        ['Wsyn', [L.NSYN, cfg.act], 'zero'], ['bsyn', [cfg.act], 'b'],
        ['Rsa', [cv, SYN_HIDDEN], 'w'], ['Rsb', [L.NSYN, SYN_HIDDEN], 'zero'], ['Rst', [cfg.s2, SYN_HIDDEN], 'zero'],
        ['Rlm', [cv, SYN_HIDDEN], 'w'], ['Rlo', [cv, SYN_HIDDEN], 'zero'],
        ['Wsg', [SYN_HIDDEN, cfg.act], 'zero'], ['bsg', [cfg.act], 'b'],
      ] : []),
      /* Two more paths added to a trained network without changing what it plays. Both are zero at the start, so a model saved without them (completeParams) plays as before until it is trained further.
         Action modulation (FiLM): the state decides how every hidden unit of the ACTION network is scaled and shifted, h = h * (1 + gamma) + beta, with [gamma, beta] = hS . Wfa + bfa. It is one
         product per decision and a multiply-add per action, so the same action reads differently in a different state (before, the state only reached the action through the head's gate).
         Card skip: the action's source card (its embedding and static features) goes through a narrow bottleneck straight into the head's pre-activation, relu(card . Wsk1) . Wsk2, so a card can have
         its own effect on its score without having to pass the two action layers. Wsk2 is the zero factor: until it learns something, Wsk1 gets no gradient and the path is exactly nothing. */
      ['Wfa', [cfg.s2, 2 * cfg.act], 'zero'], ['bfa', [2 * cfg.act], 'b'],
      ['Wsk1', [cv, SKIP_HIDDEN], 'w'], ['Wsk2', [SKIP_HIDDEN, cfg.head], 'zero'],
      /* ORDER MATTERS: the value head (Wv1 bv1 Wv2 bv2) must stay the LAST four tensors. An imitation step has no gradient for it, and the optimiser pairs its stored momentum with gradients by position,
         so anything placed after the value head would be paired with the wrong momentum (test/spec_order.js). */
      ['Wv1', [cfg.s2, VALUE_HIDDEN], 'w'], ['bv1', [VALUE_HIDDEN], 'b'], ['Wv2', [VALUE_HIDDEN, 1], 'out'], ['bv2', [1], 'b'],
    ];
  }

  const size = shape => shape.reduce((a, b) => a * b, 1);
  const fanIn = shape => (shape.length === 3 ? shape[1] : shape[0]);

  function fnv(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16);
  }

  /* What the network structurally depends on, apart from the card table: weights with a different key are refused. Cards and static features
     may change (the model is then migrated, see migrate.js); these may not. */
  const LAYOUT_KEYS = ['FEATURE_VERSION', 'BOARD', 'EQ', 'HAND', 'SETS', 'TXT_N', 'D_SLOT', 'D_HAND', 'NS', 'NA', 'NAI', 'NTS', 'NTA', 'NTYPES', 'MULL_MAX'];
  const layoutKey = (L, cfg) => fnv(JSON.stringify([LAYOUT_KEYS.map(k => L[k]), cfg]));
  /* the key of a version 3 model (before the tactics inputs and the slot attention): tools/upgrade_models.js recognises such a model by it and rewrites its manifest */
  const LEGACY_LAYOUT_KEYS = ['FEATURE_VERSION', 'BOARD', 'EQ', 'HAND', 'SETS', 'TXT_N', 'D_SLOT', 'D_HAND', 'NS', 'NA', 'NAI', 'NTYPES', 'MULL_MAX'];
  const legacyLayoutKey = (L, cfg) => fnv(JSON.stringify([LEGACY_LAYOUT_KEYS.map(k => (k === 'FEATURE_VERSION' ? 3 : L[k])), cfg]));

  /* 'ok': the weights were trained with exactly this card table. 'migrate': same network, different cards/features. Anything else throws. */
  function compatibility(manifest, L, meta) {
    if (manifest.layoutKey !== layoutKey(L, manifest.cfg)) {
      if (manifest.layoutKey === legacyLayoutKey(L, manifest.cfg)) throw new Error('These weights are from before the tactics inputs and the slot attention (feature version 3). Carry them over with: node tools/upgrade_models.js <models folder>');
      throw new Error('These weights were trained with a different network or feature layout (feature code changed). They cannot be reused; train a new model.');
    }
    return manifest.metaHash === meta.hash ? 'ok' : 'migrate';
  }

  function rngFrom(seed) {
    let a = seed >>> 0;
    const uniform = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    return () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform());
  }

  function initParams(L, cfg, seed = 1) {
    const normal = rngFrom(seed), params = {};
    for (const [name, shape, kind] of specFor(L, cfg)) {
      const a = new Float32Array(size(shape));
      const std = kind === 'w' ? Math.sqrt(2 / fanIn(shape)) : kind === 'out' ? 0.01 : kind === 'emb' ? 0.1 : 0;
      if (std) for (let i = 0; i < a.length; i++) a[i] = normal() * std;
      params[name] = a;
    }
    return params;
  }

  /* Models saved before a tensor existed (the value head, the location gates) lack it: give them freshly initialised ones so they stay loadable.
     The gates start at zero, which is the network without gates, so such a model plays exactly as before until it is trained further. */
  function completeParams(L, cfg, params) {
    const missing = specFor(L, cfg).filter(([name]) => !params[name]);
    if (!missing.length) return params;
    const fresh = initParams(L, cfg, 1), out = Object.assign({}, params);
    for (const [name] of missing) out[name] = fresh[name];
    return out;
  }

  function pack(L, cfg, params, meta, extra) {
    const spec = specFor(L, cfg), total = spec.reduce((n, s) => n + size(s[1]), 0), buf = new Float32Array(total), tensors = [];
    let off = 0;
    for (const [name, shape] of spec) { buf.set(params[name], off); tensors.push({ name, shape, offset: off }); off += size(shape); }
    const identity = { layoutKey: layoutKey(L, cfg), metaHash: meta.hash, cards: meta.keys, featureNames: meta.featureNames };
    return { buffer: buf.buffer, manifest: Object.assign({ version: 2, cfg, tensors }, identity, extra) };
  }

  function unpack(manifest, buffer) {
    const all = new Float32Array(buffer), params = {};
    for (const t of manifest.tensors) params[t.name] = all.subarray(t.offset, t.offset + size(t.shape));
    return params;
  }

  /* Plain-JS inference: Q-values for every legal action of one state. No dependencies, so it runs identically in workers and in the browser. */
  function createForward(L, cfg, meta, params) {
    const { E, T: TD } = cfg, S = L.S, cv = E + S, P = params;
    const STATIC = new Float32Array(L.NC * S);
    meta.static.forEach((row, i) => STATIC.set(row, i * S));
    const dinSlot = cv + E + L.D_SLOT, dinHand = cv + L.D_HAND;
    const stateIn = L.BOARD * cfg.slot + cfg.hand + L.SETS * cfg.set + 2 * cfg.loc + L.NS + TD;
    const actIn = L.NTYPES + 3 * cv + TD + L.NA;

    const xSlot = new Float32Array(dinSlot), xHand = new Float32Array(dinHand), xSet = new Float32Array(cv), xLoc = new Float32Array(cv);
    const sIn = new Float32Array(stateIn), h1 = new Float32Array(cfg.s1), hS = new Float32Array(cfg.s2), gate = new Float32Array(cfg.act);
    const zS = new Float32Array(cfg.head), aIn = new Float32Array(actIn), hA1 = new Float32Array(cfg.act), hA = new Float32Array(cfg.act), z = new Float32Array(cfg.head);
    /* mix = Wh1a + gate * Wh1i depends only on the state, so it is built once per decision rather than once per action */
    const mix = new Float32Array(cfg.act * cfg.head), emptySlot = new Float32Array(cfg.slot);
    let emptyReady = false;
    const hHand = new Float32Array(cfg.hand), hV = new Float32Array(VALUE_HIDDEN);
    /* action modulation and card skip (see their tensors in specFor); models without the tensors behave as if they were zero */
    const modOn = !!(P.Wfa && P.bfa), filmA = new Float32Array(2 * cfg.act), skipOn = !!(P.Wsk1 && P.Wsk2), skipH = new Float32Array(SKIP_HIDDEN);
    /* synergy layer: the state's part of the matchup vector (synState) is built once per decision, the rest once per action */
    const synOn = (L.NSYN | 0) > 0 && !!(P.Wsyn && P.Rsa && P.Rsb && P.Rst && P.Rlm && P.Rlo && P.Wsg), NSYN = L.NSYN | 0;
    const synState = new Float32Array(SYN_HIDDEN), synTmp = new Float32Array(SYN_HIDDEN), synPre = new Float32Array(SYN_HIDDEN);
    /* slot attention (cfg.att > 0): keys and values of the 12 slots, built once per decision */
    const att = cfg.att | 0, attOn = att > 0 && !!(P.Aq && P.Ak && P.Av && P.Ao), attK = new Float32Array(L.BOARD * Math.max(att, 1)), attV = new Float32Array(L.BOARD * Math.max(att, 1));
    const slotEmpty = new Uint8Array(L.BOARD), attQ = new Float32Array(Math.max(att, 1)), attW = new Float32Array(L.BOARD), attCtx = new Float32Array(Math.max(att, 1));
    /* location gates: the Location features sit in the state vector at locOff; models without gate tensors (saved earlier) behave like all-zero gates */
    const gated = !!(P.Wg1 && P.Wg2), locOff = L.BOARD * cfg.slot + cfg.hand + L.SETS * cfg.set, film = new Float32Array(2 * Math.max(cfg.s1, cfg.s2));
    function modulate(h, n, W, bias) {
      dense(film, 0, sIn, locOff, 2 * cfg.loc, W, 0, 2 * n, bias, 0, false);
      for (let j = 0; j < n; j++) h[j] = h[j] * (1 + film[j]) + film[n + j];
    }

    const card = (buf, off, idx) => { buf.set(P.EMB.subarray(idx * E, idx * E + E), off); buf.set(STATIC.subarray(idx * S, idx * S + S), off + E); };
    /* out[oo..oo+nOut) = relu?(bias + x[xo..xo+nIn) . W) */
    function dense(out, oo, x, xo, nIn, W, wo, nOut, bias, bo, relu) {
      for (let j = 0; j < nOut; j++) out[oo + j] = bias ? bias[bo + j] : 0;
      for (let i = 0; i < nIn; i++) {
        const v = x[xo + i]; if (v === 0) continue;
        const r = wo + i * nOut;
        for (let j = 0; j < nOut; j++) out[oo + j] += v * W[r + j];
      }
      if (relu) for (let j = 0; j < nOut; j++) if (out[oo + j] < 0) out[oo + j] = 0;
    }

    function encodeState(si, sf, sx) {
      let o = 0;
      for (let s = 0; s < L.BOARD; s++) {
        /* every empty tile produces the same output, so it is computed once */
        const empty = !si[L.I_SLOT + s] && sf[L.F_SLOT + s * L.D_SLOT] === 0;
        slotEmpty[s] = empty ? 1 : 0;
        if (empty && emptyReady) { sIn.set(emptySlot, o); o += cfg.slot; continue; }
        card(xSlot, 0, si[L.I_SLOT + s]);
        for (let k = 0; k < E; k++) xSlot[cv + k] = 0;
        for (let q = 0; q < L.EQ; q++) { const e = si[L.I_EQ + s * L.EQ + q]; for (let k = 0; k < E; k++) xSlot[cv + k] += P.EMB[e * E + k]; }
        for (let k = 0; k < L.D_SLOT; k++) xSlot[cv + E + k] = sf[L.F_SLOT + s * L.D_SLOT + k];
        dense(sIn, o, xSlot, 0, dinSlot, P.Wslot, 0, cfg.slot, P.bslot, 0, true);
        if (empty) { emptySlot.set(sIn.subarray(o, o + cfg.slot)); emptyReady = true; }
        o += cfg.slot;
      }
      sIn.fill(0, o, o + cfg.hand);
      for (let h = 0; h < L.HAND; h++) {
        const idx = si[L.I_HAND + h]; if (!idx) continue;
        card(xHand, 0, idx);
        for (let k = 0; k < L.D_HAND; k++) xHand[cv + k] = sf[L.F_HAND + h * L.D_HAND + k];
        dense(hHand, 0, xHand, 0, dinHand, P.Whand, 0, cfg.hand, P.bhand, 0, true);
        for (let j = 0; j < cfg.hand; j++) sIn[o + j] += hHand[j];
      }
      o += cfg.hand;
      for (let set = 0; set < L.SETS; set++) {
        xSet.fill(0); let n = 0;
        for (let w = 0; w < L.W; w++) {
          let bits = si[L.I_SETS + set * L.W + w];
          while (bits) {
            const low = bits & -bits, idx = w * 32 + (31 - Math.clz32(low));
            bits ^= low; n++;
            for (let k = 0; k < E; k++) xSet[k] += P.EMB[idx * E + k];
            for (let k = 0; k < S; k++) xSet[E + k] += STATIC[idx * S + k];
          }
        }
        if (n) for (let k = 0; k < cv; k++) xSet[k] /= n;
        dense(sIn, o, xSet, 0, cv, P.Wset, set * cv * cfg.set, cfg.set, P.bset, set * cfg.set, true); o += cfg.set;
      }
      for (let l = 0; l < 2; l++) { card(xLoc, 0, si[L.I_LOC + l]); dense(sIn, o, xLoc, 0, cv, P.Wloc, 0, cfg.loc, P.bloc, 0, true); o += cfg.loc; }
      for (let k = 0; k < L.NS; k++) sIn[o + k] = sf[L.F_SCAL + k];
      o += L.NS;
      const title = si[L.I_TITLE];
      for (let k = 0; k < TD; k++) sIn[o + k] = P.TXT[title * TD + k];
      dense(h1, 0, sIn, 0, stateIn, P.W1, 0, cfg.s1, P.b1, 0, false);
      if (sx && P.Wxs) addDense(h1, sx, P.Wxs, L.NTS, cfg.s1);
      for (let j = 0; j < cfg.s1; j++) if (h1[j] < 0) h1[j] = 0;
      if (gated) modulate(h1, cfg.s1, P.Wg1, P.bg1);
      dense(hS, 0, h1, 0, cfg.s1, P.W2, 0, cfg.s2, P.b2, 0, true);
      if (gated) modulate(hS, cfg.s2, P.Wg2, P.bg2);
      dense(gate, 0, hS, 0, cfg.s2, P.Wp, 0, cfg.act, P.bp, 0, true);
      dense(zS, 0, hS, 0, cfg.s2, P.Wh1s, 0, cfg.head, P.bh1, 0, false);
      for (let i = 0; i < cfg.act; i++) { const g = gate[i], r = i * cfg.head; for (let j = 0; j < cfg.head; j++) mix[r + j] = P.Wh1a[r + j] + g * P.Wh1i[r + j]; }
      if (modOn) dense(filmA, 0, hS, 0, cfg.s2, P.Wfa, 0, 2 * cfg.act, P.bfa, 0, false);
      if (synOn) {
        card(xLoc, 0, si[L.I_LOC]); dense(synState, 0, xLoc, 0, cv, P.Rlm, 0, SYN_HIDDEN, null, 0, false);
        card(xLoc, 0, si[L.I_LOC + 1]); dense(synTmp, 0, xLoc, 0, cv, P.Rlo, 0, SYN_HIDDEN, null, 0, false);
        for (let j = 0; j < SYN_HIDDEN; j++) synState[j] += synTmp[j];
        dense(synTmp, 0, hS, 0, cfg.s2, P.Rst, 0, SYN_HIDDEN, null, 0, false);
        for (let j = 0; j < SYN_HIDDEN; j++) synState[j] += synTmp[j];
      }
      if (attOn) for (let s = 0; s < L.BOARD; s++) {
        dense(attK, s * att, sIn, s * cfg.slot, cfg.slot, P.Ak, 0, att, null, 0, false);
        dense(attV, s * att, sIn, s * cfg.slot, cfg.slot, P.Av, 0, att, null, 0, false);
      }
    }

    /* out += x . W for a dense extra-input vector (the zero entries are skipped) */
    function addDense(out, x, W, nIn, nOut) {
      for (let i = 0; i < nIn; i++) { const v = x[i]; if (v === 0) continue; const r = i * nOut; for (let j = 0; j < nOut; j++) out[j] += v * W[r + j]; }
    }

    function qRow(ai, af, ax, ay, r) {
      const io = r * L.NAI, fo = r * L.NA;
      aIn.fill(0);
      aIn[ai[io]] = 1;
      let o = L.NTYPES;
      card(aIn, o, ai[io + 1]); o += cv;
      card(aIn, o, ai[io + 2]); o += cv;
      let n = 0;
      for (let k = 0; k < L.MULL_MAX; k++) {
        const idx = ai[io + 4 + k]; if (!idx) continue;
        n++;
        for (let j = 0; j < E; j++) aIn[o + j] += P.EMB[idx * E + j];
        for (let j = 0; j < S; j++) aIn[o + E + j] += STATIC[idx * S + j];
      }
      if (n) for (let j = 0; j < cv; j++) aIn[o + j] /= n;
      o += cv;
      const txt = ai[io + 3];
      for (let k = 0; k < TD; k++) aIn[o + k] = P.TXT[txt * TD + k];
      o += TD;
      for (let k = 0; k < L.NA; k++) aIn[o + k] = af[fo + k];
      dense(hA1, 0, aIn, 0, actIn, P.Wa1, 0, cfg.act, P.ba1, 0, false);
      if (ax && P.Wxa) { const xo = r * L.NTA; for (let i = 0; i < L.NTA; i++) { const v = ax[xo + i]; if (v === 0) continue; const wr = i * cfg.act; for (let j = 0; j < cfg.act; j++) hA1[j] += v * P.Wxa[wr + j]; } }
      if (synOn && ay) {
        /* the action's synergy features, directly and through the matchup vector (its card is the one already written into aIn at offset NTYPES) */
        dense(synPre, 0, aIn, L.NTYPES, cv, P.Rsa, 0, SYN_HIDDEN, null, 0, false);
        const so = r * NSYN;
        for (let i = 0; i < NSYN; i++) {
          const v = ay[so + i]; if (v === 0) continue;
          for (let j = 0; j < SYN_HIDDEN; j++) synPre[j] += v * P.Rsb[i * SYN_HIDDEN + j];
          for (let j = 0; j < cfg.act; j++) hA1[j] += v * P.Wsyn[i * cfg.act + j];
        }
        for (let k = 0; k < SYN_HIDDEN; k++) {
          const g = Math.tanh(synPre[k] + synState[k]); if (g === 0) continue;
          for (let j = 0; j < cfg.act; j++) hA1[j] += g * P.Wsg[k * cfg.act + j];
        }
        for (let j = 0; j < cfg.act; j++) hA1[j] += P.bsyn[j] + P.bsg[j];
      }
      for (let j = 0; j < cfg.act; j++) if (hA1[j] < 0) hA1[j] = 0;
      if (attOn) {
        /* the action asks, the non-empty slots answer (empty ones are masked out: the same -1e9 the training graph uses, so an empty board gives a uniform average of constants) */
        attQ.fill(0);
        for (let i = 0; i < cfg.act; i++) { const v = hA1[i]; if (v === 0) continue; const wr = i * att; for (let k = 0; k < att; k++) attQ[k] += v * P.Aq[wr + k]; }
        const scale = 1 / Math.sqrt(att); let max = -Infinity, live = 0;
        for (let s = 0; s < L.BOARD; s++) { let d = 0; for (let k = 0; k < att; k++) d += attQ[k] * attK[s * att + k]; attW[s] = d * scale; if (!slotEmpty[s]) { live++; if (attW[s] > max) max = attW[s]; } }
        /* the training graph adds -1e9 to an empty slot's score; in 32-bit floats that wipes out the score itself, so a board with nothing on it averages all 12 slots equally */
        let sum = 0; for (let s = 0; s < L.BOARD; s++) { attW[s] = !live ? 1 : slotEmpty[s] ? 0 : Math.exp(attW[s] - max); sum += attW[s]; }
        attCtx.fill(0);
        for (let s = 0; s < L.BOARD; s++) { const w = attW[s] / sum; for (let k = 0; k < att; k++) attCtx[k] += w * attV[s * att + k]; }
        for (let k = 0; k < att; k++) { const c = attCtx[k]; if (c === 0) continue; const wr = k * cfg.act; for (let j = 0; j < cfg.act; j++) hA1[j] += c * P.Ao[wr + j]; }
      }
      if (modOn) for (let j = 0; j < cfg.act; j++) hA1[j] = hA1[j] * (1 + filmA[j]) + filmA[cfg.act + j];
      dense(hA, 0, hA1, 0, cfg.act, P.Wa2, 0, cfg.act, P.ba2, 0, true);
      for (let j = 0; j < cfg.head; j++) z[j] = zS[j];
      for (let i = 0; i < cfg.act; i++) {
        const a = hA[i];
        if (a === 0) continue;
        const r1 = i * cfg.head;
        for (let j = 0; j < cfg.head; j++) z[j] += a * mix[r1 + j];
      }
      if (skipOn) {
        dense(skipH, 0, aIn, L.NTYPES, cv, P.Wsk1, 0, SKIP_HIDDEN, null, 0, true);   // the action's source card is the one already written into aIn at offset NTYPES
        for (let i = 0; i < SKIP_HIDDEN; i++) { const v = skipH[i]; if (v === 0) continue; const r1 = i * cfg.head; for (let j = 0; j < cfg.head; j++) z[j] += v * P.Wsk2[r1 + j]; }
      }
      let q = P.bh2[0];
      for (let j = 0; j < cfg.head; j++) if (z[j] > 0) q += z[j] * P.Wh2[j];
      return q;
    }

    /* state value from the encoded state (valid right after encodeState) */
    function valueOfState() {
      dense(hV, 0, hS, 0, cfg.s2, P.Wv1, 0, VALUE_HIDDEN, P.bv1, 0, true);
      let v = P.bv2[0];
      for (let j = 0; j < VALUE_HIDDEN; j++) v += hV[j] * P.Wv2[j];
      return v;
    }

    return {
      /* scores of every legal action (Q-values for DQN, policy logits for PPO) and the state's value, from one state encoding */
      evaluate(state, actions, n) {
        encodeState(state.i, state.f, state.x);
        const scores = new Float32Array(n);
        for (let r = 0; r < n; r++) scores[r] = qRow(actions.i, actions.f, actions.x, actions.s, r);
        return { scores, value: valueOfState() };
      },
      q(state, actions, n) {
        encodeState(state.i, state.f, state.x);
        const out = new Float32Array(n);
        for (let r = 0; r < n; r++) out[r] = qRow(actions.i, actions.f, actions.x, actions.s, r);
        return out;
      },
    };
  }

  return { DEFAULT_CFG, LARGE_CFG, PREVIOUS_CFG, VALUE_HIDDEN, SYN_HIDDEN, SKIP_HIDDEN, specFor, layoutKey, legacyLayoutKey, compatibility, initParams, completeParams, pack, unpack, createForward, size };
});
