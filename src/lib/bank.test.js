/**
 * Tests for the question-bank helpers, lib/bank.js.
 *
 * Run with:  node src/lib/bank.test.js
 */

const assert = require("assert");
const {
  TEMPLATE_TEAM_ID,
  batchNames,
  boardForQuestion,
  chainStartTimes,
  normalizeBankBoard,
  startLayoutOf,
  summarizeBoard,
} = require("./bank");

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

// The shape /game/generate answers (map_gen.py), trimmed to a 3x2 map.
const generated = () => ({
  game_id: "g-1",
  startsAt: 1700000000,
  seed: 1234,
  daySeconds: [60, 45, 45],
  daySteps: [10, 12, 12],
  map: { width: 3, height: 2, cells: [[0, 1, 2], [0, 0, 3]] },
  spots: [
    { brand: 1, pos: 0, stocks: 2 },
    { brand: 1, pos: 3, stocks: 1 },
    { brand: 2, pos: 4, stocks: 1 },
  ],
  fuelLimits: 20,
  players: 2,
  busyThreshold: 2,
  jammedThreshold: 4,
  teams: [
    { team_id: 1, agents: [0, 3, 4] },
    { team_id: 2, agents: [0, 3, 4] },
  ],
  agent_selection_time_limit: 30,
  is_practice: true,
  group_id: 7,
});

test("normalize keeps the board, drops per-question fields, one template team", () => {
  const { board, problems } = normalizeBankBoard(generated());
  assert.deepStrictEqual(problems, []);
  for (const key of ["game_id", "startsAt", "seed", "is_practice", "group_id"]) {
    assert.ok(!(key in board), `${key} should be dropped`);
  }
  assert.deepStrictEqual(board.teams, [{ team_id: TEMPLATE_TEAM_ID, agents: [0, 3, 4] }]);
  assert.strictEqual(board.players, 1);
  assert.strictEqual(board.agent_selection_time_limit, 30);
  assert.deepStrictEqual(board.daySteps, [10, 12, 12]);
});

test("normalize copies: mutating the board does not reach the input", () => {
  const input = generated();
  const { board } = normalizeBankBoard(input);
  board.map.cells[0][0] = 9;
  board.teams[0].agents.push(5);
  assert.strictEqual(input.map.cells[0][0], 0);
  assert.deepStrictEqual(input.teams[0].agents, [0, 3, 4]);
});

test("normalize refuses broken shapes with a reason each", () => {
  assert.match(normalizeBankBoard(null).problems[0], /object/);
  assert.match(normalizeBankBoard([]).problems[0], /object/);
  const bad = generated();
  bad.map.cells = [[0, 1, 2]];
  assert.match(normalizeBankBoard(bad).problems.join(), /map/);
  const noDays = { ...generated(), daySeconds: [60] };
  assert.match(normalizeBankBoard(noDays).problems.join(), /one entry per day/);
  const noTeams = { ...generated(), teams: [{ team_id: 1, agents: [] }] };
  assert.match(normalizeBankBoard(noTeams).problems.join(), /agents/);
  const twoAgents = { ...generated(), teams: [{ team_id: 1, agents: [0, 1] }] };
  assert.match(normalizeBankBoard(twoAgents).problems.join(), /3-8/);
  const noFuel = { ...generated(), fuelLimits: "x" };
  assert.match(normalizeBankBoard(noFuel).problems.join(), /fuelLimits/);
});

test("a board needs no team ids: top-level agents is the start layout", () => {
  const { teams: _drop, players: _p, ...bare } = generated();
  const { board, problems } = normalizeBankBoard({ ...bare, agents: [0, 3, 4] });
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(board.teams, [{ team_id: TEMPLATE_TEAM_ID, agents: [0, 3, 4] }]);
  assert.ok(!("agents" in board));
  // top-level agents wins over a teams[] entry; teams[] alone still works
  assert.deepStrictEqual(startLayoutOf({ agents: [1, 2, 3], teams: [{ agents: [4, 5, 6] }] }), [1, 2, 3]);
  assert.deepStrictEqual(startLayoutOf({ teams: [{ agents: [] }, { agents: [4, 5, 6] }] }), [4, 5, 6]);
  assert.strictEqual(startLayoutOf({}), null);
  assert.match(normalizeBankBoard(bare).problems.join(), /agents: \[cell/);
});

test("summary columns", () => {
  const { board } = normalizeBankBoard(generated());
  assert.deepStrictEqual(summarizeBoard(board), {
    width: 3,
    height: 2,
    days: 3,
    agents: 3,
    spots: 3,
    brands: 2,
    freestyle: false,
    duration_seconds: 150 + 30,
  });
});

test("freestyle flag: kept only when true, summarised as a column", () => {
  const on = normalizeBankBoard({ ...generated(), allow_decorative_islands: true }).board;
  assert.strictEqual(on.allow_decorative_islands, true);
  assert.strictEqual(summarizeBoard(on).freestyle, true);
  for (const value of [false, "true", 1, undefined]) {
    const off = normalizeBankBoard({ ...generated(), allow_decorative_islands: value }).board;
    assert.ok(!("allow_decorative_islands" in off), String(value));
    assert.strictEqual(summarizeBoard(off).freestyle, false);
  }
  // A question cut from a freestyle board still carries the flag to /game/init.
  const q = boardForQuestion(on, 1700000000);
  assert.strictEqual(q.allow_decorative_islands, true);
});

test("chained start times leave the gap plus the next window", () => {
  const a = { daySeconds: [60, 60], agent_selection_time_limit: 30 }; // 120 s of days
  const b = { daySeconds: [45], agent_selection_time_limit: 20 };
  const c = { daySeconds: [10], agent_selection_time_limit: 0 };
  // b: 1000 + 120 + 60 + 20 = 1200; c: 1200 + 45 + 60 + 0 = 1305
  assert.deepStrictEqual(chainStartTimes([a, b, c], 1000, 60), [1000, 1200, 1305]);
  // An override replaces every board's window.
  assert.deepStrictEqual(chainStartTimes([a, b, c], 1000, 60, 10), [1000, 1190, 1305]);
  assert.deepStrictEqual(chainStartTimes([a], 1000.7, 60), [1000]);
  assert.deepStrictEqual(chainStartTimes([], 1000, 60), []);
});

test("boardForQuestion: private copy with its own start and window", () => {
  const { board } = normalizeBankBoard(generated());
  const raw = boardForQuestion(board, 1700000123.9, 15);
  assert.strictEqual(raw.startsAt, 1700000123);
  assert.strictEqual(raw.agent_selection_time_limit, 15);
  raw.teams[0].agents.push(9);
  assert.deepStrictEqual(board.teams[0].agents, [0, 3, 4]);
  assert.ok(!("startsAt" in board));
  // No override keeps the board's own window.
  assert.strictEqual(boardForQuestion(board, 1).agent_selection_time_limit, 30);
});

test("batch names", () => {
  assert.deepStrictEqual(batchNames(3, "1.A."), ["1.A.1", "1.A.2", "1.A.3"]);
  assert.deepStrictEqual(batchNames(2, "Q", 5), ["Q5", "Q6"]);
});

console.log(`bank.test.js: ${passed} passed`);
