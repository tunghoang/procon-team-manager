/**
 * The draw ("bốc thăm chia bảng"): split a round's teams into pools A, B, C...
 *
 * Pure (no DB, no Express) so the rules can be tested directly -- see
 * draw.test.js. Deterministic given its seed: the server picks the seed, keeps
 * it in `round.draw_meta`, and the same seed + the same inputs always give the
 * same pools, so a draw can be shown to be what it claims to be.
 *
 * The rules, in priority order:
 *   1. Pool sizes differ by at most one (n teams into k pools: n % k pools of
 *      ceil(n/k), the rest floor(n/k)).
 *   2. Seeded teams ("hạt giống") are spread first, one per pool before any
 *      pool gets a second one.
 *   3. Schools (team.group_id; a team with no school never clashes), by
 *      `schoolRule`:
 *        "ignore"   -- schools play no part;
 *        "spread"   -- same-school teams are kept apart as far as rule 1
 *                      allows (best effort: a school with more teams than
 *                      there are pools still has to double up somewhere);
 *        "separate" -- HARD: no pool ever holds two teams of one school. Needs
 *                      every school to have at most `poolCount` teams, which
 *                      is also enough (deal the teams school by school round
 *                      the pools), so anything else is refused up front. The
 *                      placement backtracks if a greedy pick paints itself
 *                      into a corner, so a feasible draw is always found.
 *   4. School pairs (`schoolPairs`, optional, HARD). The organiser's pairs are
 *      fixed here in FIXED_SCHOOL_PAIRS (by school name) and resolved against
 *      the teams of each draw by `resolvePairs`:
 *        "together" A~B -- every pool holding a team of A also holds a team of
 *                      B and vice versa. The two schools' teams are paired up
 *                      at random into blocks that always share a pool (so
 *                      both must draw the same number of teams). Pairs chain:
 *                      A~B and B~C make blocks of three.
 *        "apart"    A|B -- no pool holds a team of A and a team of B.
 *      Contradictions (A~B and A|B, directly or through a chain) are refused.
 *   5. Everything else is random (the seed). Without school pairs the draw is
 *      exactly the one before pairs existed (same seed -> same pools).
 *
 * "Pool" in code because "group" already means a school here (models/group.js).
 */

/** mulberry32: a small, well-mixed 32-bit PRNG. Returns floats in [0, 1). */
const mulberry32 = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** A fresh random seed, a positive 31-bit integer (fits any INT column). */
const randomSeed = () => 1 + Math.floor(Math.random() * 0x7ffffffe);

/** 0 -> "A", 25 -> "Z", 26 -> "AA", 27 -> "AB" ... */
const poolLabel = (index) => {
  let n = index;
  let label = "";
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
};

