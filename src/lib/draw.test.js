/**
 * Tests for the draw ("bốc thăm chia bảng"), lib/draw.js.
 *
 * Run with:  node src/lib/draw.test.js
 */

const assert = require("assert");
const {
  drawPools,
  mulberry32,
  FIXED_SCHOOL_PAIRS,
  normalizePairs,
  pairViolations,
  resolvePairs,
  pairsForJson,
  poolLabel,
  schoolClashes,
  schoolRuleOf,
  validatePools,
} = require("./draw");

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
};

const teamsOf = (n, schoolOf = () => null) =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, group_id: schoolOf(i + 1) }));

const sizes = (result) => result.pools.map((p) => p.team_ids.length);
const allIds = (result) => result.pools.flatMap((p) => p.team_ids).sort((a, b) => a - b);

test("labels: A..Z then AA, AB", () => {
  assert.deepStrictEqual([0, 1, 25, 26, 27, 51, 52].map(poolLabel), [
    "A", "B", "Z", "AA", "AB", "AZ", "BA",
  ]);
});

test("prng is deterministic and in [0, 1)", () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  for (let i = 0; i < 100; i++) {
    const x = a();
    assert.strictEqual(x, b());
    assert.ok(x >= 0 && x < 1);
  }
});

test("every team lands in exactly one pool; sizes differ by at most one", () => {
  for (const [n, k] of [[18, 5], [16, 4], [7, 3], [5, 5], [9, 1], [23, 6]]) {
    for (let seed = 1; seed <= 25; seed++) {
      const result = drawPools({ teams: teamsOf(n), poolCount: k, seed });
      assert.deepStrictEqual(allIds(result), teamsOf(n).map((t) => String(t.id)).sort((a, b) => a - b));
      const s = sizes(result);
      assert.ok(Math.max(...s) - Math.min(...s) <= 1, `n=${n} k=${k} seed=${seed}: ${s}`);
      assert.strictEqual(result.pools.length, k);
      assert.strictEqual(result.order.length, n);
    }
  }
});

test("same seed, same draw; another seed, another draw", () => {
  const input = { teams: teamsOf(20), poolCount: 5 };
  const a = drawPools({ ...input, seed: 7 });
  const b = drawPools({ ...input, seed: 7 });
  assert.deepStrictEqual(a, b);
  const differs = [8, 9, 10, 11].some(
    (seed) => JSON.stringify(drawPools({ ...input, seed }).pools) !== JSON.stringify(a.pools),
  );
  assert.ok(differs, "four other seeds all gave the identical draw");
});

test("seeded teams are spread one per pool first", () => {
  for (let seed = 1; seed <= 30; seed++) {
    const result = drawPools({
      teams: teamsOf(16),
      poolCount: 4,
      seed,
      seededIds: [3, 7, 11, 15],
    });
    for (const p of result.pools) {
      assert.strictEqual(p.seeded_ids.length, 1, `seed ${seed}: ${JSON.stringify(result.pools)}`);
    }
    // The seeds are placed first, so a live reveal shows them first.
    assert.deepStrictEqual(
      result.order.slice(0, 4).map((o) => o.seeded),
      [true, true, true, true],
    );
  }
});

test("more seeds than pools wrap around evenly", () => {
  const result = drawPools({
    teams: teamsOf(12),
    poolCount: 3,
    seed: 5,
    seededIds: [1, 2, 3, 4, 5, 6],
  });
  assert.deepStrictEqual(result.pools.map((p) => p.seeded_ids.length), [2, 2, 2]);
});

test("same-school teams are kept apart when the pools allow it", () => {
  // 4 schools x 4 teams into 4 pools: every pool can take one of each.
  const school = (id) => Math.ceil(id / 4);
  for (let seed = 1; seed <= 30; seed++) {
    const result = drawPools({ teams: teamsOf(16, school), poolCount: 4, seed });
    for (const p of result.pools) {
      const schools = p.team_ids.map((id) => school(Number(id)));
      assert.strictEqual(new Set(schools).size, schools.length, `seed ${seed}: ${schools}`);
    }
  }
});

