const { Match, Question, Round, RoundPool, Team, Group, sequelize } = require("../models");
const { isPlayerAccount } = require("../lib/scope");
const {
  FIXED_SCHOOL_PAIRS,
  drawPools,
  pairViolations,
  pairsForJson,
  randomSeed,
  resolvePairs,
  schoolClashes,
  schoolRuleOf,
  validatePools,
} = require("../lib/draw");

/**
 * Is `round` the first round of its tournament (the lowest id)? The fixed
 * school pairs only govern that round's draw -- the group stage; later rounds
 * are filled from the standings ("Xếp theo kết quả" in the UI). A round with no
 * tournament counts as a first round.
 */
const isFirstRound = async (round) => {
  if (round.tournament_id === null || round.tournament_id === undefined) return true;
  const first = await Round.findOne({
    where: { tournament_id: round.tournament_id },
    order: [["id", "ASC"]],
    attributes: ["id"],
  });
  return !first || Number(first.id) === Number(round.id);
};

/**
 * The fixed school pairs (lib/draw.js FIXED_SCHOOL_PAIRS) for these teams, in
 * the first round of a tournament only; [] anywhere else.
 */
const pairsFor = async (round, teams) =>
  (await isFirstRound(round))
    ? resolvePairs(
        FIXED_SCHOOL_PAIRS,
        teams.map((t) => ({ group_id: t.group_id, school_name: t.group?.name ?? null })),
      )
    : [];

/**
 * Where each team of a layout filled from the standings came from
 * ({team_id: {round, round_name, pool, rank}}), kept with the draw so the
 * dialog can show it again. Anything else is dropped.
 */
const cleanSources = (sources) => {
  if (!sources || typeof sources !== "object" || Array.isArray(sources)) return null;
  const out = {};
  for (const [teamId, src] of Object.entries(sources).slice(0, 500)) {
    if (!/^\d+$/.test(teamId) || !src || typeof src !== "object") continue;
    const rank = Number(src.rank);
    const round = Number(src.round);
    if (!Number.isInteger(rank) || !Number.isInteger(round)) continue;
    out[teamId] = {
      round,
      round_name: String(src.round_name ?? "").slice(0, 120),
      pool: String(src.pool ?? "").slice(0, 16),
      rank,
    };
  }
  return out;
};

/**
 * The draw of a round ("bốc thăm chia bảng"), superadmin only (mounted behind
 * requireAdmin with the rest of the round structure).
 *
 *   POST   /round/:id/draw/preview   draw (nothing stored) -- may be repeated
 *   PUT    /round/:id/draw           store a layout (the drawn one, possibly
 *                                    hand-edited)
 *   GET    /round/:id/draw           the stored layout
 *   DELETE /round/:id/draw           forget it (matches are left alone)
 *   POST   /round/:id/draw/matches   one match per pool, rostered from the draw
 *
 * The rules of the draw are in lib/draw.js. The round standings read the stored
 * layout (controllers/hexudonSummary.js) to split their tables by pool.
 */

const TEAM_ATTRIBUTES = ["id", "name", "account", "is_admin", "group_id", "group_role"];

const parseMeta = (round) => {
  if (!round?.draw_meta) return null;
  try {
    return JSON.parse(round.draw_meta);
  } catch {
    return null;
  }
};

/**
 * Load the teams named by `teamIds`, refusing unknown ids and staff accounts
 * (a staff account can never be rostered, so it cannot be drawn either).
 *
 * @returns {Promise<{teams?: Team[], error?: string, status?: number}>}
 */
const loadPlayers = async (teamIds) => {
  const ids = [...new Set((teamIds || []).map(Number))];
  if (!ids.length || ids.some((id) => !Number.isInteger(id))) {
    return { error: "team_ids must be a non-empty list of team ids", status: 400 };
  }
  const teams = await Team.findAll({
    where: { id: ids },
    attributes: TEAM_ATTRIBUTES,
    include: [{ model: Group, as: "group", attributes: ["id", "name"] }],
  });
  const found = new Set(teams.map((t) => Number(t.id)));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    return { error: `Team(s) not found: ${missing.join(", ")}`, status: 404 };
  }
  const staff = teams.filter((t) => !isPlayerAccount(t));
  if (staff.length) {
    return {
      error: `Staff accounts cannot be drawn: ${staff.map((t) => t.name).join(", ")}`,
      status: 400,
    };
  }
  return { teams };
};