const shuffle = (items, rng) => {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

const SCHOOL_RULES = ["ignore", "spread", "separate"];
const PAIR_RULES = ["together", "apart"];

/**
 * The organiser's school pairs, applied to EVERY draw (national round 2026):
 * IUH always meets PTIT; UET (the host) never meets IUH, PTIT, HaUI, HCMUE,
 * FPTU CT or HUIT (UET_APART_FROM). By school
 * (group) name, case-insensitive; a pair whose two schools are not both in a
 * draw is skipped. Change it here -- there is no UI for it on purpose.
 */
const UET_APART_FROM = ["IUH", "PTIT", "HaUI", "HCMUE", "FPTU CT", "HUIT"];
const FIXED_SCHOOL_PAIRS = [
  { a: "IUH", b: "PTIT", rule: "together" },
  ...UET_APART_FROM.map((b) => ({ a: "UET", b, rule: "apart" })),
];

const nameKey = (name) => String(name ?? "").trim().toUpperCase();

/**
 * Named pairs -> pairs of school ids, for the schools present in `teams`.
 *
 * @param {Array<{a, b, rule}>} namedPairs  a, b = school names
 * @param {Array<{group_id, school_name}>} teams  the teams of a draw / layout
 * @returns {Array<{a: string, b: string, rule}>}  only pairs with both schools present
 */
const resolvePairs = (namedPairs, teams) => {
  const idByName = new Map();
  for (const t of teams || []) {
    const school = schoolOf(t);
    if (school !== null && t.school_name) idByName.set(nameKey(t.school_name), school);
  }
  const out = [];
  for (const { a, b, rule } of namedPairs || []) {
    const ia = idByName.get(nameKey(a));
    const ib = idByName.get(nameKey(b));
    if (ia !== undefined && ib !== undefined && ia !== ib) out.push({ a: ia, b: ib, rule });
  }
  return out;
};

/** A school key as stored in a pair: a trimmed string, or null when empty. */
const pairKey = (value) => {
  if (value === null || value === undefined) return null;
  const key = String(value).trim();
  return key === "" ? null : key;
};

/**
 * Check and tidy the organiser's school pairs.
 *
 * @param {Array<{a, b, rule}>} [pairs]  a, b = school (group) ids;
 *                                       rule = "together" | "apart"
 * @returns {{pairs?: Array<{a: string, b: string, rule: string}>, error?: string}}
 *   duplicates (either order) are dropped
 */
const normalizePairs = (pairs) => {
  if (pairs === undefined || pairs === null) return { pairs: [] };
  if (!Array.isArray(pairs)) return { error: "school_pairs must be an array" };
  const out = [];
  const seen = new Set();
  for (const [i, pair] of pairs.entries()) {
    const a = pairKey(pair?.a);
    const b = pairKey(pair?.b);
    const rule = pair?.rule;
    if (a === null || b === null) return { error: `school_pairs[${i}]: a and b are required` };
    if (a === b) return { error: `school_pairs[${i}]: a school cannot be paired with itself` };
    if (!PAIR_RULES.includes(rule)) {
      return { error: `school_pairs[${i}]: rule must be one of ${PAIR_RULES.join(", ")}` };
    }
    const key = `${rule}:${[a, b].sort().join("|")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ a, b, rule });
  }
  return { pairs: out };
};

/** Pairs as the API returns them: numeric school ids as numbers. */
const pairsForJson = (pairs) =>
  (pairs || []).map(({ a, b, rule }) => ({
    a: /^\d+$/.test(a) ? Number(a) : a,
    b: /^\d+$/.test(b) ? Number(b) : b,
    rule,
  }));

/**
 * The "together" pairs merged into groups of schools (A~B, B~C -> {A, B, C}),
 * in the order their first school appears in `pairs`.
 */
const togetherGroups = (pairs) => {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) x = parent.get(x);
    return x;
  };
  const order = [];
  const add = (x) => {
    if (!parent.has(x)) {
      parent.set(x, x);
      order.push(x);
    }
  };
  for (const { a, b, rule } of pairs) {
    if (rule !== "together") continue;
    add(a);
    add(b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  }
  const groups = new Map();
  for (const x of order) {
    const root = find(x);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(x);
  }
  return { groups: [...groups.values()], groupOf: (x) => (parent.has(x) ? find(x) : null) };
};

/**
 * The school rule a request asks for. `school_rule` wins; without it the older
 * boolean `spread_schools` (false -> "ignore", anything else -> "spread")
 * decides, so saved draws and old clients keep their meaning.
 *
 * @returns {string|null} null when `school_rule` is given but unknown
 */
const schoolRuleOf = ({ school_rule: rule, spread_schools: spread } = {}) => {
  if (rule !== undefined && rule !== null && rule !== "") {
    return SCHOOL_RULES.includes(rule) ? rule : null;
  }
  return spread === false ? "ignore" : "spread";
};

/** The school key of a team, or null when it has none (never clashes). */
const schoolOf = (team) =>
  team.group_id === null || team.group_id === undefined || team.group_id === ""
    ? null
    : String(team.group_id);

/**
 * @param {object} input
 * @param {Array<{id, group_id?}>} input.teams   the teams to draw (deduplicated by id)
 * @param {number} input.poolCount               k, 1 <= k <= teams.length
 * @param {number} input.seed                    any integer
 * @param {Array}  [input.seededIds]             teams spread first, one per pool
 * @param {string} [input.schoolRule]            "ignore" | "spread" | "separate"
 * @param {Array}  [input.schoolPairs]           [{a, b, rule: "together" | "apart"}]
 * @param {boolean}[input.spreadSchools=true]    legacy: used when schoolRule is
 *                                               absent (false = "ignore")
 * @returns {{pools: Array<{pool, team_ids, seeded_ids}>, order: Array<{team_id, pool, seeded}>}}
 *   `order` is the placement order -- what a live reveal plays back.
 * @throws {Error} on an impossible input (the controller turns it into a 400).
 *   A school too big for "separate" throws with `code: "SCHOOL_TOO_BIG"` and
 *   `schools: [{school, name, count}]` (name = the teams' `school_name`).
 *   Bad school pairs throw with `code: "SCHOOL_PAIRS"`.
 */
const drawPools = ({
  teams,
  poolCount,
  seed,
  seededIds = [],
  schoolRule,
  spreadSchools = true,
  schoolPairs = [],
}) => {
  const rule = schoolRule ?? (spreadSchools === false ? "ignore" : "spread");
  if (!SCHOOL_RULES.includes(rule)) {
    throw new Error(`school rule must be one of ${SCHOOL_RULES.join(", ")}`);
  }
  const spread = rule !== "ignore";
  const separate = rule === "separate";
  const unique = [];
  const seen = new Set();
  for (const team of teams || []) {
    const id = String(team.id);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push({ ...team, id });
  }
  const n = unique.length;
  const k = Number(poolCount);
  if (!n) throw new Error("no teams to draw");
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("pool_count must be a positive integer");
  }
  if (k > n) {
    throw new Error(`pool_count (${k}) is larger than the number of teams (${n})`);
  }
  if (!Number.isFinite(Number(seed))) throw new Error("seed must be a number");

  // School sizes (also the "biggest schools first" order below).
  const sizeOf = new Map();
  const nameOf = new Map();
  for (const t of unique) {
    const s = schoolOf(t);
    if (s === null) continue;
    sizeOf.set(s, (sizeOf.get(s) || 0) + 1);
    if (t.school_name && !nameOf.has(s)) nameOf.set(s, String(t.school_name));
  }
  if (separate) {
    const tooBig = [...sizeOf.entries()]
      .filter(([, count]) => count > k)
      .map(([school, count]) => ({ school, name: nameOf.get(school) || null, count }))
      .sort((a, b) => b.count - a.count);
    if (tooBig.length) {
      const list = tooBig
        .map((x) => `${x.name || `school #${x.school}`} (${x.count} teams)`)
        .join(", ");
      const error = new Error(
        `Cannot keep every school in separate pools with ${k} pool(s): ${list}. ` +
          `Use at least ${tooBig[0].count} pools, draw fewer teams of that school, ` +
          `or relax the school rule.`,
      );
      error.code = "SCHOOL_TOO_BIG";
      error.schools = tooBig;
      throw error;
    }
  }

  const pairError = (message) => {
    const error = new Error(message);
    error.code = "SCHOOL_PAIRS";
    return error;
  };
  const normalized = normalizePairs(schoolPairs);
  if (normalized.error) throw pairError(normalized.error);
  const pairs = normalized.pairs;
  const label = (school) => nameOf.get(school) || `school #${school}`;
  const { groups: together, groupOf } = togetherGroups(pairs);
  const apartOf = new Map();
  for (const { a, b, rule } of pairs) {
    if (rule !== "apart") continue;
    const ga = groupOf(a);
    if (ga !== null && ga === groupOf(b)) {
      throw pairError(
        `${label(a)} and ${label(b)} are asked to be both together and apart in the pools.`,
      );
    }
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!apartOf.has(x)) apartOf.set(x, new Set());
      apartOf.get(x).add(y);
    }
  }

  const rng = mulberry32(Number(seed));
  const small = Math.floor(n / k);
  const bigCount = n % k; // how many pools end with small + 1
  const maxSize = bigCount ? small + 1 : small;

  // "together" groups must draw the same number of teams per school (each
  // block takes one of each), and a block must fit in a pool.
  for (const group of together) {
    const counts = group.map((school) => sizeOf.get(school) || 0);
    if (counts.every((c) => c === 0)) continue;
    if (counts.some((c) => c !== counts[0])) {
      const list = group.map((school, i) => `${label(school)} (${counts[i]})`).join(", ");
      throw pairError(
        `Schools drawn together need the same number of teams in the draw: ${list}.`,
      );
    }
    if (group.length > maxSize) {
      throw pairError(
        `${group.map(label).join(", ")} must share pools, but a pool holds at most ` +
          `${maxSize} team(s) here. Use fewer pools or fewer linked schools.`,
      );
    }
  }

  const pools = Array.from({ length: k }, (_, i) => ({
    pool: poolLabel(i),
    team_ids: [],
    seeded_ids: [],
    schools: new Map(),
  }));

  const bigTaken = () => pools.filter((p) => p.team_ids.length > small).length;
  /** May this pool take `size` more teams (one item) without breaking rule 1? */
  const canTake = (p, size = 1) => {
    const after = p.team_ids.length + size;
    if (after <= small) return true;
    return after === small + 1 && bigTaken() < bigCount;
  };

  /**
   * The pools an item (one team, or a "together" block of teams that must
   * share a pool) may go to, best first: fewest seeds (for an item holding a
   * seeded team), fewest of its schools (unless schools are ignored), fewest
   * teams. Ties keep a fresh random pool order drawn on every pick. Not a
   * candidate at all: a pool without room for the whole item, a pool that
   * already holds one of its schools under "separate", and a pool holding a
   * school that one of its schools must stay apart from.
   */
  const ranked = (item) => {
    const schools = item.teams.map(schoolOf).filter((s) => s !== null);
    const seeded = item.teams.some((t) => item.seeded.has(t.id));
    const key = (p) => [
      seeded ? p.seeded_ids.length : 0,
      spread ? schools.reduce((sum, s) => sum + (p.schools.get(s) || 0), 0) : 0,
      p.team_ids.length,
    ];
    const clear = (p) =>
      schools.every((s) => {
        const others = apartOf.get(s);
        return !others || [...others].every((o) => !p.schools.get(o));
      });
    return shuffle(pools, rng)
      .filter((p) => canTake(p, item.teams.length))
      .filter((p) => !separate || schools.every((s) => !p.schools.get(s)))
      .filter(clear)
      .map((p) => ({ p, k: key(p) }))
      .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2])
      .map((x) => x.p);
  };

  const put = (p, item) => {
    for (const team of item.teams) {
      const school = schoolOf(team);
      const seeded = item.seeded.has(team.id);
      p.team_ids.push(team.id);
      if (seeded) p.seeded_ids.push(team.id);
      if (school !== null) p.schools.set(school, (p.schools.get(school) || 0) + 1);
      order.push({ team_id: team.id, pool: p.pool, seeded });
    }
  };
  const unput = (p, item) => {
    for (const team of [...item.teams].reverse()) {
      const school = schoolOf(team);
      p.team_ids.pop();
      if (item.seeded.has(team.id)) p.seeded_ids.pop();
      if (school !== null) p.schools.set(school, p.schools.get(school) - 1);
      order.pop();
    }
  };

  /**
   * Place `queue` in order, each item on its best pool. Without "separate"
   * and without school pairs there is always a candidate, so this never
   * backtracks and is exactly the greedy draw (same seed -> same pools as
   * before the hard rules existed). Otherwise a dead end undoes the latest
   * picks and tries the next pool; the budget only guards against a
   * pathological search.
   */
  const order = [];
  const placeAll = (queue) => {
    let budget = 200000;
    const go = (i) => {
      if (i === queue.length) return true;
      if (budget-- <= 0) return false;
      const item = queue[i];
      for (const p of ranked(item)) {
        put(p, item);
        if (go(i + 1)) return true;
        unput(p, item);
      }
      return false;
    };
    return go(0);
  };

  const seededSet = new Set((seededIds || []).map(String));
  const seededTeams = shuffle(
    unique.filter((t) => seededSet.has(t.id)),
    rng,
  );
  let others = shuffle(
    unique.filter((t) => !seededSet.has(t.id)),
    rng,
  );
  if (spread) {
    // Biggest schools first: a school with as many teams as there are pools
    // can only be spread one per pool if it is placed before the pools fill.
    // The sort is stable, so the random order survives inside each school
    // and between schools of the same size.
    others = others
      .map((t, i) => ({ t, i, size: sizeOf.get(schoolOf(t)) || 0 }))
      .sort((a, b) => b.size - a.size || a.i - b.i)
      .map((x) => x.t);
  }

  const single = (team, seeded) => ({
    teams: [team],
    seeded: new Set(seeded ? [team.id] : []),
  });
  let queue = [
    ...seededTeams.map((team) => single(team, true)),
    ...others.map((team) => single(team, false)),
  ];
  if (pairs.length) {
    // Blocks: each "together" group's teams, one of each school per block,
    // paired at random. Blocks go first (they need the most room), then the
    // teams of "apart" schools, then the rest -- seeded before unseeded
    // within each, otherwise the order above is kept.
    const blocks = [];
    const inBlock = new Set();
    for (const group of together) {
      const bySchool = group.map((school) =>
        shuffle(
          unique.filter((t) => schoolOf(t) === school),
          rng,
        ),
      );
      const count = bySchool[0].length;
      for (let j = 0; j < count; j++) {
        const teamsOfBlock = bySchool.map((list) => list[j]);
        teamsOfBlock.forEach((t) => inBlock.add(t.id));
        blocks.push({
          teams: teamsOfBlock,
          seeded: new Set(teamsOfBlock.filter((t) => seededSet.has(t.id)).map((t) => t.id)),
        });
      }
    }
    const rest = queue.filter((item) => !inBlock.has(item.teams[0].id));
    const rank = (item) => {
      const isBlock = item.teams.length > 1 || inBlock.has(item.teams[0].id);
      const isApart = item.teams.some((t) => apartOf.has(schoolOf(t)));
      const isSeeded = item.seeded.size > 0;
      return (isBlock ? 0 : isApart ? 2 : 4) + (isSeeded ? 0 : 1);
    };
    queue = [...shuffle(blocks, rng), ...rest]
      .map((item, i) => ({ item, i, r: rank(item) }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .map((x) => x.item);
  }
  if (!placeAll(queue)) {
    throw new Error(
      pairs.length
        ? "Could not find a draw that keeps the school rule and the school pairs; " +
            "try another seed, more pools, or fewer pairs."
        : "Could not find a draw that keeps every school in separate pools; " +
            "try another seed or more pools.",
    );
  }
  if (pairs.length) {
    // The placement order put the paired blocks first, which a live reveal
    // (and the pool lists) would give away. Present the result like a plain
    // draw instead: each pool's teams in random order (seeded ones first),
    // revealed round by round -- slot 1 of pools A, B, C..., then slot 2...
    order.length = 0;
    for (const p of pools) {
      const seededInPool = new Set(p.seeded_ids);
      p.team_ids = [
        ...shuffle(p.team_ids.filter((id) => seededInPool.has(id)), rng),
        ...shuffle(p.team_ids.filter((id) => !seededInPool.has(id)), rng),
      ];
    }
    const longest = Math.max(...pools.map((p) => p.team_ids.length));
    for (let slot = 0; slot < longest; slot++) {
      for (const p of pools) {
        const id = p.team_ids[slot];
        if (id !== undefined) order.push({ team_id: id, pool: p.pool, seeded: p.seeded_ids.includes(id) });
      }
    }
  }

  return {
    pools: pools.map(({ pool, team_ids, seeded_ids }) => ({
      pool,
      team_ids,
      seeded_ids,
    })),
    order,
  };
};

/**
 * Same-school teams sharing a pool -- what "separate" forbids. Used to refuse
 * saving a hand-edited layout that breaks the rule it was drawn under.
 *
 * @param {Array<{pool, team_ids}>} pools
 * @param {Map<string, string|number|null>} schoolByTeam  team id -> group_id
 * @returns {Array<{pool, school, team_ids}>}
 */
const schoolClashes = (pools, schoolByTeam) => {
  const out = [];
  for (const p of pools || []) {
    const bySchool = new Map();
    for (const id of p.team_ids || []) {
      const school = schoolOf({ group_id: schoolByTeam.get(String(id)) });
      if (school === null) continue;
      if (!bySchool.has(school)) bySchool.set(school, []);
      bySchool.get(school).push(id);
    }
    for (const [school, ids] of bySchool) {
      if (ids.length > 1) out.push({ pool: p.pool, school, team_ids: ids });
    }
  }
  return out;
};

/**
 * Broken school pairs in a layout -- what a draw with pairs forbids. Used to
 * refuse saving a hand-edited layout that breaks them.
 *
 * @param {Array<{pool, team_ids}>} pools
 * @param {Map<string, string|number|null>} schoolByTeam  team id -> group_id
 * @param {Array<{a, b, rule}>} pairs  normalized (normalizePairs)
 * @returns {Array<{pool, rule, a, b, missing?}>}
 *   "apart": the pool holds both; "together": the pool holds one, not `missing`
 */
const pairViolations = (pools, schoolByTeam, pairs) => {
  const out = [];
  for (const p of pools || []) {
    const has = new Set();
    for (const id of p.team_ids || []) {
      const school = schoolOf({ group_id: schoolByTeam.get(String(id)) });
      if (school !== null) has.add(school);
    }
    for (const { a, b, rule } of pairs || []) {
      if (rule === "apart" && has.has(a) && has.has(b)) {
        out.push({ pool: p.pool, rule, a, b });
      } else if (rule === "together" && has.has(a) !== has.has(b)) {
        out.push({ pool: p.pool, rule, a, b, missing: has.has(a) ? b : a });
      }
    }
  }
  return out;
};

const LABEL_RE = /^[A-Za-z0-9]{1,16}$/;

/**
 * Check a pool layout an admin is about to SAVE (it may have been edited by
 * hand after the draw, so nothing about it can be assumed).
 *
 * @param {Array<{pool, team_ids}>} pools
 * @returns {string|null} the first problem, or null when it is fine
 */
const validatePools = (pools) => {
  if (!Array.isArray(pools) || !pools.length) {
    return "pools must be a non-empty array";
  }
  const labels = new Set();
  const teams = new Set();
  for (const [i, p] of pools.entries()) {
    const label = String(p?.pool ?? "").trim();
    if (!LABEL_RE.test(label)) {
      return `pools[${i}]: pool label must be 1-16 letters/digits`;
    }
    const key = label.toUpperCase();
    if (labels.has(key)) return `pool "${label}" appears twice`;
    labels.add(key);
    if (!Array.isArray(p.team_ids)) {
      return `pools[${i}]: team_ids must be an array`;
    }
    for (const id of p.team_ids) {
      const teamKey = String(id);
      if (!/^\d+$/.test(teamKey)) return `pools[${i}]: bad team id ${id}`;
      if (teams.has(teamKey)) return `team ${teamKey} is in more than one pool`;
      teams.add(teamKey);
    }
  }
  if (!teams.size) return "the pools hold no team";
  return null;
};

module.exports = {
  FIXED_SCHOOL_PAIRS,
  PAIR_RULES,
  SCHOOL_RULES,
  drawPools,
  mulberry32,
  normalizePairs,
  pairViolations,
  pairsForJson,
  poolLabel,
  randomSeed,
  resolvePairs,
  schoolClashes,
  schoolRuleOf,
  validatePools,
};
