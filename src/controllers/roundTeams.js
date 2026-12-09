const { Op } = require("sequelize");
const { Round, Match, Team, RoundTeam } = require("../models");
const { isPlayerAccount } = require("../lib/scope");

/**
 * A round's teams WITHOUT requiring a match first (SUPERADMIN, routes/round.js).
 *
 * A team is "in the round" when it is on the round's roster (round_team) or in
 * one of the round's matches. The roster is what lets an organiser put teams
 * into a fresh round, draw pools from them and only then create the matches.
 * Adding/removing here touches the roster only; the round-teams dialog also
 * updates the round's matches when there are any (api/match bulk endpoints).
 */

/** Positive integer ids from a body field, de-duplicated; null if malformed. */
const idList = (raw) => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 1000) return null;
  const ids = [...new Set(raw.map(Number))];
  return ids.every((n) => Number.isInteger(n) && n > 0) ? ids : null;
};

/** {roster: [ids], in_matches: [ids], team_ids: union} for a round. */
const roundTeamIds = async (roundId) => {
  const [rows, matches] = await Promise.all([
    RoundTeam.findAll({ where: { round_id: roundId }, attributes: ["team_id"], raw: true }),
    Match.findAll({
      where: { round_id: roundId },
      attributes: ["id"],
      include: [{ model: Team, as: "teams", attributes: ["id"], through: { attributes: [] } }],
    }),
  ]);
  const roster = rows.map((r) => Number(r.team_id));
  const inMatches = [...new Set(matches.flatMap((m) => (m.teams || []).map((t) => Number(t.id))))];
  const all = [...new Set([...roster, ...inMatches])];
  return { roster, in_matches: inMatches, team_ids: all };
};

const getRoundTeams = async (req, res) => {
  try {
    const round = await Round.findByPk(req.params.id, { attributes: ["id"] });
    if (!round) return res.status(404).json({ message: "Round not found" });
    return res.status(200).json(await roundTeamIds(round.id));
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** POST /round/:id/teams {team_ids} -- add player accounts to the roster. */
const addRoundTeams = async (req, res) => {
  try {
    const round = await Round.findByPk(req.params.id, { attributes: ["id"] });
    if (!round) return res.status(404).json({ message: "Round not found" });
    const ids = idList(req.body?.team_ids);
    if (!ids) return res.status(400).json({ message: "team_ids must be a non-empty list of team ids" });
    const teams = await Team.findAll({
      where: { id: { [Op.in]: ids } },
      attributes: ["id", "name", "is_admin", "group_role"],
      raw: true,
    });
    const found = new Set(teams.map((t) => Number(t.id)));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) return res.status(400).json({ message: `unknown team id(s): ${missing.join(", ")}` });
    // Staff never plays (same rule as rostering a match).
    const players = teams.filter(isPlayerAccount);
    const skipped = teams.filter((t) => !isPlayerAccount(t)).map((t) => t.name);
    await RoundTeam.bulkCreate(
      players.map((t) => ({ round_id: round.id, team_id: t.id })),
      { ignoreDuplicates: true },
    );
    return res.status(200).json({ ...(await roundTeamIds(round.id)), skipped_staff: skipped });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** DELETE /round/:id/teams {team_ids} -- take teams off the roster. */
const removeRoundTeams = async (req, res) => {
  try {
    const round = await Round.findByPk(req.params.id, { attributes: ["id"] });
    if (!round) return res.status(404).json({ message: "Round not found" });
    const ids = idList(req.body?.team_ids);
    if (!ids) return res.status(400).json({ message: "team_ids must be a non-empty list of team ids" });
    await RoundTeam.destroy({ where: { round_id: round.id, team_id: { [Op.in]: ids } } });
    return res.status(200).json(await roundTeamIds(round.id));
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

module.exports = { getRoundTeams, addRoundTeams, removeRoundTeams, roundTeamIds };
