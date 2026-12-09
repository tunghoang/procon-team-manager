const got = require("got");
const { QuestionBank } = require("../models");
const { engineErrorMessage, getServiceApi } = require("../lib/common");
const { engineAuthHeader } = require("../lib/engineGames");
const { normalizeBankBoard, summarizeBoard } = require("../lib/bank");
const { DIFFICULTY_TAGS, classifyBoard } = require("../lib/difficultyProfiles");

/**
 * Question bank (superadmin only -- mounted behind requireAdmin).
 *
 * Boards are generated in bulk BEFORE the event (POST /bank/generate, which
 * calls the engine's /game/generate with the service token) or imported from
 * JSON (POST /bank/import), and on match day questions are cut from them
 * (POST /question/from-bank, or the "From bank" tab of the create dialog).
 * See lib/bank.js for the stored shape.
 */

const DIFFICULTIES = ["easy", "medium", "hard", "very_hard"];
// One request generates sequentially (the engine's generator is CPU-bound and
// single-process, so parallel calls would only queue). A board takes a few ms,
// so 100 stays far inside nginx's 120 s proxy timeout.
const MAX_GENERATE = 100;
const MAX_IMPORT = 200;
const GENERATE_TIMEOUT_MS = 30_000;

/** The list view: every column except the (large) board itself. */
const LIST_ATTRIBUTES = { exclude: ["board"] };

const parseBoard = (row) => {
  try {
    return JSON.parse(row.board);
  } catch {
    return null;
  }
};

const withBoard = (row) => ({ ...row.toJSON(), board: parseBoard(row) });

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * GET /bank?difficulty=&unused=1 -- newest first, boards left out.
 */