test("a school bigger than the pool count is spread as evenly as possible", () => {
  // School 1 has 6 teams, 3 pools -> exactly 2 per pool.
  const school = (id) => (id <= 6 ? 1 : null);
  for (let seed = 1; seed <= 20; seed++) {
    const result = drawPools({ teams: teamsOf(12, school), poolCount: 3, seed });
    for (const p of result.pools) {
      const fromSchool = p.team_ids.filter((id) => Number(id) <= 6).length;
      assert.strictEqual(fromSchool, 2, `seed ${seed}`);
    }
  }
});

test("spreadSchools: false ignores schools (some draw clusters them)", () => {
  const school = (id) => Math.ceil(id / 4);
  let clustered = false;
  for (let seed = 1; seed <= 40 && !clustered; seed++) {
    const result = drawPools({
      teams: teamsOf(16, school),
      poolCount: 4,
      seed,
      spreadSchools: false,
    });
    clustered = result.pools.some((p) => {
      const schools = p.team_ids.map((id) => school(Number(id)));
      return new Set(schools).size < schools.length;
    });
  }
  assert.ok(clustered);
});

const clashFree = (result, school) =>
  result.pools.every((p) => {
    const schools = p.team_ids.map((id) => school(Number(id))).filter((s) => s !== null);
    return new Set(schools).size === schools.length;
  });

test('schoolRule "separate": never two teams of one school in a pool', () => {
  // Uneven schools (5, 4, 3, 2 teams, 3 schoolless) into 5 pools, with seeds
  // from the biggest school -- the greedy pick alone can corner itself here.
  const school = (id) =>
    id <= 5 ? 1 : id <= 9 ? 2 : id <= 12 ? 3 : id <= 14 ? 4 : null;
  for (let seed = 1; seed <= 200; seed++) {
    const result = drawPools({
      teams: teamsOf(17, school),
      poolCount: 5,
      seed,
      seededIds: [1, 2, 6],
      schoolRule: "separate",
    });
    assert.ok(clashFree(result, school), `seed ${seed}`);
    const s = sizes(result);
    assert.ok(Math.max(...s) - Math.min(...s) <= 1, `seed ${seed}: ${s}`);
    assert.strictEqual(result.order.length, 17);
    assert.deepStrictEqual(allIds(result).map(Number), Array.from({ length: 17 }, (_, i) => i + 1));
  }
});

test('schoolRule "separate": a school with more teams than pools is refused', () => {
  const school = (id) => (id <= 5 ? 7 : null);
  const teams = teamsOf(10, school).map((t) => ({
    ...t,
    school_name: t.group_id === 7 ? "UET" : null,
  }));
  assert.throws(
    () => drawPools({ teams, poolCount: 4, seed: 1, schoolRule: "separate" }),
    (error) =>
      error.code === "SCHOOL_TOO_BIG" &&
      /UET \(5 teams\)/.test(error.message) &&
      /at least 5 pools/.test(error.message),
  );
  // ... while "spread" just doubles one pool up.
  assert.doesNotThrow(() => drawPools({ teams, poolCount: 4, seed: 1, schoolRule: "spread" }));
});

test("schoolRule wins over spreadSchools; spread = the old default", () => {
  const school = (id) => Math.ceil(id / 4);
  const teams = teamsOf(16, school);
  for (let seed = 1; seed <= 10; seed++) {
    assert.deepStrictEqual(
      drawPools({ teams, poolCount: 4, seed, schoolRule: "spread", spreadSchools: false }),
      drawPools({ teams, poolCount: 4, seed }),
    );
    assert.deepStrictEqual(
      drawPools({ teams, poolCount: 4, seed, schoolRule: "ignore" }),
      drawPools({ teams, poolCount: 4, seed, spreadSchools: false }),
    );
  }
  assert.throws(() => drawPools({ teams, poolCount: 4, seed: 1, schoolRule: "nope" }), /school rule/);
});

