(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TACGCardFacts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* What a card's text means for tactics, as a bitmask plus two small side tables. The AI cannot read card text at play time (the browser ships only the card table), so this is
     computed once, when the table is built (meta.js: meta.facts), and read from there by features.js / tactics.js. The heuristic player reads the same facts straight from cards.json.

     HELI        passive Helidrop: the card can attack the turn it is played (an equipped card passes it on to its host)
     HELI_GRANT  a Manual / Active that gives Helidrop (Hadiya)
     HELI_COND   gains Helidrop when something happens (Meteor)
     EQUIP       a Manual / Active that equips an operator under the card (Bagpipe, Grani, Contrail ...)
     EQUIP_ALL   an Instant that equips several operators at once (Vina Victoria)
     MASQ        Masquerade: can take the place of an attacker from the hand (the cost is in masq[])
     DON         Don: adds the ATK and DEF of adjacent Siracusa cards (with Rhodes Island: of every adjacent card that has a faction)
     RAID        an attack ability that moves the card opposite its target
     RAID_BURN   Raid that also hurts the opponent and / or gives an additional attack (Bellone)
     XATK        can attack an additional time
     OVERWHELM, TAUNT, HOVER, NOATK, LONG/MEDIUM/SHORT range
     NEUT_FAC    Neutralise all active cards of a faction (neutFac[] names it: Delphine)
     SLEEPER     puts cards to sleep / silences, i.e. removes a blocker without destroying it */
  const FACT = {
    HELI: 1, HELI_GRANT: 2, HELI_COND: 4, EQUIP: 8, EQUIP_ALL: 16, MASQ: 32, DON: 64, RAID: 128, RAID_BURN: 256, XATK: 512, OVERWHELM: 1024, TAUNT: 2048, HOVER: 4096,
    NOATK: 8192, NEUT_FAC: 16384, SLEEPER: 32768, LONG: 65536, MEDIUM: 131072, SHORT: 262144,
  };
  const FACT_NAMES = Object.keys(FACT);

  const lines = text => String(text || '').split(/\n+/);
  const has = (re, text) => re.test(String(text || ''));

  /* the facts of one card entry of cards.json ({ text, range, type, ... }) -> { bits, masq, neutFac } */
  function factsOfCard(card) {
    const text = String((card && card.text) || ''), ls = lines(text);
    let bits = 0, masq = -1, neutFac = '';
    const passive = ls.filter(l => /^\s*Passive:/i.test(l)).join(' ');
    if (/\bHelidrop\b/i.test(passive)) bits |= FACT.HELI;
    if (ls.some(l => /^\s*(Manual|Active):/i.test(l) && /\b(gain|gives?)\b[^.]*Helidrop/i.test(l))) bits |= FACT.HELI_GRANT;
    if (ls.some(l => /^\s*Auto:/i.test(l) && /\bgain Helidrop/i.test(l))) bits |= FACT.HELI_COND;
    if (ls.some(l => /^\s*(Manual|Active):\s*(\d+\s*\w+:\s*)?Equip\b/i.test(l))) bits |= FACT.EQUIP;
    if (ls.some(l => /^\s*Instant:\s*Equip all\b/i.test(l))) bits |= FACT.EQUIP_ALL;
    const m = /Masquerade\s*\((\d+)\s*DP\)/i.exec(text);
    if (m) { bits |= FACT.MASQ; masq = +m[1]; }
    if (ls.some(l => /^\s*Passive:/i.test(l) && /(:|\.)\s*Don\.(\s|$)/.test(l))) bits |= FACT.DON;   // the keyword, not a card that merely mentions Don
    if (/\bRaid\b/i.test(text)) bits |= FACT.RAID;
    if (/\bRaid:[^\n]*(\bdamage\b|additional attack|additional time)/i.test(text)) bits |= FACT.RAID_BURN;
    if (/additional attack|attack an additional time|additional time each turn|can attack an additional/i.test(text)) bits |= FACT.XATK;
    if (/\bOverwhelm\b/.test(passive)) bits |= FACT.OVERWHELM;
    if (/\bTaunt\b/.test(passive) || /\bhas Taunt\b/i.test(text)) bits |= FACT.TAUNT;
    if (/\bHovering\b/.test(passive)) bits |= FACT.HOVER;
    if (/Cannot attack/i.test(text)) bits |= FACT.NOATK;
    const n = /Neutralise all active ([A-Za-z' ]+?) cards/i.exec(text);
    if (n) { bits |= FACT.NEUT_FAC; neutFac = n[1].trim(); }
    if (/\b(Silence|sleep|asleep)\b/i.test(text) && !has(/Silence it until the end of the current turn\. If the targeted card is friendly/i, text)) bits |= FACT.SLEEPER;
    if (card && card.range === 'Long') bits |= FACT.LONG; else if (card && card.range === 'Medium') bits |= FACT.MEDIUM; else if (card && card.range === 'Short') bits |= FACT.SHORT;
    return { bits, masq, neutFac };
  }

  /* the table meta.js stores: row 0 is the "no card" row, then one row per card key in meta.keys order */
  function buildFacts(cardsInKeyOrder) {
    const bits = [0], masq = [-1], neutFac = [''];
    for (const c of cardsInKeyOrder) { const f = factsOfCard(c); bits.push(f.bits); masq.push(f.masq); neutFac.push(f.neutFac); }
    return { bits, masq, neutFac, names: FACT_NAMES };
  }

  /* an ability label ("Equip", "2 DP: Gain Helidrop for this turn", "Neutralise all active Kazdel cards") -> what it is for. Labels are the one place the view shows ability text. */
  function abilityKind(label) {
    const l = String(label || '');
    return {
      equip: /\bequip\b/i.test(l) && !/unequip/i.test(l),
      heliGrant: /\bhelidrop\b/i.test(l),
      neutralise: /neutrali[sz]e all active/i.test(l),
      neutFaction: ((/neutrali[sz]e all active ([A-Za-z' ]+?) cards/i.exec(l)) || [])[1] || '',
      damage: /\bdeal\b[^.]*\bdamage\b/i.test(l),
      atkBuff: /\+\d+\s*ATK/i.test(l),
    };
  }

  /* the DP a Masquerade choice costs, from its label ("Bellone (4 DP)") */
  const masqCostOf = label => { const m = /\((\d+)\s*DP\)\s*$/.exec(String(label || '')); return m ? +m[1] : -1; };

  return { FACT, FACT_NAMES, factsOfCard, buildFacts, abilityKind, masqCostOf };
});
