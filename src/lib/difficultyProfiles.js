/**
 * The organiser's difficulty table (2026-12-10): one profile per column, the
 * column name IS the tag stored as a bank board's `difficulty`.
 *
 *                      easy   medium  hard   very_hard | medium  hard
 *                      (V1-V2 ..............)          | (V3 ..........)
 *   width x height     32     20      26     32        | 24      32
 *   days_per_game      6      7       8      10        | 7       8
 *   seconds_per_day    30     45      45     45        | 60      60
 *   spot_num           32     20      26     32        | 24      32
 *   brand_num          -      16      24     32        | 18      26
 *   spot_capacity      -      4       5      5         | 5       7
 *   agent_per_team     7      4       5      5         | 5       7
 *   agent_selection_s  30     45      45     45        | 90      120
 *
 * steps_per_day ([w+h, 4(w+h)]) and fuel ("recommended") are not used: every
 * column allows the same range.
 *
 * classifyBoard(board) -> the matching tag or null. A profile is a candidate
 * only when the board's width, height, day count and seconds per day all
 * match; among candidates the one with the most matching remaining features
 * wins (spots, brands, capacity, agents, selection), first in table order on a
 * tie. "-" in the table = not checked.
 */

const DIFFICULTY_PROFILES = [
  { tag: "easy (V1 - V2)", width: 32, height: 32, days: 6, seconds: 30, spots: 32, brands: null, capacity: null, agents: 7, selection: 30 },
  { tag: "medium (V1 - V2)", width: 20, height: 20, days: 7, seconds: 45, spots: 20, brands: 16, capacity: 4, agents: 4, selection: 45 },
  { tag: "hard (V1 - V2)", width: 26, height: 26, days: 8, seconds: 45, spots: 26, brands: 24, capacity: 5, agents: 5, selection: 45 },
  { tag: "very_hard (V1 - V2)", width: 32, height: 32, days: 10, seconds: 45, spots: 32, brands: 32, capacity: 5, agents: 5, selection: 45 },
  { tag: "medium (V3)", width: 24, height: 24, days: 7, seconds: 60, spots: 24, brands: 18, capacity: 5, agents: 5, selection: 90 },
  { tag: "hard (V3)", width: 32, height: 32, days: 8, seconds: 60, spots: 32, brands: 26, capacity: 7, agents: 7, selection: 120 },
];

const DIFFICULTY_TAGS = DIFFICULTY_PROFILES.map((p) => p.tag);
const CORE = ["width", "height", "days", "seconds"];
const EXTRA = ["spots", "brands", "capacity", "agents", "selection"];

/** The most frequent value of a list (first seen on a tie), or null. */
const mode = (values) => {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  let bestCount = 0;
  for (const [v, c] of counts) if (c > bestCount) [best, bestCount] = [v, c];
  return best;
};

/** The table's features of a /game/init board. Missing ones are null. */
const boardFeatures = (board) => {
  const spots = Array.isArray(board?.spots) ? board.spots : [];
  const daySeconds = Array.isArray(board?.daySeconds) ? board.daySeconds.map(Number) : [];
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    width: num(board?.map?.width),
    height: num(board?.map?.height),
    days: Array.isArray(board?.daySteps) ? board.daySteps.length : null,
    seconds: daySeconds.length ? mode(daySeconds) : null,
    spots: spots.length || null,
    brands: new Set(spots.map((s) => s?.brand)).size || null,
    capacity: spots.length ? mode(spots.map((s) => Number(s?.stocks))) : null,
    agents: board?.teams?.[0]?.agents?.length ?? null,
    selection: num(board?.agent_selection_time_limit),
  };
};

/** @returns {{tag, matched, checked} | null} */
const classifyBoard = (board) => {
  const f = boardFeatures(board);
  let best = null;
  for (const p of DIFFICULTY_PROFILES) {
    if (!CORE.every((k) => f[k] !== null && f[k] === p[k])) continue;
    const keys = EXTRA.filter((k) => p[k] !== null);
    const matched = keys.filter((k) => f[k] === p[k]).length;
    if (!best || matched > best.matched) best = { tag: p.tag, matched, checked: keys.length };
  }
  return best;
};

module.exports = { DIFFICULTY_PROFILES, DIFFICULTY_TAGS, boardFeatures, classifyBoard };
