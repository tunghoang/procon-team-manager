/**
 * Question bank helpers: what a stored board looks like, and how a question is
 * cut from one. Pure (no DB, no HTTP) -- see bank.test.js.
 *
 * A bank board is a /game/init body minus everything that belongs to ONE
 * question: no game_id, no startsAt, no practice/group flags, and a single
 * template team whose `agents` are the shared start layout. Creating a question
 * adds startsAt, and the question controller re-points `teams` at the match's
 * roster (controllers/question.js#applyMatchRoster rebuilds every team from the
 * template's agents, because "template" is never a real team id).
 */

const TEMPLATE_TEAM_ID = "template";

/** The /game/init fields a bank board keeps. Everything else is dropped. */
const BOARD_FIELDS = [
  "daySeconds",
  "daySteps",
  "map",
  "spots",
  "fuelLimits",
  "busyThreshold",
  "jammedThreshold",
  "agent_selection_time_limit",
  // A "freestyle" board (engine flag): Pond-locked decorative islands are
  // allowed, only the start cells and spots must be connected. Without it the
  // engine refuses such a board at /game/init ("map is disconnected").
  "allow_decorative_islands",
];

/**
 * The start layout of a board -- the cells every team's agents start on (the
 * docs require one identical layout for all teams), so NO team ids are needed:
 *
 *   - top-level `agents: [cell, ...]` (preferred for a stored/pasted board), or
 *   - the first `teams[]` entry with a non-empty `agents` list (the /game/init
 *     shape, e.g. straight out of the generator; its team_id is ignored).
 *
 * The real teams are filled in from the match roster when a question is
 * created (controllers/question.js#applyMatchRoster).
 *
 * @returns {number[]|null}
 */
const startLayoutOf = (payload) => {
  if (Array.isArray(payload?.agents) && payload.agents.length) return payload.agents;
  return (
    (Array.isArray(payload?.teams) ? payload.teams : []).find(
      (team) => Array.isArray(team?.agents) && team.agents.length,
    )?.agents ?? null
  );
};

const isIntArray = (v) => Array.isArray(v) && v.length > 0 && v.every(Number.isFinite);

/**
 * Turn a generated or pasted /game/init payload into a bank board.
 *
 * Only the SHAPE is checked here (enough to store it, list it and preview
 * it). The engine's own validation -- connectivity, step/fuel bounds -- still
 * runs when a question is created from it, exactly as for a pasted board.
 *
 * @returns {{board: object|null, problems: string[]}}
 */
const normalizeBankBoard = (payload) => {
  const problems = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { board: null, problems: ["board must be a JSON object"] };
  }
  const map = payload.map;
  if (
    !map ||
    !Number.isInteger(map.width) ||
    !Number.isInteger(map.height) ||
    !Array.isArray(map.cells) ||
    map.cells.length !== map.height ||
    !map.cells.every((row) => Array.isArray(row) && row.length === map.width)
  ) {
    problems.push("map must be {width, height, cells} with cells height x width");
  }
  if (!Array.isArray(payload.spots) || !payload.spots.length) {
    problems.push("spots must be a non-empty array");
  }
  if (!isIntArray(payload.daySteps)) problems.push("daySteps must be a non-empty number array");
  if (!isIntArray(payload.daySeconds)) {
    problems.push("daySeconds must be a non-empty number array");
  } else if (
    Array.isArray(payload.daySteps) &&
    payload.daySteps.length !== payload.daySeconds.length
  ) {
    problems.push("daySteps and daySeconds must have one entry per day");
  }
  for (const key of ["fuelLimits", "busyThreshold", "jammedThreshold"]) {
    if (!Number.isFinite(payload[key])) problems.push(`${key} must be a number`);
  }
  const template = startLayoutOf(payload);
  if (!template) {
    problems.push(
      "the start layout is missing: give agents: [cell, ...] (3-8 start cells; no team ids needed)",
    );
  } else if (template.length < 3 || template.length > 8) {
    problems.push("a team has 3-8 agents");
  }
  if (problems.length) return { board: null, problems };

  const board = {};
  for (const key of BOARD_FIELDS) {
    if (payload[key] !== undefined) board[key] = payload[key];
  }
  // Only a real `true` opts out of the official connectivity rule; anything
  // else is dropped so the board stays strict.
  if (board.allow_decorative_islands !== true) delete board.allow_decorative_islands;
  board.players = 1;
  board.teams = [{ team_id: TEMPLATE_TEAM_ID, agents: [...template] }];
  // Deep copy: the stored board must not share structure with the request.
  return { board: JSON.parse(JSON.stringify(board)), problems: [] };
};