test("schoolRuleOf / schoolClashes", () => {
  assert.strictEqual(schoolRuleOf({}), "spread");
  assert.strictEqual(schoolRuleOf({ spread_schools: false }), "ignore");
  assert.strictEqual(schoolRuleOf({ school_rule: "separate", spread_schools: false }), "separate");
  assert.strictEqual(schoolRuleOf({ school_rule: "bogus" }), null);
  const schoolByTeam = new Map([["1", 9], ["2", 9], ["3", null], ["4", 8], ["5", null]]);
  assert.deepStrictEqual(
    schoolClashes(
      [{ pool: "A", team_ids: [1, 3, 5] }, { pool: "B", team_ids: [2, 4] }],
      schoolByTeam,
    ),
    [],
  );
  assert.deepStrictEqual(
    schoolClashes([{ pool: "A", team_ids: [1, 2, 3, 5] }, { pool: "B", team_ids: [4] }], schoolByTeam),
    [{ pool: "A", school: "9", team_ids: [1, 2] }],
  );
});

test("duplicate team ids are drawn once", () => {
  const result = drawPools({
    teams: [{ id: 1 }, { id: 2 }, { id: 1 }, { id: 3 }],
    poolCount: 3,
    seed: 1,
  });
  assert.deepStrictEqual(allIds(result), ["1", "2", "3"]);
});

test("impossible inputs throw", () => {
  assert.throws(() => drawPools({ teams: [], poolCount: 1, seed: 1 }), /no teams/);
  assert.throws(() => drawPools({ teams: teamsOf(3), poolCount: 4, seed: 1 }), /larger/);
  assert.throws(() => drawPools({ teams: teamsOf(3), poolCount: 0, seed: 1 }), /positive/);
  assert.throws(() => drawPools({ teams: teamsOf(3), poolCount: 1.5, seed: 1 }), /positive/);
});

test("validatePools", () => {
  assert.strictEqual(
    validatePools([{ pool: "A", team_ids: [1, 2] }, { pool: "B", team_ids: [3] }]),
    null,
  );
  assert.match(validatePools([]), /non-empty/);
  assert.match(validatePools([{ pool: "A", team_ids: [1] }, { pool: "a", team_ids: [2] }]), /twice/);
  assert.match(validatePools([{ pool: "A", team_ids: [1] }, { pool: "B", team_ids: [1] }]), /more than one/);
  assert.match(validatePools([{ pool: "A B", team_ids: [1] }]), /letters/);
  assert.match(validatePools([{ pool: "A", team_ids: ["x"] }]), /bad team id/);
  assert.match(validatePools([{ pool: "A", team_ids: [] }]), /no team/);
});

// The national round on vku: 24 teams, 16 schools (group ids), 6 pools of 4.
// IUH = 10, PTIT = 13, UET = 14, HaUI = 5, HCMUE = 6, FPTU CT = 4 (two teams
// each), HUIT = 8 (one team).
const NATIONAL = [1, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 8, 9, 10, 10, 11, 12, 12, 13, 13, 14, 14, 15, 16]
  .map((g, i) => ({ id: i + 1, group_id: g, school_name: `S${g}` }));
const NATIONAL_PAIRS = [
  { a: 10, b: 13, rule: "together" },
  { a: 14, b: 10, rule: "apart" },
  { a: 14, b: 13, rule: "apart" },
  { a: 14, b: 5, rule: "apart" },
  { a: 14, b: 6, rule: "apart" },
  { a: 14, b: 4, rule: "apart" },
  { a: 14, b: 8, rule: "apart" },
];
const UET_AVOIDS = ["10", "13", "5", "6", "4", "8"];
const schoolsIn = (pool, teams) =>
  new Set(pool.team_ids.map((id) => String(teams.find((t) => String(t.id) === String(id)).group_id)));

test("school pairs: together and apart always hold (national layout, many seeds)", () => {
  for (const schoolRule of ["separate", "spread", "ignore"]) {
    for (const seededIds of [[], [21, 22], [14, 19]]) {
      for (let seed = 1; seed <= 300; seed++) {
        const r = drawPools({
          teams: NATIONAL, poolCount: 6, seed, seededIds, schoolRule, schoolPairs: NATIONAL_PAIRS,
        });
        assert.deepStrictEqual(sizes(r), [4, 4, 4, 4, 4, 4]);
        assert.deepStrictEqual(allIds(r), NATIONAL.map((t) => String(t.id)).sort((a, b) => a - b));
        assert.strictEqual(r.order.length, 24);
        let paired = 0;
        for (const p of r.pools) {
          const has = schoolsIn(p, NATIONAL);
          assert.strictEqual(has.has("10"), has.has("13"), `seed ${seed}: IUH without PTIT`);
          assert.ok(!(has.has("14") && UET_AVOIDS.some((g) => has.has(g))), `seed ${seed}: UET meets`);
          if (has.has("10")) paired += 1;
          if (schoolRule === "separate") assert.strictEqual(has.size, p.team_ids.length);
        }
        if (schoolRule === "separate") assert.strictEqual(paired, 2);
        // Seeds outside blocks are spread one per pool. (Seeds 14 and 19 may be
        // paired into one IUH+PTIT block, so they can share a pool.)
        if (seededIds[0] === 21) {
          assert.ok(r.pools.every((p) => p.seeded_ids.length <= 1));
        }
        assert.deepStrictEqual(
          pairViolations(r.pools, new Map(NATIONAL.map((t) => [String(t.id), t.group_id])),
            normalizePairs(NATIONAL_PAIRS).pairs),
          [],
        );
      }
    }
  }
});