/** The stored layout of a round, with team names and schools filled in. */
const readDraw = async (round) => {
  const rows = await RoundPool.findAll({
    where: { round_id: round.id },
    include: [
      {
        model: Team,
        as: "team",
        attributes: ["id", "name", "account", "group_id"],
        include: [{ model: Group, as: "group", attributes: ["id", "name"] }],
      },
    ],
    order: [
      ["pool", "ASC"],
      ["slot", "ASC"],
    ],
  });
  const pools = new Map();
  for (const row of rows) {
    if (!pools.has(row.pool)) pools.set(row.pool, { pool: row.pool, teams: [] });
    pools.get(row.pool).teams.push({
      id: row.team_id,
      name: row.team?.name ?? `#${row.team_id}`,
      account: row.team?.account ?? null,
      group_id: row.team?.group_id ?? null,
      group_name: row.team?.group?.name ?? null,
      seeded: !!row.seeded,
      slot: row.slot,
    });
  }
  const matches = await Match.findAll({
    where: { round_id: round.id },
    attributes: ["id", "name", "pool"],
  });
  return {
    round_id: round.id,
    round_name: round.name,
    meta: parseMeta(round),
    pools: [...pools.values()].sort(
      (a, b) => a.pool.length - b.pool.length || a.pool.localeCompare(b.pool),
    ),
    // The round's matches that were created for a pool, so the UI can say
    // which pools already have one.
    pool_matches: matches
      .filter((m) => m.pool)
      .map((m) => ({ id: m.id, name: m.name, pool: m.pool })),
  };
};

const findRound = (id) => Round.findByPk(id);

