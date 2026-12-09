/** Run with: node src/lib/difficultyProfiles.test.js */
const assert = require("assert");
const { DIFFICULTY_TAGS, boardFeatures, classifyBoard } = require("./difficultyProfiles");

const board = ({ w, days, secs, spots, brands, cap, agents, sel }) => ({
  map: { width: w, height: w },
  daySteps: Array(days).fill(w * 2),
  daySeconds: Array(days).fill(secs),
  spots: Array.from({ length: spots }, (_, i) => ({ pos: i, brand: i % brands, stocks: cap })),
  teams: [{ team_id: "t", agents: Array(agents).fill(0) }],
  agent_selection_time_limit: sel,
});

const tag = (b) => classifyBoard(b)?.tag ?? null;
let n = 0;
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n += 1; };

eq(DIFFICULTY_TAGS.length, 6);
// Each column of the table classifies as itself.
eq(tag(board({ w: 32, days: 6, secs: 30, spots: 32, brands: 20, cap: 3, agents: 7, sel: 30 })), "easy (V1 - V2)");
eq(tag(board({ w: 20, days: 7, secs: 45, spots: 20, brands: 16, cap: 4, agents: 4, sel: 45 })), "medium (V1 - V2)");
eq(tag(board({ w: 26, days: 8, secs: 45, spots: 26, brands: 24, cap: 5, agents: 5, sel: 45 })), "hard (V1 - V2)");
eq(tag(board({ w: 32, days: 10, secs: 45, spots: 32, brands: 32, cap: 5, agents: 5, sel: 45 })), "very_hard (V1 - V2)");
eq(tag(board({ w: 24, days: 7, secs: 60, spots: 24, brands: 18, cap: 5, agents: 5, sel: 90 })), "medium (V3)");
eq(tag(board({ w: 32, days: 8, secs: 60, spots: 32, brands: 26, cap: 7, agents: 7, sel: 120 })), "hard (V3)");
// The 32x32 columns are told apart by days / seconds; extras may differ a bit.
eq(tag(board({ w: 32, days: 10, secs: 45, spots: 30, brands: 30, cap: 4, agents: 5, sel: 60 })), "very_hard (V1 - V2)");
// No column has these dims / days / seconds: unclassified.
eq(tag(board({ w: 20, days: 7, secs: 30, spots: 20, brands: 16, cap: 4, agents: 4, sel: 45 })), null);
eq(tag(board({ w: 18, days: 7, secs: 45, spots: 20, brands: 16, cap: 4, agents: 4, sel: 45 })), null);
eq(tag({}), null);
// Features: mode of capacities and seconds.
const f = boardFeatures({ ...board({ w: 20, days: 3, secs: 45, spots: 3, brands: 3, cap: 4, agents: 4, sel: 45 }),
  daySeconds: [45, 60, 45] });
eq(f.seconds, 45);
eq(f.capacity, 4);
console.log(`difficultyProfiles.test.js: ${n} passed`);