test("school pairs: same seed, same draw; the reveal order matches the pools", () => {
  const input = { teams: NATIONAL, poolCount: 6, seed: 77, schoolRule: "separate", schoolPairs: NATIONAL_PAIRS };
  const a = drawPools(input);
  assert.deepStrictEqual(drawPools(input), a);
  for (const o of a.order) {
    assert.ok(a.pools.find((p) => p.pool === o.pool).team_ids.includes(o.team_id));
  }
});

test("school pairs: chains make blocks of three", () => {
  const teams = teamsOf(12, (id) => (id <= 9 ? 1 + ((id - 1) % 3) : 10 + id));
  const pairs = [{ a: 1, b: 2, rule: "together" }, { a: 2, b: 3, rule: "together" }];
  for (let seed = 1; seed <= 100; seed++) {
    const r = drawPools({ teams, poolCount: 3, seed, schoolRule: "separate", schoolPairs: pairs });
    for (const p of r.pools) {
      const has = schoolsIn(p, teams);
      assert.ok(has.has("1") && has.has("2") && has.has("3"));
    }
  }
});

test("school pairs: impossible or bad pairs are refused", () => {
  const refused = (pairs, re, poolCount = 6) =>
    assert.throws(
      () => drawPools({ teams: NATIONAL, poolCount, seed: 1, schoolRule: "separate", schoolPairs: pairs }),
      (e) => e.code === "SCHOOL_PAIRS" && re.test(e.message),
    );
  refused([{ a: 1, b: 10, rule: "together" }], /same number of teams.*S1 \(1\), S10 \(2\)/);
  refused([{ a: 10, b: 13, rule: "together" }, { a: 13, b: 14, rule: "together" },
    { a: 10, b: 14, rule: "apart" }], /both together and apart/);
  refused([{ a: 10, b: 10, rule: "together" }], /itself/);
  refused([{ a: 10, b: 13, rule: "near" }], /rule must be/);
  refused([{ a: 10, rule: "apart" }], /required/);
  // 24 teams in 12 pools of 2: a block of three linked schools cannot fit.
  refused([{ a: 10, b: 13, rule: "together" }, { a: 13, b: 14, rule: "together" }], /at most 2/, 12);
});

test("school pairs: no schedule satisfies -> a clear error, not a hang", () => {
  // 2 pools; UET apart from both IUH and PTIT, which must share pools, leaves
  // UET one pool -- impossible under "separate" (UET has 2 teams).
  assert.throws(
    () => drawPools({ teams: NATIONAL, poolCount: 2, seed: 3, schoolRule: "ignore",
      schoolPairs: [...NATIONAL_PAIRS, { a: 14, b: 1, rule: "apart" }, { a: 14, b: 2, rule: "apart" },
        { a: 14, b: 3, rule: "apart" }, { a: 14, b: 4, rule: "apart" }, { a: 14, b: 5, rule: "apart" },
        { a: 14, b: 6, rule: "apart" }, { a: 14, b: 7, rule: "apart" }, { a: 14, b: 8, rule: "apart" },
        { a: 14, b: 9, rule: "apart" }, { a: 14, b: 11, rule: "apart" }, { a: 14, b: 12, rule: "apart" },
        { a: 14, b: 15, rule: "apart" }, { a: 14, b: 16, rule: "apart" }] }),
    /school pairs/,
  );
});

