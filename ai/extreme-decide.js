(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TACGDecide = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  /* The decision rule of the Extreme search, on its own, so that everything that searches uses the same one: the server's search thread, the browser's search threads (Boost) and the bot that merges their answers.
     Pure: numbers in, a choice out. It is a UMD file because the browser loads it too (web-dist/extreme-decide.js, copied by ai/tools/build_web.js).

     What a search learns is, for each move it tried, the list of differences between that move's value and the network's own choice (`base`), one number per world. Searches over different worlds
     add their lists together, so many threads decide exactly as one search over all of their worlds would. */
  const RULE = Object.freeze({
    margin: 0.12,   // (the value the arena measured, see tools/extreme_arena.js) how much better than the network's own choice a move must be, counting the doubt: the average gain over the worlds minus `doubt` standard errors
    doubt: 1,
    minWorlds: 3,   // fewer completed worlds than this, in all searches together, and nothing is suggested
  });

  /* parts: [{ base, picked: [move numbers], diffs: { [move number]: [number, ...] } }, ...] (the evidence of each search, see search.js)
     Returns { chosen, deviated, gain, sure } or null when the searches together have too little evidence. The moves are looked at in the order of `picked` (the first part's), so ties go the same way every time. */
  function choose(parts, rule = RULE) {
    const o = Object.assign({}, RULE, rule), usable = (parts || []).filter(p => p && Number.isInteger(p.base) && Array.isArray(p.picked) && p.diffs && typeof p.diffs === 'object');
    if (!usable.length || usable.some(p => p.base !== usable[0].base)) return null;   // searches of different positions must not be mixed
    const base = usable[0].base, pool = new Map();
    for (const p of usable) for (const k of Object.keys(p.diffs)) if (Array.isArray(p.diffs[k])) pool.set(Number(k), (pool.get(Number(k)) || []).concat(p.diffs[k].filter(Number.isFinite)));
    const worlds = pool.has(base) ? pool.get(base).length : Math.max(0, ...[...pool.values()].map(d => d.length));
    let best = base, bestSure = -Infinity, bestGain = 0;
    for (const i of usable[0].picked) {
      const d = pool.get(i); if (i === base || !d || d.length < o.minWorlds) continue;
      const n = d.length, gain = d.reduce((a, b) => a + b, 0) / n, sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - gain) ** 2, 0) / (n - 1)) : 0;   // one world has no spread (n - 1 would be 0 and sd NaN: such a move could never be chosen, whatever its gain)
      const sure = gain - o.doubt * sd / Math.sqrt(n);
      if (sure > bestSure) { best = i; bestSure = sure; bestGain = gain; }
    }
    if (bestSure === -Infinity && !usable.some(p => (p.worlds || 0) >= 1)) return null;
    const chosen = bestSure >= o.margin ? best : base;
    return { chosen, deviated: chosen !== base, gain: chosen === base ? 0 : bestGain, sure: bestSure === -Infinity ? 0 : bestSure };
  }

  /* the number of worlds all the searches completed together */
  const totalWorlds = parts => (parts || []).reduce((a, p) => a + ((p && p.worlds) || 0), 0);

  return { RULE, choose, totalWorlds };
});