/** The agent-kind window of a board, in seconds (0 when absent). */
const selectionSecondsOf = (board) => {
  const v = Number(board?.agent_selection_time_limit);
  return Number.isFinite(v) && v > 0 ? v : 0;
};

/** The columns stored next to a board (models/question_bank.js). */
const summarizeBoard = (board) => {
  const daySeconds = Array.isArray(board?.daySeconds) ? board.daySeconds : [];
  const brands = new Set((board?.spots || []).map((spot) => spot?.brand));
  return {
    width: board?.map?.width ?? null,
    height: board?.map?.height ?? null,
    days: Array.isArray(board?.daySteps) ? board.daySteps.length : null,
    agents: board?.teams?.[0]?.agents?.length ?? null,
    spots: Array.isArray(board?.spots) ? board.spots.length : null,
    brands: brands.size || null,
    freestyle: board?.allow_decorative_islands === true,
    duration_seconds: Math.round(
      daySeconds.reduce((sum, s) => sum + (Number(s) || 0), 0) +
        selectionSecondsOf(board),
    ),
  };
};

/**
 * Start times for questions played one after another.
 *
 * startsAt is Day 1's opening; the agent-kind window runs in the N seconds
 * BEFORE it. So the next question's window may open only once the previous
 * game's last day has closed (startsAt + sum(daySeconds)) plus the gap:
 *
 *   startsAt[i] = startsAt[i-1] + sum(daySeconds[i-1]) + gap + selection[i]
 *
 * @param {Array<object>} boards   in play order
 * @param {number} firstStartsAt   epoch seconds, Day 1 of the first board
 * @param {number} gapSeconds      idle time between one game's end and the next window
 * @param {number|null} selectionOverride  replaces every board's own window when set
 * @returns {number[]} epoch seconds, one per board
 */
const chainStartTimes = (boards, firstStartsAt, gapSeconds = 0, selectionOverride = null) => {
  const gap = Math.max(0, Number(gapSeconds) || 0);
  const selection = (board) =>
    selectionOverride === null || selectionOverride === undefined
      ? selectionSecondsOf(board)
      : Math.max(0, Number(selectionOverride) || 0);
  const out = [];
  boards.forEach((board, i) => {
    if (i === 0) {
      out.push(Math.floor(Number(firstStartsAt)));
      return;
    }
    const prev = boards[i - 1];
    const prevDays = (prev.daySeconds || []).reduce((s, v) => s + (Number(v) || 0), 0);
    out.push(Math.ceil(out[i - 1] + prevDays + gap + selection(board)));
  });
  return out;
};

/**
 * The raw_questions body for one question cut from a bank board: a private
 * copy with its own startsAt (and window, when overridden).
 */
const boardForQuestion = (board, startsAt, selectionOverride = null) => {
  const raw = JSON.parse(JSON.stringify(board));
  raw.startsAt = Math.floor(Number(startsAt));
  if (selectionOverride !== null && selectionOverride !== undefined) {
    raw.agent_selection_time_limit = Math.max(0, Number(selectionOverride) || 0);
  }
  return raw;
};

/**
 * Names for a batch: `${prefix}${start}`, `${prefix}${start + 1}`, ...
 * so prefix "1.A." gives the standings' own `<round>.<group>.<match>` shape.
 */
const batchNames = (count, prefix = "", start = 1) =>
  Array.from({ length: count }, (_, i) => `${prefix}${Number(start) + i}`);

module.exports = {
  TEMPLATE_TEAM_ID,
  startLayoutOf,
  batchNames,
  boardForQuestion,
  chainStartTimes,
  normalizeBankBoard,
  selectionSecondsOf,
  summarizeBoard,
};
