/**
 * Tests for batch team creation, lib/teamBulk.js.
 *
 * Run with:  node src/lib/teamBulk.test.js
 */

const assert = require("assert");
const {
  MAX_BULK_TEAMS,
  PASSWORD_ALPHABET,
  credentialsCsv,
  parseTeamCsv,
  planBulkTeams,
  randomPassword,
} = require("./teamBulk");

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

const groups = [
  { id: 1, name: "UET" },
  { id: 2, name: "HCMUE" },
];
const existingTeams = [{ name: "Old Team", account: "old" }];
let counter = 0;
const makePassword = (n) => `gen${String(++counter).padStart(n - 3, "0")}`;
const plan = (entries, extra = {}) =>
  planBulkTeams({ entries, existingTeams, groups, makePassword, ...extra });

test("plain batch: account defaults to name, passwords generated or kept", () => {
  counter = 0;
  const out = plan([
    { name: " UET 1 ", group: "uet" },
    { name: "UET 2", account: "uet2", password: "secret", group_id: 1 },
    { name: "Solo" },
  ]);
  assert.deepStrictEqual(out.problems, []);
  assert.deepStrictEqual(out.newGroups, []);
  assert.deepStrictEqual(
    out.teams.map((t) => [t.name, t.account, t.password, t.generated, t.group_id, t.group_name, t.group_role]),
    [
      ["UET 1", "UET 1", "gen0000001", true, 1, "UET", "member"],
      ["UET 2", "uet2", "secret", false, 1, "UET", "member"],
      ["Solo", "Solo", "gen0000002", true, null, null, "member"],
    ],
  );
});

test("every problem is reported, by row, case-insensitively", () => {
  const out = plan([
    { name: "A", account: "a" },
    { name: "a", account: "b" }, // name repeats row 1
    { name: "B", account: "A" }, // account repeats row 1
    { name: "old team" }, // name + account taken (account defaults to name, "old team" != "old")
    { name: "C", account: "OLD" }, // account taken
    { name: "" },
    { name: "D", group: "Nowhere" },
    { name: "E", group_id: 99 },
    { name: "F", group_id: 1, group: "HCMUE" },
    { name: "G", group_role: "manager" },
    { name: "H", group_role: "boss", group: "UET" },
    "nope",
  ]);
  const text = out.problems.join("\n");
  for (const expected of [
    'row 2 ("a"): name repeats row 1',
    'row 3 ("B"): account "A" repeats row 1',
    'row 4 ("old team"): name is already taken',
    'row 5 ("C"): account "OLD" is already taken',
    "row 6: name is required",
    'row 7 ("D"): group "Nowhere" does not exist',
    'row 8 ("E"): group_id 99 does not exist',
    'row 9 ("F"): group "HCMUE" does not match group_id 1',
    'row 10 ("G"): a group manager needs a group',
    'row 11 ("H"): group_role must be',
    "row 12: must be an object",
  ]) {
    assert.ok(text.includes(expected), `missing: ${expected}\n${text}`);
  }
});

test("create_groups plans each new group once, first spelling wins", () => {
  const out = plan(
    [
      { name: "X1", group: "New School" },
      { name: "X2", group: "new school" },
      { name: "X3", group: "UET", group_role: "manager" },
    ],
    { createGroups: true },
  );
  assert.deepStrictEqual(out.problems, []);
  assert.deepStrictEqual(out.newGroups, ["New School"]);
  assert.deepStrictEqual(
    out.teams.map((t) => [t.group_id, t.group_name, t.group_role]),
    [
      [null, "New School", "member"],
      [null, "New School", "member"],
      [1, "UET", "manager"],
    ],
  );
});

test("limits: empty, too many, bad password length", () => {
  assert.match(plan([]).problems[0], /non-empty/);
  assert.match(plan(undefined).problems[0], /non-empty/);
  const many = Array.from({ length: MAX_BULK_TEAMS + 1 }, (_, i) => ({ name: `T${i}` }));
  assert.match(plan(many).problems[0], /at most 500/);
  assert.match(plan([{ name: "A" }], { passwordLength: 3 }).problems[0], /password_length/);
});

test("random passwords: requested length, unambiguous alphabet", () => {
  const p = randomPassword(16);
  assert.strictEqual(p.length, 16);
  assert.ok([...p].every((c) => PASSWORD_ALPHABET.includes(c)));
  assert.ok(!/[0O1lI]/.test(PASSWORD_ALPHABET));
  assert.notStrictEqual(randomPassword(16), randomPassword(16));
});

test("CSV in: header by name, quotes, CRLF, BOM, blank lines, unknown columns", () => {
  const { rows, problems } = parseTeamCsv(
    '﻿Name,Account,Password,Group,Note\r\n' +
      '"UET, team 1",uet1,,UET,x\r\n' +
      '\r\n' +
      '"He said ""hi""",acc2,pw,,\n' +
      "Solo",
  );
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(rows, [
    { name: "UET, team 1", account: "uet1", group: "UET" },
    { name: 'He said "hi"', account: "acc2", password: "pw" },
    { name: "Solo" },
  ]);
  assert.match(parseTeamCsv("account\nx").problems[0], /"name" column/);
  assert.match(parseTeamCsv("").problems[0], /empty/);
  assert.match(parseTeamCsv('name\n"open').problems[0], /unterminated/);
});

test("CSV out: one line per team, escaped", () => {
  assert.strictEqual(
    credentialsCsv([
      { name: "A, B", account: "ab", password: 'p"q', group_name: "UET" },
      { name: "C", account: "c", password: "x", group_name: null },
    ]),
    'name,account,password,group\n"A, B",ab,"p""q",UET\nC,c,x,',
  );
});

console.log(`teamBulk.test.js: ${passed} passed`);
