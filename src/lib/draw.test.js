/**
 * Tests for the draw ("bốc thăm chia bảng"), lib/draw.js.
 *
 * Run with:  node src/lib/draw.test.js
 */

const assert = require("assert");
const {
  drawPools,
  mulberry32,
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

console.log(`draw.test.js: ${passed} passed`);
