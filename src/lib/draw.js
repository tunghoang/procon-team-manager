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
 *   4. Everything else is random (the seed).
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
 * @param {boolean}[input.spreadSchools=true]    legacy: used when schoolRule is
 *                                               absent (false = "ignore")
 * @returns {{pools: Array<{pool, team_ids, seeded_ids}>, order: Array<{team_id, pool, seeded}>}}
 *   `order` is the placement order -- what a live reveal plays back.
 * @throws {Error} on an impossible input (the controller turns it into a 400).
 *   A school too big for "separate" throws with `code: "SCHOOL_TOO_BIG"` and
 *   `schools: [{school, name, count}]` (name = the teams' `school_name`).
 */
const drawPools = ({
  teams,
  poolCount,
  seed,
  seededIds = [],
  schoolRule,
  spreadSchools = true,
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

  const rng = mulberry32(Number(seed));
  const small = Math.floor(n / k);
  const bigCount = n % k; // how many pools end with small + 1

  const pools = Array.from({ length: k }, (_, i) => ({
    pool: poolLabel(i),
    team_ids: [],
    seeded_ids: [],
    schools: new Map(),
  }));

  const bigTaken = () => pools.filter((p) => p.team_ids.length > small).length;
  /** May this pool take one more team without breaking rule 1? */
  const canTake = (p) =>
    p.team_ids.length < small ||
    (p.team_ids.length === small && bigTaken() < bigCount);

  /**
   * The pools `team` may go to, best first: fewest seeds (for a seeded team),
   * fewest of its school (unless schools are ignored), fewest teams. Ties keep
   * a fresh random pool order drawn on every pick. Under "separate", a pool
   * that already holds its school is not a candidate at all.
   */
  const ranked = (team, seeded) => {
    const school = schoolOf(team);
    const key = (p) => [
      seeded ? p.seeded_ids.length : 0,
      spread && school !== null ? p.schools.get(school) || 0 : 0,
      p.team_ids.length,
    ];
    return shuffle(pools, rng)
      .filter(canTake)
      .filter((p) => !separate || school === null || !p.schools.get(school))
      .map((p) => ({ p, k: key(p) }))
      .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2])
      .map((x) => x.p);
  };

  const put = (p, team, seeded) => {
    const school = schoolOf(team);
    p.team_ids.push(team.id);
    if (seeded) p.seeded_ids.push(team.id);
    if (school !== null) p.schools.set(school, (p.schools.get(school) || 0) + 1);
  };
  const unput = (p, team, seeded) => {
    const school = schoolOf(team);
    p.team_ids.pop();
    if (seeded) p.seeded_ids.pop();
    if (school !== null) p.schools.set(school, p.schools.get(school) - 1);
  };

  /**
   * Place `queue` in order, each on its best pool. Without "separate" there is
   * always a candidate, so this never backtracks and is exactly the greedy
   * draw (same seed -> same pools as before the hard rule existed). Under
   * "separate" a dead end undoes the latest picks and tries the next pool;
   * the budget only guards against a pathological search.
   */
  const order = [];
  const placeAll = (queue) => {
    let budget = 200000;
    const go = (i) => {
      if (i === queue.length) return true;
      if (budget-- <= 0) return false;
      const { team, seeded } = queue[i];
      for (const p of ranked(team, seeded)) {
        put(p, team, seeded);
        order.push({ team_id: team.id, pool: p.pool, seeded });
        if (go(i + 1)) return true;
        order.pop();
        unput(p, team, seeded);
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

  const queue = [
    ...seededTeams.map((team) => ({ team, seeded: true })),
    ...others.map((team) => ({ team, seeded: false })),
  ];
  if (!placeAll(queue)) {
    throw new Error(
      "Could not find a draw that keeps every school in separate pools; " +
        "try another seed or more pools.",
    );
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
  SCHOOL_RULES,
  drawPools,
  mulberry32,
  poolLabel,
  randomSeed,
  schoolClashes,
  schoolRuleOf,
  validatePools,
};
