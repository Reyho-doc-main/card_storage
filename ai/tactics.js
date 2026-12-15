(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./cardfacts'));
  else root.TACGTactics = factory(root.TACGCardFacts);
})(typeof self !== 'undefined' ? self : this, function (CardFacts) {
  'use strict';

  /* Tactical reading of a game view: what a move is worth in terms of damage, lethal, blockers cleared and combos (Helidrop, Equip, Masquerade, Don, Rhodes Island, Delphine).

     It is used twice, so that both always agree about the rules:
       - features.js turns the numbers into extra network inputs (the NTS state features and NTA action features below), and
       - bots.js (the heuristic player that teaches the network by behaviour cloning) scores moves with the same functions.

     Everything is estimated from what a player sees (the view). It is not the engine: a number may be off where an effect is invisible to the view, which is why the network only receives these
     as hints next to the raw board, and why the heuristic uses them for ranking rather than as proof. test/tactics.js checks the most important ones against real engine plays. */
  const { FACT } = CardFacts;
  const FRONT = 4, BACK = 2;
  const NTS = 24 + 12 * 6;   // state features: 24 global numbers, then 6 per board slot (12 slots)
  const NTA = 24;            // action features
  const SLOT_D = 6;
  /* the id of the card whose effect asked a prompt: the view gives it as { id, name, tag, cause } (null when there is none) */
  const promptSrc = p => (p && p.src ? (typeof p.src === 'string' ? p.src : p.src.id || null) : null);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const n0 = v => (typeof v === 'number' && isFinite(v) ? v : 0);

  function create(meta, deps = {}) {
    const NC = meta.keys.length + 1, facts = meta.facts || null;
    const idxByKey = new Map(meta.keys.map((k, i) => [k, i + 1])), names = meta.featureNames || [];
    const col = n => names.indexOf(n), cAtk = col('atk'), cDfn = col('dfn'), cCost = col('cost');
    const factionCols = names.map((n, i) => (n.startsWith('faction:') ? [n.slice(8), i] : null)).filter(Boolean);
    const factionOfIdx = new Array(NC).fill('');
    for (let i = 1; i < NC; i++) { const row = meta.static[i]; for (const [f, c] of factionCols) if (row[c]) factionOfIdx[i] = f; }
    const damageToPlayer = deps.damageToPlayer || ((view, id) => n0(((view.stats || {})[id] || {}).a));
    const enabled = !!facts;

    const bitsOf = idx => (facts && idx ? facts.bits[idx] | 0 : 0);
    const hasBit = (idx, bit) => (bitsOf(idx) & bit) !== 0;
    const staticOf = idx => (idx ? { atk: Math.round(n0(meta.static[idx][cAtk]) * 10), dfn: Math.round(n0(meta.static[idx][cDfn]) * 10), cost: Math.round(n0(meta.static[idx][cCost]) * 10) } : { atk: 0, dfn: 0, cost: 0 });
    const idxOfCard = (view, id) => { const c = view.cards && view.cards[id]; return c ? idxByKey.get(c.key) || 0 : 0; };

    /* ---------------------------------------------------------------- the board, read once per view */
    const memo = new WeakMap();
    function snapshot(view) {
      const have = memo.get(view); if (have) return have;
      const you = view.you, opp = 1 - you, turnN = n0(view.turn && view.turn.n), st = view.stats || {}, fl = view.flags || {}, asleep = new Set((view.st && view.st.asleep) || []);
      const zone = z => (view.zones[z] && view.zones[z].ids) || [];
      const side = (seat, row, n) => { const out = []; for (let i = 0; i < n; i++) { const ids = zone(`${row}${seat}_${i}`); out.push(ids.length ? { id: ids[0], slot: i, stack: ids, idx: idxOfCard(view, ids[0]), st: st[ids[0]] || {}, fl: fl[ids[0]] || {}, asleep: asleep.has(ids[0]) } : null); } return out; };
      const myFront = side(you, 'front', FRONT), oppFront = side(opp, 'front', FRONT), myBack = side(you, 'back', BACK), oppBack = side(opp, 'back', BACK);
      const loc = seat => { const id = zone('loc' + seat)[0]; return id ? ((view.cards[id] || {}).key || '') : ''; };
      const snap = {
        view, you, opp, turnN, dp: n0(view.dp && view.dp[you]), hp: n0(view.hp && view.hp[you]), oppHp: n0(view.hp && view.hp[opp]), asleep,
        myFront, oppFront, myBack, oppBack, locMe: loc(you), locOpp: loc(opp),
        riMe: loc(you) === 'location_rhodesisland', riOpp: loc(opp) === 'location_rhodesisland',
        blockers: oppFront.filter(c => c && !c.asleep).length, hand: zone('hand' + you),
      };
      memo.set(view, snap); return snap;
    }

    const fresh = (snap, fl) => !!fl && (fl.pt === snap.turnN || fl.eqPt === snap.turnN);
    const maxAttacks = (snap, c) => { const fl = c.fl || {}; return 1 + n0(fl.xa) + (fl.xt === snap.turnN ? n0(fl.xn) : 0) + (hasBit(c.idx, FACT.XATK) ? 1 : 0); };
    /* does the stack (the card and what is equipped to it) have Helidrop: printed, or gained by an effect (flags gh / ghEq) */
    const stackHeli = (view, c) => !!c && ((c.fl && (c.fl.gh || (c.fl.ghEq && c.fl.ghEq.length))) || c.stack.some(id => hasBit(idxOfCard(view, id), FACT.HELI)));
    const rangeOf = c => (c.st && c.st.r) || 'Short';

    /* HP a hit of `atk` does to the player from a card of range `range`, given the enemy's blockers: 0 when a Short card is blocked */
    function faceHit(snap, atk, range, blockers = snap.blockers) {
      if (range === 'Long') return atk;
      if (range === 'Medium') return blockers ? Math.ceil(atk / 2) : atk;   // halved only while an enemy card can block (the same estimate as features.js damageToPlayer)
      return blockers ? 0 : atk;
    }

    /* ---------------------------------------------------------------- attackers that can act right now */
    function attackers(snap) {
      if (snap._att) return snap._att;
      const out = [], view = snap.view, atk = view.atk || {};
      for (const c of snap.myFront) {
        if (!c) continue;
        const a = atk[c.id]; if (!a || a.why) continue;
        const left = Math.max(1, maxAttacks(snap, c) - n0(c.fl.att));
        const face = a.p ? damageToPlayer(view, c.id) : 0;
        out.push({ id: c.id, c, left, face, canFace: !!a.p, targets: a.t || [] });
      }
      return (snap._att = out);
    }
    const faceNow = (snap, except) => attackers(snap).reduce((n, a) => (a.id === except ? n : n + a.face * a.left), 0);

    /* ---------------------------------------------------------------- Helidrop: cards in hand that can attack the turn they come down */
    function heliHand(snap) {
      const view = snap.view, costs = view.costs || {}, out = [];
      for (const id of snap.hand) {
        const cost = costs[id]; if (!cost || !cost.ok) continue;
        const idx = idxOfCard(view, id), grant = hasBit(idx, FACT.HELI_GRANT), s = staticOf(idx), paid = typeof cost.paid === 'number' ? cost.paid : 0;
        if (!hasBit(idx, FACT.HELI) && !(grant && snap.dp >= paid + 2) || hasBit(idx, FACT.NOATK)) continue;
        const range = hasBit(idx, FACT.LONG) ? 'Long' : hasBit(idx, FACT.MEDIUM) ? 'Medium' : 'Short';
        out.push({ id, idx, paid, atk: s.atk, range, face: faceHit(snap, s.atk, range), grant: grant && !hasBit(idx, FACT.HELI) });
      }
      return out;
    }
    /* the most face damage a set of affordable Helidrop plays can add this turn (small knapsack over the DP in hand) */
    function bestHeliFace(snap, list = heliHand(snap)) {
      let best = 0; const n = list.length;
      for (let m = 1; m < 1 << Math.min(n, 6); m++) {
        let cost = 0, face = 0;
        for (let i = 0; i < n && i < 6; i++) if (m >> i & 1) { cost += list[i].paid + (list[i].grant ? 2 : 0); face += list[i].face; }
        if (cost <= snap.dp && face > best) best = face;
      }
      return best;
    }

    /* ---------------------------------------------------------------- Don and Rhodes Island */
    /* a card counts as Siracusa for a Don card when it is one, or when its controller has Rhodes Island and the card has any faction */
    const qualifies = (ri, idx) => !!idx && (factionOfIdx[idx] === 'Siracusa' || (ri && !!factionOfIdx[idx]));
    const qualifiesForDon = (snap, idx) => qualifies(snap.riMe, idx);
    /* what a card with Don gains when it stands on front tile `slot` of `front`: the stats of its adjacent cards that count as Siracusa */
    function donGain(front, ri, slot) {
      let a = 0, d = 0;
      for (const j of [slot - 1, slot + 1]) { const c = front[j]; if (c && qualifies(ri, c.idx)) { a += n0(c.st.a); d += n0(c.st.d); } }
      return { a, d };
    }
    const donGainAt = (snap, slot) => donGain(snap.myFront, snap.riMe, slot);
    /* what a card standing on tile `slot` adds to the Don cards next to it (its own ATK and DEF, if it counts as Siracusa) */
    function donFeedAt(snap, idx, slot, s = staticOf(idx)) {
      if (!qualifies(snap.riMe, idx)) return 0;
      let gain = 0;
      for (const j of [slot - 1, slot + 1]) { const c = snap.myFront[j]; if (c && hasBit(c.idx, FACT.DON) && !c.asleep) gain += s.atk + s.dfn; }
      return gain;
    }

    /* ---------------------------------------------------------------- Equip */
    /* What equipping `candId` under `host` (both ids on my side, or the candidate an enemy's) does. Mirrors engine.js equip(): the stack's ATK / DEF add up; the stack counts as having attacked if
       either card did; an operator played this turn (or an enemy one) leaves the stack unable to attack unless it has Helidrop, and a Helidrop card passes it on. */
    function equipOutcome(snap, hostId, candId) {
      const view = snap.view, find = id => snap.myFront.concat(snap.myBack, snap.oppFront, snap.oppBack).find(c => c && c.id === id);
      const host = find(hostId), cand = find(candId); if (!host || !cand) return null;
      const foreign = snap.oppFront.concat(snap.oppBack).includes(cand) || cand.fl.eqForeign === snap.turnN;
      const gainA = n0(cand.st.a), gainD = n0(cand.st.d), before = view.atk && view.atk[hostId] && !view.atk[hostId].why;
      const attAfter = Math.max(n0(host.fl.att), n0(cand.fl.att)), heliAfter = stackHeli(view, host) || stackHeli(view, cand);
      const young = fresh(snap, host.fl) || fresh(snap, cand.fl) || foreign;
      const front = snap.myFront.includes(host), canAfter = front && attAfter < maxAttacks(snap, host) && (!young || heliAfter);
      const atkAfter = n0(host.st.a) + gainA, range = rangeOf(host);
      const face = canAfter && !hasBit(host.idx, FACT.NOATK) ? faceHit(snap, atkAfter, range) : 0;
      let clears = 0;
      if (canAfter) for (const t of snap.oppFront) if (t && !t.asleep) { const d = n0(t.st.d); if (n0(host.st.a) <= d && atkAfter > d) clears++; }
      const others = attackers(snap).filter(a => a.id !== hostId && a.id !== candId).reduce((n, a) => n + a.face * a.left, 0);   // the equipped card goes underneath: it no longer attacks on its own
      return { gainA, gainD, hostA: n0(host.st.a), hostBefore: !!before, canAfter, locks: !!before && !canAfter, face, clears, lethal: canAfter && face + others >= snap.oppHp && snap.oppHp > 0, foreign, atkAfter };
    }
    /* the best candidate for a host's Equip ability, by what it does: lethal, then blockers cleared, then ATK gained while the host can still attack */
    function bestEquip(snap, hostId) {
      const cands = snap.myFront.concat(snap.myBack).filter(c => c && c.id !== hostId && isOperator(snap, c));
      let best = null;
      for (const c of cands) {
        const o = equipOutcome(snap, hostId, c.id); if (!o) continue;
        const score = (o.lethal ? 1000 : 0) + o.clears * 100 + (o.canAfter ? o.gainA * 4 + o.gainD : -o.hostA * 5) + (o.locks ? -200 : 0);
        if (!best || score > best.score) best = Object.assign({ score, cand: c.id }, o);
      }
      return best;
    }
    const isOperator = (snap, c) => !!c && (snap.view.stats || {})[c.id] !== undefined;   // only operators and summons have combat stats

    /* A finishing hit that exists only if cards are played and equipped BEFORE anything attacks: an Equip card in hand (the host, played this turn) takes an operator (the candidate) underneath, and the stack
       attacks at once because the host or the candidate has Helidrop. The candidate is an operator on my side that has not attacked (the stack would count as having attacked), or a Helidrop operator in hand
       that is played first. Returns { host, cand, candInHand, face } for the best such plan that reaches the opponent's HP with the DP in hand, or null. */
    function equipComboLethal(snap) {
      const view = snap.view, costs = view.costs || {};
      if (!(snap.oppHp > 0)) return null;
      const paidOf = id => (costs[id] && typeof costs[id].paid === 'number' ? costs[id].paid : 0), okOf = id => !!(costs[id] && costs[id].ok);
      const field = snap.myFront.concat(snap.myBack).filter(c => c && isOperator(snap, c) && !n0(c.fl.att) && !hasBit(c.idx, FACT.NOATK));
      const heliHandUnits = snap.hand.filter(id => okOf(id) && hasBit(idxOfCard(view, id), FACT.HELI) && !hasBit(idxOfCard(view, id), FACT.NOATK));
      let best = null;
      for (const host of snap.hand) {
        const hidx = idxOfCard(view, host); if (!okOf(host) || !hasBit(hidx, FACT.EQUIP)) continue;
        const hs = staticOf(hidx), range = hasBit(hidx, FACT.LONG) ? 'Long' : hasBit(hidx, FACT.MEDIUM) ? 'Medium' : 'Short', hostHeli = hasBit(hidx, FACT.HELI);
        const plans = field.filter(x => hostHeli || stackHeli(view, x)).map(x => ({ cand: x.id, inHand: false, atk: n0(x.st.a), cost: 0, idx: x.idx }));
        for (const id of heliHandUnits) if (id !== host) plans.push({ cand: id, inHand: true, atk: staticOf(idxOfCard(view, id)).atk, cost: paidOf(id), idx: idxOfCard(view, id) });
        for (const p of plans) {
          if (paidOf(host) + p.cost > snap.dp) continue;
          const face = faceHit(snap, hs.atk + p.atk, range);
          const others = attackers(snap).filter(a => a.id !== p.cand).reduce((n, a) => n + a.face * a.left, 0);
          if (face + others >= snap.oppHp && (!best || face > best.face)) best = { host, cand: p.cand, candInHand: p.inHand, face };
        }
      }
      return best;
    }

    /* ---------------------------------------------------------------- Delphine: "Neutralise all active <faction> cards" */
    /* what a card counts for when it is swept away, from the point of view of whoever loses it */
    const worth = c => n0(c.st.a) + n0(c.st.d) + 2 + 2 * Math.min((c.stack || []).length - 1, 3);
    function sweepNet(snap, faction) {
      let enemy = 0, own = 0, nEnemy = 0, nOwn = 0;
      const counts = c => !!c && !c.asleep && (snap.riMe ? !!factionOfIdx[c.idx] : factionOfIdx[c.idx] === faction);   // the caster's Rhodes Island makes every card with a faction count, on both sides
      for (const c of snap.myFront.concat(snap.myBack)) if (counts(c)) { own += worth(c); nOwn++; }
      for (const c of snap.oppFront.concat(snap.oppBack)) if (counts(c)) { enemy += worth(c); nEnemy++; }
      return { enemy, own, nEnemy, nOwn, net: enemy - own };
    }

    /* ---------------------------------------------------------------- Masquerade */
    /* an offered Masquerade card: what it adds over simply attacking */
    function masqOption(snap, optionId, label) {
      const view = snap.view, idx = idxOfCard(view, optionId), s = staticOf(idx), cost = CardFacts.masqCostOf(label) >= 0 ? CardFacts.masqCostOf(label) : (facts && facts.masq[idx] >= 0 ? facts.masq[idx] : 0);
      const burn = hasBit(idx, FACT.RAID_BURN), range = hasBit(idx, FACT.LONG) ? 'Long' : hasBit(idx, FACT.MEDIUM) ? 'Medium' : 'Short';
      /* Raid moves the card opposite its target: a burn card (Bellone: 2 damage and an additional attack) is worth its hit twice over */
      const hits = 1 + (burn ? 1 : 0) + (hasBit(idx, FACT.XATK) ? 1 : 0);
      return { idx, cost, atk: s.atk, dfn: s.dfn, burn, raid: hasBit(idx, FACT.RAID), face: faceHit(snap, s.atk, range, 0) * hits + (burn ? 2 : 0), hits, left: snap.dp - cost };
    }

    /* ---------------------------------------------------------------- board-wide numbers */
    function globalFacts(snap) {
      const view = snap.view, out = new Float32Array(24), hand = snap.hand, costs = view.costs || {};
      const atkr = attackers(snap), now = atkr.reduce((n, a) => n + a.face * a.left, 0), heli = heliHand(snap), heliFace = bestHeliFace(snap, heli);
      const oppHp = Math.max(snap.oppHp, 1);
      let nEquip = 0, nMasq = 0, cheapestMasq = 99, nDonMe = 0, nDonOpp = 0, delphine = 0, xatk = 0, burnMasq = 0;
      for (const id of hand) { const idx = idxOfCard(view, id), b = bitsOf(idx), ok = costs[id] && costs[id].ok; if (b & (FACT.EQUIP | FACT.EQUIP_ALL)) nEquip++; if ((b & FACT.MASQ) && facts.masq[idx] >= 0) { nMasq++; cheapestMasq = Math.min(cheapestMasq, facts.masq[idx]); if ((b & FACT.RAID_BURN) && facts.masq[idx] <= snap.dp) burnMasq++; } if ((b & FACT.NEUT_FAC) && ok) delphine = 1; }
      for (const c of snap.myFront.concat(snap.myBack)) if (c) { const b = bitsOf(c.idx); if (b & FACT.DON) nDonMe++; if (b & FACT.XATK) xatk++; if ((b & FACT.EQUIP) && (view.acts && view.acts[c.id])) nEquip++; if ((b & FACT.NEUT_FAC) && view.acts && view.acts[c.id]) delphine = 1; }
      for (const c of snap.oppFront.concat(snap.oppBack)) if (c && (bitsOf(c.idx) & FACT.DON)) nDonOpp++;
      let sweep = null; const neutHandIdx = hand.map(id => idxOfCard(view, id)).find(i => hasBit(i, FACT.NEUT_FAC));
      if (neutHandIdx) sweep = sweepNet(snap, facts.neutFac[neutHandIdx]);
      const myBlockers = snap.myFront.filter(m => m && !m.asleep).length;
      let enemyThreat = 0; for (const c of snap.oppFront) if (c && !c.asleep && !hasBit(c.idx, FACT.NOATK)) enemyThreat += faceHit(snap, n0(c.st.a), rangeOf(c), myBlockers);
      let bestEq = 0; for (const c of snap.myFront.concat(snap.myBack)) if (c && (bitsOf(c.idx) & FACT.EQUIP) && view.acts && view.acts[c.id]) { const b = bestEquip(snap, c.id); if (b && (b.lethal || b.clears)) bestEq = 1; }
      let heliGrantNow = 0; if (view.acts) for (const id of Object.keys(view.acts)) for (const a of view.acts[id]) if (a.ok && CardFacts.abilityKind(a.label).heliGrant) heliGrantNow = 1;
      out[0] = snap.oppHp > 0 && now >= snap.oppHp ? 1 : 0;
      out[1] = clamp(now / oppHp, 0, 2) / 2;
      out[2] = clamp((now + heliFace) / oppHp, 0, 2) / 2;
      out[3] = snap.oppHp > 0 && now + heliFace >= snap.oppHp && now < snap.oppHp ? 1 : 0;
      out[4] = Math.min(heli.length, 3) / 3; out[5] = Math.min(nEquip, 3) / 3; out[6] = Math.min(nMasq, 3) / 3;
      out[7] = nMasq && cheapestMasq <= snap.dp && atkr.length ? 1 : 0;
      out[8] = Math.min(nDonMe, 3) / 3; out[9] = Math.min(nDonOpp, 3) / 3; out[10] = snap.riMe ? 1 : 0; out[11] = snap.riOpp ? 1 : 0;
      out[12] = delphine; out[13] = Math.min(snap.blockers, 4) / 4; out[14] = Math.min(atkr.length, 4) / 4;
      out[15] = sweep ? clamp(sweep.enemy / 40, 0, 1) : 0; out[16] = sweep ? clamp(sweep.own / 40, 0, 1) : 0;
      out[17] = Math.min(burnMasq, 2) / 2; out[18] = snap.hp > 0 && enemyThreat >= snap.hp ? 1 : 0; out[19] = clamp(enemyThreat / Math.max(snap.hp, 1), 0, 2) / 2;
      out[20] = bestEq; out[21] = heliGrantNow; out[22] = Math.min(xatk, 3) / 3; out[23] = sweep ? clamp(sweep.net / 40, -1, 1) : 0;
      return out;
    }

    /* the NTS state features: global numbers, then per board slot (mine front, mine back, enemy front, enemy back, as in features.js) */
    function stateFeatures(view) {
      const out = new Float32Array(NTS); if (!enabled) return out;
      const snap = snapshot(view); out.set(globalFacts(snap), 0);
      const put = (slotIndex, c, mine, slotRow) => {
        if (!c) return; const o = 24 + slotIndex * SLOT_D, f = c.fl || {}, b = bitsOf(c.idx);
        out[o] = stackHeli(view, c) ? 1 : 0;
        out[o + 1] = f.eqForeign === snap.turnN || f.eqPt === snap.turnN || f.pt === snap.turnN ? 1 : 0;   // came down or was built up this turn: attacks only with Helidrop
        if ((b & FACT.DON) && slotRow === 'front') { const g = donGain(mine ? snap.myFront : snap.oppFront, mine ? snap.riMe : snap.riOpp, c.slot); out[o + 2] = g.a / 10; out[o + 3] = g.d / 10; }
        out[o + 4] = Math.min(maxAttacks(snap, c) - 1, 3) / 3; out[o + 5] = (b & FACT.RAID) ? 1 : 0;
      };
      snap.myFront.forEach((c, i) => put(i, c, true, 'front')); snap.myBack.forEach((c, i) => put(FRONT + i, c, true, 'back'));
      snap.oppFront.forEach((c, i) => put(FRONT + BACK + i, c, false, 'front')); snap.oppBack.forEach((c, i) => put(2 * FRONT + BACK + i, c, false, 'back'));
      return out;
    }

    /* the NTA action features of one action, written into out[o ..]. `pick`: the id a prompt choice stands for. T is features.js's action type table. */
    function actionFeatures(view, a, T, out, o, p) {
      if (!enabled) return;
      const snap = snapshot(view);
      switch (a.type) {
        case T.PLAY: {
          const idx = idxOfCard(view, a.id), b = bitsOf(idx), s = staticOf(idx), heli = heliHand(snap).find(h => h.id === a.id), others = faceNow(snap);
          if (heli) { out[o + 2] = heli.grant ? 0.5 : 1; out[o + 3] = clamp(heli.face / 30, 0, 1); out[o + 4] = heli.face > 0 && heli.face + others >= snap.oppHp && snap.oppHp > 0 ? 1 : 0; }
          out[o + 1] = (b & FACT.HELI_GRANT) ? 1 : 0; out[o] = (b & (FACT.EQUIP | FACT.EQUIP_ALL)) ? 1 : 0;
          if (a.tile >= 0) { const g = (b & FACT.DON) ? donGainAt(snap, a.tile) : { a: 0, d: 0 }; out[o + 16] = g.a / 10; out[o + 17] = g.d / 10; out[o + 16] += donFeedAt(snap, idx, a.tile, s) / 20; }
          out[o + 19] = (b & (FACT.XATK | FACT.RAID_BURN)) ? 1 : 0;
          if (b & FACT.MASQ) { out[o + 12] = 0.1; out[o + 13] = Math.max(facts.masq[idx], 0) / 10; }
          const sw = (b & FACT.NEUT_FAC) ? sweepNet(snap, facts.neutFac[idx]) : null; if (sw) out[o + 18] = clamp(sw.net / 40, -1, 1);
          break;
        }
        case T.ATTACK: {
          const at = attackers(snap).find(x => x.id === a.id);
          if (at) {
            const target = a.target === 'P' ? at.face : 0, others = faceNow(snap, a.id);
            out[o + 3] = clamp(target / 30, 0, 1); out[o + 4] = a.target === 'P' && snap.oppHp > 0 && (target + others * 1 >= snap.oppHp) ? 1 : 0;
            out[o + 19] = at.left > 1 ? 1 : 0;
          }
          break;
        }
        case T.MANUAL: case T.ACTIVE: {
          const kind = CardFacts.abilityKind(a.ability.label), host = a.id;
          if (kind.equip) {
            out[o] = 1; const b = bestEquip(snap, host);
            if (b) { out[o + 5] = b.hostA / 10; out[o + 6] = b.hostBefore ? 1 : 0; out[o + 7] = b.locks ? 1 : 0; out[o + 8] = b.gainA / 10; out[o + 9] = b.gainD / 10; out[o + 10] = b.clears ? 1 : 0; out[o + 11] = b.lethal ? 1 : 0; }
          }
          if (kind.heliGrant) {
            out[o + 1] = 1; const c = snap.myFront.find(x => x && x.id === host);
            if (c) { const face = faceHit(snap, n0(c.st.a), rangeOf(c)); out[o + 3] = clamp(face / 30, 0, 1); out[o + 4] = face > 0 && face + faceNow(snap, host) >= snap.oppHp && snap.oppHp > 0 ? 1 : 0; }
          }
          if (kind.neutralise) { const sw = sweepNet(snap, kind.neutFaction); out[o + 18] = clamp(sw.net / 40, -1, 1); }
          break;
        }
        case T.PCARD: {
          const prompt = p || view.prompt, title = String((prompt && prompt.title) || ''), cand = a.pick, host = promptSrc(prompt);
          const c = snap.myFront.concat(snap.myBack, snap.oppFront, snap.oppBack).find(x => x && x.id === cand);
          if (c) { out[o + 20] = n0(c.st.a) / 10; out[o + 21] = n0(c.st.d) / 10; out[o + 22] = snap.myFront.includes(c) || snap.oppFront.includes(c) ? 1 : 0; }
          if (/\bequip\b/i.test(title) && host) {
            out[o] = 1; const e = equipOutcome(snap, host, cand);
            if (e) { out[o + 5] = e.hostA / 10; out[o + 6] = e.hostBefore ? 1 : 0; out[o + 7] = e.locks ? 1 : 0; out[o + 8] = e.gainA / 10; out[o + 9] = e.gainD / 10; out[o + 10] = e.clears ? 1 : 0; out[o + 11] = e.lethal ? 1 : 0; out[o + 3] = clamp(e.face / 30, 0, 1); out[o + 4] = e.lethal ? 1 : 0; }
          }
          break;
        }
        case T.PCHOICE: {
          const prompt = p || view.prompt, title = String((prompt && prompt.title) || '');
          if (/^Masquerade/i.test(title)) {
            const v = a.msg && a.msg.ans && a.msg.ans[0];
            if (typeof v === 'string' && view.cards && view.cards[v]) {
              const m = masqOption(snap, v, a.label);
              out[o + 12] = 1; out[o + 13] = m.cost / 10; out[o + 14] = m.burn ? 1 : m.raid ? 0.5 : 0; out[o + 15] = m.atk / 10; out[o + 3] = clamp(m.face / 30, 0, 1);
              out[o + 4] = snap.oppHp > 0 && m.face + faceNow(snap) >= snap.oppHp ? 1 : 0; out[o + 19] = m.hits > 1 ? 1 : 0; out[o + 20] = clamp(m.left / 10, -1, 1);
            } else out[o + 12] = v === 'cancel' ? 0.25 : 0.5;
          }
          break;
        }
        default: break;
      }
    }

    return { enabled, snapshot, attackers, faceNow, heliHand, bestHeliFace, equipOutcome, bestEquip, equipComboLethal, donGainAt, donFeedAt, sweepNet, masqOption, globalFacts, stateFeatures, actionFeatures, bitsOf, hasBit, idxOfCard, staticOf, factionOfIdx, stackHeli, qualifiesForDon, faceHit, NTS, NTA };
  }

  return { create, NTS, NTA, SLOT_D, FACT, promptSrc };
});