const listBank = async (req, res) => {
  try {
    const where = {};
    if (req.query.difficulty) where.difficulty = String(req.query.difficulty);
    if (req.query.unused === "1" || req.query.unused === "true") {
      where.used_count = 0;
    }
    const rows = await QuestionBank.findAll({
      where,
      attributes: LIST_ATTRIBUTES,
      order: [["createdAt", "DESC"], ["id", "DESC"]],
    });
    return res.status(200).json({ count: rows.length, data: rows });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** GET /bank/:id -- one board, parsed. */
const getBankItem = async (req, res) => {
  try {
    const row = await QuestionBank.findByPk(req.params.id);
    if (!row) return res.status(404).json({ message: "Bank board not found" });
    return res.status(200).json(withBoard(row));
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** Store one normalized board. */
const storeBoard = (board, fields) =>
  QuestionBank.create({
    ...fields,
    ...summarizeBoard(board),
    board: JSON.stringify(board),
  });

/**
 * POST /bank/generate {difficulty, count, seed?, name_prefix?, note?}
 *
 * Generates `count` boards at one difficulty and stores them. With `seed`, the
 * i-th board uses `seed + i` (reproducible batch); without it the engine picks
 * each seed and reports it back, and it is stored either way.
 *
 * NOT all-or-nothing, unlike question bulk-create: bank boards are independent
 * and nothing is live yet, so a board the generator gives up on (422) is
 * reported under `failed` and the rest are kept.
 */
const generateBank = async (req, res) => {
  try {
    const difficulty = String(req.body?.difficulty || "");
    if (!DIFFICULTIES.includes(difficulty)) {
      return res
        .status(400)
        .json({ message: `difficulty must be one of ${DIFFICULTIES.join(", ")}` });
    }
    const count = Number(req.body?.count ?? 1);
    if (!Number.isInteger(count) || count < 1 || count > MAX_GENERATE) {
      return res
        .status(400)
        .json({ message: `count must be an integer from 1 to ${MAX_GENERATE}` });
    }
    let baseSeed = null;
    if (req.body?.seed !== undefined && req.body?.seed !== null && req.body?.seed !== "") {
      baseSeed = Number(req.body.seed);
      if (!Number.isInteger(baseSeed) || baseSeed < 0) {
        return res.status(400).json({ message: "seed must be a non-negative integer" });
      }
    }
    const prefix = req.body?.name_prefix ? String(req.body.name_prefix) : "";
    const note = req.body?.note ? String(req.body.note) : null;

    const authHeader = engineAuthHeader();
    const created = [];
    const failed = [];
    for (let i = 0; i < count; i++) {
      const seed = baseSeed === null ? undefined : baseSeed + i;
      try {
        const payload = await got
          .post(`${getServiceApi()}/game/generate`, {
            headers: { Authorization: authHeader },
            // teams: 1 -- the start layout is shared by every team, so the
            // board does not depend on the team count; the roster is applied
            // when a question is created from it.
            json: { difficulty, teams: 1, ...(seed === undefined ? {} : { seed }) },
            timeout: { request: GENERATE_TIMEOUT_MS },
            retry: { limit: 0 },
          })
          .json();
        const { board, problems } = normalizeBankBoard(payload);
        if (!board) throw new Error(`generator returned an unusable board: ${problems.join("; ")}`);
        const row = await storeBoard(board, {
          name: prefix ? `${prefix}${i + 1}` : null,
          // The organiser's table tag when the board fits a column, else the
          // generator tier it was asked for (lib/difficultyProfiles.js).
          difficulty: classifyBoard(board)?.tag ?? difficulty,
          seed: Number.isFinite(Number(payload.seed)) ? Number(payload.seed) : seed ?? null,
          source: "generate",
          note,
        });
        const { board: _omit, ...listed } = row.toJSON();
        created.push(listed);
      } catch (error) {
        failed.push({
          index: i,
          seed: seed ?? null,
          status: error.response?.statusCode ?? null,
          message: engineErrorMessage(error),
        });
        // The engine itself is down or refuses the token: every further call
        // would fail the same way, so stop instead of burning the batch.
        const status = error.response?.statusCode;
        if (!status || status === 401 || status === 403 || status >= 500) break;
      }
    }

    const status = created.length ? (failed.length ? 207 : 201) : 502;
    return res.status(status).json({
      message: `Generated ${created.length} of ${count} board(s)`,
      created_count: created.length,
      created,
      failed,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * POST /bank/import {boards: [...], difficulty?, note?}   (or a bare array)
 *
 * Each entry is a /game/init payload (e.g. from `python map_gen.py`), or
 * `{name?, difficulty?, seed?, note?, board: {...}}`. All-or-nothing: the whole
 * batch is shape-checked first and nothing is stored if any entry is bad, so a
 * paste can be fixed and resent as a whole.
 *
 * Difficulty: each board is classified against the organiser's table
 * (lib/difficultyProfiles.js) and tagged with the matching column, e.g.
 * "medium (V3)"; a board that fits no column keeps the difficulty given in the
 * JSON (entry, payload or batch default). `auto_difficulty: false` turns the
 * classification off. The answer counts `auto_tagged` / `unclassified`.
 */
const importBank = async (req, res) => {
  try {
    const body = req.body;
    const items = Array.isArray(body) ? body : body?.boards;
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ message: "boards must be a non-empty array" });
    }
    if (items.length > MAX_IMPORT) {
      return res
        .status(400)
        .json({ message: `too many boards: ${items.length}; at most ${MAX_IMPORT}` });
    }
    const defaults = Array.isArray(body) ? {} : body;
    const auto = defaults.auto_difficulty !== false;
    let autoTagged = 0;
    const prepared = [];
    for (const [i, item] of items.entries()) {
      const wrapped = item && typeof item === "object" && item.board && typeof item.board === "object";
      const payload = wrapped ? item.board : item;
      const { board, problems } = normalizeBankBoard(payload);
      if (!board) {
        return res.status(400).json({ message: `boards[${i}]: ${problems.join("; ")}` });
      }
      const meta = wrapped ? item : {};
      const given = meta.difficulty ?? payload?.difficulty ?? defaults.difficulty ?? null;
      const tag = auto ? classifyBoard(board)?.tag : null;
      if (tag) autoTagged += 1;
      const difficulty = tag ?? given;
      const seed = Number(meta.seed ?? payload?.seed);
      prepared.push({
        board,
        fields: {
          name: meta.name ? String(meta.name) : null,
          difficulty: difficulty ? String(difficulty).slice(0, 32) : null,
          seed: Number.isInteger(seed) ? seed : null,
          source: "import",
          note: meta.note ?? defaults.note ?? null,
        },
      });
    }
    const created = [];
    for (const { board, fields } of prepared) {
      const row = await storeBoard(board, fields);
      const { board: _omit, ...listed } = row.toJSON();
      created.push(listed);
    }
    return res.status(201).json({
      message: `Imported ${created.length} board(s)`,
      created_count: created.length,
      auto_tagged: autoTagged,
      unclassified: auto ? created.length - autoTagged : null,
      created,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** PUT /bank/:id {name?, note?, difficulty?} -- labels only; the board is fixed. */
const updateBankItem = async (req, res) => {
  try {
    const row = await QuestionBank.findByPk(req.params.id);
    if (!row) return res.status(404).json({ message: "Bank board not found" });
    if (req.body?.board !== undefined) {
      return res.status(400).json({
        message: "A bank board is immutable. Import a new one and delete this one instead.",
      });
    }
    const fields = {};
    for (const key of ["name", "note", "difficulty"]) {
      if (req.body?.[key] === undefined) continue;
      const v = req.body[key];
      fields[key] = v === null || v === "" ? null : String(v).slice(0, key === "difficulty" ? 32 : 10000);
    }
    await row.update(fields);
    const { board: _omit, ...listed } = row.toJSON();
    return res.status(200).json(listed);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** DELETE /bank/:id. Questions already cut from it are unaffected. */
const removeBankItem = async (req, res) => {
  try {
    const count = await QuestionBank.destroy({ where: { id: req.params.id } });
    if (!count) return res.status(404).json({ message: "Bank board not found" });
    return res.sendStatus(200);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** POST /bank/bulk-delete {ids: number[]} */
const bulkDeleteBank = async (req, res) => {
  try {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ message: "ids is required" });
    }
    const deleted = await QuestionBank.destroy({ where: { id: ids } });
    return res
      .status(200)
      .json({ message: `Deleted ${deleted} board(s)`, deleted_count: deleted });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * Pick boards for a batch of questions.
 *
 * Explicit `bankIds` are taken in the order given (each must exist). Otherwise
 * `count` boards of `difficulty`, UNUSED first, oldest first -- a bank is
 * consumed in the order it was filled, so a reserve generated last is touched
 * last. Never the same board twice in one batch.
 *
 * @returns {Promise<{rows?: QuestionBank[], error?: string}>}
 */
const pickBankBoards = async ({ bankIds, difficulty, count }) => {
  if (Array.isArray(bankIds) && bankIds.length) {
    const ids = bankIds.map(Number);
    if (new Set(ids).size !== ids.length) {
      return { error: "bank_ids lists the same board twice" };
    }
    const rows = await QuestionBank.findAll({ where: { id: ids } });
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) return { error: `bank board(s) not found: ${missing.join(", ")}` };
    return { rows: ids.map((id) => byId.get(id)) };
  }
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) {
    return { error: "give bank_ids, or a count (and optionally a difficulty)" };
  }
  const where = {};
  if (difficulty) where.difficulty = String(difficulty);
  const rows = await QuestionBank.findAll({
    where,
    order: [
      ["used_count", "ASC"],
      ["createdAt", "ASC"],
      ["id", "ASC"],
    ],
    limit: n,
  });
  if (rows.length < n) {
    return {
      error:
        `the bank holds only ${rows.length} board(s)` +
        (difficulty ? ` at difficulty "${difficulty}"` : "") +
        `, ${n} requested -- generate more first`,
    };
  }
  return { rows };
};

/**
 * Record that questions were created from these boards. Best-effort: the
 * questions exist already, so a failure here is logged, never surfaced as a
 * failed create.
 *
 * @param {Array<{bankId, questionId}>} uses
 */
const markBankUsed = async (uses) => {
  for (const { bankId, questionId } of uses) {
    try {
      await QuestionBank.increment("used_count", { by: 1, where: { id: bankId } });
      await QuestionBank.update(
        { last_used_at_sec: nowSec(), last_used_question_id: String(questionId) },
        { where: { id: bankId } },
      );
    } catch (error) {
      console.warn(`bank ${bankId}: could not record use (ignored):`, error.message);
    }
  }
};

/** Counts per difficulty, for the page header: {difficulty: {total, unused}}. */
const bankStats = async (req, res) => {
  try {
    const rows = await QuestionBank.findAll({ attributes: ["difficulty", "used_count"] });
    const stats = {};
    for (const row of rows) {
      const key = row.difficulty || "other";
      stats[key] = stats[key] || { total: 0, unused: 0 };
      stats[key].total += 1;
      if (!row.used_count) stats[key].unused += 1;
    }
    return res.status(200).json(stats);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * POST /bank/reclassify -- re-tag every stored board against the organiser's
 * table (lib/difficultyProfiles.js). A board that fits a column gets that
 * column's tag; one that fits none keeps its label. Labels only: boards and
 * usage counts are untouched.
 */
const reclassifyBank = async (req, res) => {
  try {
    const rows = await QuestionBank.findAll();
    let updated = 0;
    let unchanged = 0;
    let unclassified = 0;
    for (const row of rows) {
      let board = null;
      try {
        board = JSON.parse(row.board || "null");
      } catch {
        board = null;
      }
      const tag = board ? classifyBoard(board)?.tag : null;
      if (!tag) {
        unclassified += 1;
        continue;
      }
      if (row.difficulty === tag) {
        unchanged += 1;
        continue;
      }
      await row.update({ difficulty: tag });
      updated += 1;
    }
    return res.status(200).json({ total: rows.length, updated, unchanged, unclassified, tags: DIFFICULTY_TAGS });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

module.exports = {
  DIFFICULTIES,
  reclassifyBank,
  MAX_GENERATE,
  bankStats,
  bulkDeleteBank,
  generateBank,
  getBankItem,
  importBank,
  listBank,
  markBankUsed,
  parseBoard,
  pickBankBoards,
  removeBankItem,
  updateBankItem,
};