/** GET /round/:id/draw */
const getDraw = async (req, res) => {
  try {
    const round = await findRound(req.params.id);
    if (!round) return res.status(404).json({ message: "Round not found" });
    return res.status(200).json(await readDraw(round));
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * POST /round/:id/draw/preview
 *   {team_ids, pool_count, seed?, seeded_team_ids?,
 *    school_rule? = "spread" ("ignore" | "spread" | "separate")}
 * -> {seed, pool_count, school_rule, spread_schools, seeded_team_ids,
 *     school_pairs, pools, order}
 *
 * `spread_schools` (boolean) is the older form of the school rule and is still
 * accepted when `school_rule` is absent. "separate" is the hard rule (no two
 * teams of one school in a pool); it answers 400 naming the schools that have
 * more teams than there are pools. The fixed school pairs (FIXED_SCHOOL_PAIRS,
 * not settable by the client) are hard too: "together" schools always share
 * their pools, "apart" schools never meet; impossible pairs answer 400. The
 * pairs applied are echoed as `school_pairs` (school = group id). They only
 * apply in the FIRST round of the tournament (isFirstRound); later rounds draw
 * without them.
 *
 * Stores nothing: the admin looks, re-draws if needed, then PUTs the result.
 */
const previewDraw = async (req, res) => {
  try {
    const round = await findRound(req.params.id);
    if (!round) return res.status(404).json({ message: "Round not found" });
    const body = req.body || {};
    const loaded = await loadPlayers(body.team_ids);
    if (loaded.error) return res.status(loaded.status).json({ message: loaded.error });

    const seed =
      body.seed === undefined || body.seed === null || body.seed === ""
        ? randomSeed()
        : Number(body.seed);
    if (!Number.isInteger(seed)) {
      return res.status(400).json({ message: "seed must be an integer" });
    }
    const drawn = new Set(loaded.teams.map((t) => String(t.id)));
    const seededIds = (body.seeded_team_ids || []).map(String);
    const strayed = seededIds.filter((id) => !drawn.has(id));
    if (strayed.length) {
      return res.status(400).json({
        message: `Seeded team(s) not among the teams drawn: ${strayed.join(", ")}`,
      });
    }
    const schoolRule = schoolRuleOf(body);
    if (!schoolRule) {
      return res
        .status(400)
        .json({ message: "school_rule must be one of ignore, spread, separate" });
    }
    const pairs = await pairsFor(round, loaded.teams);
    let result;
    try {
      result = drawPools({
        teams: loaded.teams.map((t) => ({
          id: t.id,
          group_id: t.group_id,
          school_name: t.group?.name ?? null,
        })),
        poolCount: Number(body.pool_count),
        seed,
        seededIds,
        schoolRule,
        schoolPairs: pairs,
      });
    } catch (error) {
      return res.status(400).json({
        message: error.message,
        ...(error.schools ? { schools: error.schools } : {}),
      });
    }
    return res.status(200).json({
      seed,
      pool_count: Number(body.pool_count),
      school_rule: schoolRule,
      spread_schools: schoolRule !== "ignore",
      seeded_team_ids: seededIds.map(Number),
      school_pairs: pairsForJson(pairs),
      pools: result.pools.map((p) => ({
        pool: p.pool,
        team_ids: p.team_ids.map(Number),
        seeded_ids: p.seeded_ids.map(Number),
      })),
      order: result.order.map((o) => ({ ...o, team_id: Number(o.team_id) })),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * PUT /round/:id/draw {pools: [{pool, team_ids, seeded_ids?}], meta?}
 *
 * Replaces the round's whole layout in one transaction. `meta` is whatever
 * the preview returned (seed and settings) and is stored as the record of how
 * the draw was made; a hand edit after the draw is flagged `edited: true` by
 * the UI. A layout drawn under `school_rule: "separate"` is refused (400) if a
 * hand edit put two teams of one school in a pool -- the rule is a guarantee,
 * so it is checked on what is stored, not only on what was drawn. The same goes
 * for the fixed school pairs (resolved again from the layout's teams; the
 * client's meta.school_pairs is ignored): a layout breaking one is refused (400).
 */
const saveDraw = async (req, res) => {
  try {
    const round = await findRound(req.params.id);
    if (!round) return res.status(404).json({ message: "Round not found" });
    const pools = req.body?.pools;
    const problem = validatePools(pools);
    if (problem) return res.status(400).json({ message: problem });

    const allIds = pools.flatMap((p) => p.team_ids.map(Number));
    const loaded = await loadPlayers(allIds);
    if (loaded.error) return res.status(loaded.status).json({ message: loaded.error });

    const meta = req.body?.meta && typeof req.body.meta === "object" ? req.body.meta : {};
    const schoolRule = schoolRuleOf(meta);
    if (!schoolRule) {
      return res
        .status(400)
        .json({ message: "meta.school_rule must be one of ignore, spread, separate" });
    }
    const pairs = await pairsFor(round, loaded.teams);
    if (pairs.length) {
      const schoolName = new Map(
        loaded.teams.filter((t) => t.group).map((t) => [String(t.group_id), t.group.name]),
      );
      const name = (school) => schoolName.get(school) || `school #${school}`;
      const violations = pairViolations(
        pools,
        new Map(loaded.teams.map((t) => [String(t.id), t.group_id])),
        pairs,
      );
      if (violations.length) {
        const list = violations
          .map((v) =>
            v.rule === "apart"
              ? `pool ${v.pool}: ${name(v.a)} and ${name(v.b)} must not meet`
              : `pool ${v.pool}: ${name(v.a === v.missing ? v.b : v.a)} without ${name(v.missing)}`,
          )
          .join("; ");
        return res.status(400).json({
          message: `The layout breaks the draw's school pairs -- ${list}. Move teams first.`,
          violations: violations.map((v) => ({
            pool: v.pool,
            ...pairsForJson([v])[0],
            ...(v.missing ? { missing: pairsForJson([{ a: v.missing, b: "" }])[0].a } : {}),
          })),
        });
      }
    }
    if (schoolRule === "separate") {
      const byId = new Map(loaded.teams.map((t) => [String(t.id), t]));
      const clashes = schoolClashes(
        pools,
        new Map(loaded.teams.map((t) => [String(t.id), t.group_id])),
      );
      if (clashes.length) {
        const list = clashes
          .map((c) => {
            const teams = c.team_ids.map((id) => byId.get(String(id)));
            const school = teams[0]?.group?.name || `school #${c.school}`;
            return `pool ${c.pool}: ${teams.map((t) => t?.name).join(", ")} (${school})`;
          })
          .join("; ");
        return res.status(400).json({
          message:
            `This draw keeps schools in separate pools, but the layout puts ` +
            `teams of one school together -- ${list}. Move them apart first.`,
          clashes,
        });
      }
    }
    const record = {
      seed: Number.isInteger(Number(meta.seed)) ? Number(meta.seed) : null,
      pool_count: pools.length,
      school_rule: schoolRule,
      spread_schools: schoolRule !== "ignore",
      seeded_team_ids: Array.isArray(meta.seeded_team_ids)
        ? meta.seeded_team_ids.map(Number)
        : [],
      school_pairs: pairsForJson(pairs),
      // "advance": filled from the standings of earlier rounds (the UI's
      // "Xếp theo kết quả"), with each team's source; "draw" otherwise.
      mode: meta.mode === "advance" ? "advance" : "draw",
      ...(meta.mode === "advance"
        ? { format: String(meta.format ?? "").slice(0, 64) || null, sources: cleanSources(meta.sources) }
        : {}),
      edited: !!meta.edited,
      drawn_at_sec: Math.floor(Date.now() / 1000),
      drawn_by: req.auth?.id ?? null,
    };

    const transaction = await sequelize.transaction();
    try {
      await RoundPool.destroy({ where: { round_id: round.id }, transaction });
      const rows = [];
      for (const p of pools) {
        const label = String(p.pool).trim().toUpperCase();
        const seeded = new Set((p.seeded_ids || []).map(String));
        p.team_ids.forEach((teamId, slot) => {
          rows.push({
            round_id: round.id,
            team_id: Number(teamId),
            pool: label,
            slot,
            seeded: seeded.has(String(teamId)),
          });
        });
      }
      await RoundPool.bulkCreate(rows, { transaction });
      await round.update({ draw_meta: JSON.stringify(record) }, { transaction });
      await transaction.commit();
    } catch (error) {
      if (!transaction.finished) {
        try {
          await transaction.rollback();
        } catch {
          /* already finished */
        }
      }
      return res.status(500).json({ message: error.message });
    }
    return res.status(200).json(await readDraw(round));
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** DELETE /round/:id/draw -- the pool matches (if any) are not touched. */
const deleteDraw = async (req, res) => {
  try {
    const round = await findRound(req.params.id);
    if (!round) return res.status(404).json({ message: "Round not found" });
    await RoundPool.destroy({ where: { round_id: round.id } });
    await round.update({ draw_meta: null });
    return res.sendStatus(200);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * POST /round/:id/draw/matches
 *   {name_template? = "Bảng {pool}", start_time?, end_time?, is_practice?, no_reset?}
 *
 * One match per pool in this round, tagged `match.pool` and rostered with that
 * pool's teams:
 *   - no match for the pool yet -> created (an organiser match: no group);
 *   - a pool match exists but has NO question yet -> its roster is set to the
 *     pool exactly (no engine game exists, so nothing has to be synced);
 *   - a pool match with questions -> left alone and reported, because its
 *     games' rosters were frozen at /game/init (use the Teams dialog, which
 *     syncs the engine, to change it).
 */
const createPoolMatches = async (req, res) => {
  try {
    const round = await findRound(req.params.id);
    if (!round) return res.status(404).json({ message: "Round not found" });
    const draw = await readDraw(round);
    if (!draw.pools.length) {
      return res.status(400).json({ message: "This round has no saved draw yet" });
    }
    const template = String(req.body?.name_template || "Bảng {pool}");
    if (!template.includes("{pool}")) {
      return res.status(400).json({ message: "name_template must contain {pool}" });
    }
    const isPractice = !!req.body?.is_practice;
    const noReset = isPractice && !!req.body?.no_reset;
    const startTime = req.body?.start_time ? new Date(req.body.start_time) : undefined;
    const endTime = req.body?.end_time ? new Date(req.body.end_time) : undefined;

    const existing = await Match.findAll({
      where: { round_id: round.id },
      include: [
        { model: Team, as: "teams", attributes: ["id"], through: { attributes: [] } },
        { model: Question, as: "questions", attributes: ["id"] },
      ],
    });
    const byPool = new Map(existing.filter((m) => m.pool).map((m) => [m.pool, m]));
    const byName = new Map(existing.map((m) => [m.name, m]));

    const created = [];
    const synced = [];
    const untouched = [];
    const refused = [];
    for (const pool of draw.pools) {
      const teamIds = pool.teams.map((t) => Number(t.id));
      const match = byPool.get(pool.pool);
      if (match) {
        if ((match.questions || []).length) {
          untouched.push({
            pool: pool.pool,
            match_id: match.id,
            name: match.name,
            reason: "the match already has questions; its roster was left as is",
          });
          continue;
        }
        await match.setTeams(teamIds);
        synced.push({ pool: pool.pool, match_id: match.id, name: match.name, teams: teamIds.length });
        continue;
      }
      const name = template.split("{pool}").join(pool.pool);
      if (byName.has(name)) {
        refused.push({
          pool: pool.pool,
          name,
          reason: "a match with this name already exists in the round (and is not a pool match)",
        });
        continue;
      }
      const row = await Match.create({
        name,
        round_id: round.id,
        pool: pool.pool,
        group_id: null,
        is_practice: isPractice,
        no_reset: noReset,
        ...(startTime && !Number.isNaN(startTime.getTime()) ? { start_time: startTime } : {}),
        ...(endTime && !Number.isNaN(endTime.getTime()) ? { end_time: endTime } : {}),
      });
      await row.setTeams(teamIds);
      created.push({ pool: pool.pool, match_id: row.id, name, teams: teamIds.length });
    }
    return res.status(refused.length ? 207 : 200).json({
      message:
        `${created.length} match(es) created, ${synced.length} re-rostered, ` +
        `${untouched.length} left as is, ${refused.length} refused`,
      created,
      synced,
      untouched,
      refused,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

module.exports = {
  createPoolMatches,
  deleteDraw,
  getDraw,
  previewDraw,
  readDraw,
  saveDraw,
};