test("normalizePairs / pairsForJson / pairViolations", () => {
  assert.deepStrictEqual(normalizePairs(undefined), { pairs: [] });
  assert.match(normalizePairs("x").error, /array/);
  assert.deepStrictEqual(
    normalizePairs([{ a: 1, b: 2, rule: "apart" }, { a: "2", b: 1, rule: "apart" }, { a: 1, b: 2, rule: "together" }]).pairs,
    [{ a: "1", b: "2", rule: "apart" }, { a: "1", b: "2", rule: "together" }],
  );
  assert.deepStrictEqual(pairsForJson([{ a: "1", b: "x", rule: "apart" }]), [{ a: 1, b: "x", rule: "apart" }]);
  const school = new Map([["1", 10], ["2", 13], ["3", 14], ["4", 1]]);
  const pairs = normalizePairs(NATIONAL_PAIRS).pairs;
  assert.deepStrictEqual(pairViolations([{ pool: "A", team_ids: [1, 2] }, { pool: "B", team_ids: [3, 4] }], school, pairs), []);
  assert.deepStrictEqual(
    pairViolations([{ pool: "A", team_ids: [1, 3] }, { pool: "B", team_ids: [2, 4] }], school, pairs),
    [
      { pool: "A", rule: "together", a: "10", b: "13", missing: "13" },
      { pool: "A", rule: "apart", a: "14", b: "10" },
      { pool: "B", rule: "together", a: "10", b: "13", missing: "10" },
    ],
  );
});

test("resolvePairs: the fixed pairs by school name, only schools present", () => {
  const names = { 4: "FPTU CT", 5: "HaUI", 6: "HCMUE", 7: "HCMUTE", 8: "huit", 10: "IUH", 13: "ptit ", 14: "UET" };
  const named = NATIONAL.map((t) => ({ ...t, school_name: names[t.group_id] || t.school_name }));
  assert.deepStrictEqual(resolvePairs(FIXED_SCHOOL_PAIRS, named), [
    { a: "10", b: "13", rule: "together" },
    { a: "14", b: "10", rule: "apart" },
    { a: "14", b: "13", rule: "apart" },
    { a: "14", b: "5", rule: "apart" },
    { a: "14", b: "6", rule: "apart" },
    { a: "14", b: "4", rule: "apart" },
    { a: "14", b: "8", rule: "apart" },
  ]);
  // HCMUTE (7) is not HCMUE: no pair for it. Schools missing from a draw are
  // skipped: only UET|IUH is left here.
  assert.deepStrictEqual(
    resolvePairs(FIXED_SCHOOL_PAIRS, named.filter((t) => ![13, 5, 6, 4, 8].includes(t.group_id))),
    [{ a: "14", b: "10", rule: "apart" }],
  );
  assert.deepStrictEqual(resolvePairs(FIXED_SCHOOL_PAIRS, NATIONAL), []);
});

test("school pairs: the reveal goes round by round, blocks not first", () => {
  let pairFirst = 0;
  const runs = 300;
  for (let seed = 1; seed <= runs; seed++) {
    const r = drawPools({
      teams: NATIONAL, poolCount: 6, seed, seededIds: [21, 22], schoolRule: "separate",
      schoolPairs: NATIONAL_PAIRS,
    });
    // Round by round: entry i is slot floor(i/6) of pool i%6.
    r.order.forEach((o, i) => {
      const p = r.pools[i % 6];
      assert.strictEqual(o.pool, p.pool);
      assert.strictEqual(o.team_id, p.team_ids[Math.floor(i / 6)]);
      assert.strictEqual(o.seeded, p.seeded_ids.includes(o.team_id));
    });
    // Seeded teams lead their pool.
    for (const p of r.pools) {
      p.seeded_ids.forEach((id, i) => assert.strictEqual(p.team_ids[i], id));
    }
    const first = NATIONAL.find((t) => String(t.id) === String(r.order[0].team_id));
    if (first.group_id === 10 || first.group_id === 13) pairFirst += 1;
  }
  // IUH/PTIT are 4 of 24 teams: revealed first in roughly 1 draw in 6, not always.
  assert.ok(pairFirst < runs / 3, `IUH/PTIT revealed first in ${pairFirst}/${runs} draws`);
});

console.log(`draw.test.js: ${passed} passed`);
