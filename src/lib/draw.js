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
 *   3. With `spreadSchools`, teams of the same school (team.group_id) are kept
 *      apart as far as rule 1 allows. Teams with no school never clash.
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
 * @param {boolean}[input.spreadSchools=true]    keep same-school teams apart
 * @returns {{pools: Array<{pool, team_ids, seeded_ids}>, order: Array<{team_id, pool, seeded}>}}
 *   `order` is the placement order -- what a live reveal plays back.
 * @throws {Error} on an impossible input (the controller turns it into a 400)
 */
const drawPools = ({
  teams,
  poolCount,
  seed,
  seededIds = [],
  spreadSchools = true,
}) => {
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

  const order = [];
  const place = (team, seeded) => {
    const school = schoolOf(team);
    // Ties broken by a fresh random pool order on every pick.
    const candidates = shuffle(pools, rng).filter(canTake);
    const score = (p) => [
      seeded ? p.seeded_ids.length : 0,
      spreadSchools && school !== null ? p.schools.get(school) || 0 : 0,
      p.team_ids.length,
    ];
    let best = null;
    let bestScore = null;
    for (const p of candidates) {
      const s = score(p);
      if (
        best === null ||
        s[0] < bestScore[0] ||
        (s[0] === bestScore[0] &&
          (s[1] < bestScore[1] || (s[1] === bestScore[1] && s[2] < bestScore[2])))
      ) {
        best = p;
        bestScore = s;
      }
    }
    best.team_ids.push(team.id);
    if (seeded) best.seeded_ids.push(team.id);
    if (school !== null) best.schools.set(school, (best.schools.get(school) || 0) + 1);
    order.push({ team_id: team.id, pool: best.pool, seeded });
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
  if (spreadSchools) {
    // Biggest schools first: a school with as many teams as there are pools
    // can only be spread one per pool if it is placed before the pools fill.
    // The sort is stable, so the random order survives inside each school
    // and between schools of the same size.
    const sizeOf = new Map();
    for (const t of unique) {
      const s = schoolOf(t);
      if (s !== null) sizeOf.set(s, (sizeOf.get(s) || 0) + 1);
    }
    others = others
      .map((t, i) => ({ t, i, size: sizeOf.get(schoolOf(t)) || 0 }))
      .sort((a, b) => b.size - a.size || a.i - b.i)
      .map((x) => x.t);
  }

  for (const t of seededTeams) place(t, true);
  for (const t of others) place(t, false);

  return {
    pools: pools.map(({ pool, team_ids, seeded_ids }) => ({
      pool,
      team_ids,
      seeded_ids,
    })),
    order,
  };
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
  drawPools,
  mulberry32,
  poolLabel,
  randomSeed,
  validatePools,
};
