const jwt = require("jsonwebtoken");
const { Op } = require("sequelize");
const { Team, Match, Group, RoundTeam, sequelize } = require("../models");
const { comparePassword, encryptPassword } = require("../lib/encrypt");
const useController = require("../lib/useController");
const { getFilter } = require("../lib/common");
const { isSuperAdmin, isManager, managerGroupId } = require("../lib/scope");
const { groupMoveConflict } = require("../lib/groupRoster");
const { checkBootstrapPassword, setBootstrapPassword } = require("../lib/adminPassword");
const {
  DEFAULT_PASSWORD_LENGTH,
  credentialsCsv,
  parseTeamCsv,
  planBulkTeams,
} = require("../lib/teamBulk");
const { get, update, create, remove } = useController(Team);

// How long a sign-in token lives (every account, the bootstrap admin too).
const TOKEN_TTL = "7d";

const filterField = {
  match_id: {
    field: "id",
    op: "like",
  },
  eq_id: {
    field: "id",
    op: "eq",
  },
  match_name: {
    field: "name",
    op: "like",
  },
  match_account: {
    field: "account",
    op: "like",
  },
  match_is_admin: {
    field: "is_admin",
    op: "like",
  },
  eq_group_id: {
    field: "group_id",
    op: "eq",
  },
};

const GROUP_INCLUDE = { model: Group, as: "group", attributes: ["id", "name"] };

// The role fields in a token. Both are read by the game service too (a manager
// is an admin over its own group's games there), so they must travel together.
const tokenPayload = (team) => ({
  id: team.id,
  name: team.name,
  is_admin: !!team.is_admin,
  group_id: team.group_id ?? null,
  group_role: team.group_role || "member",
});
const ignore = ["password"];

const getTeams = async (req, res) => {
  try {
    // Superadmin: everyone. Group manager: its own group. Team: itself.
    if (isManager(req.auth)) req.query.eq_group_id = managerGroupId(req.auth);
    else if (!isSuperAdmin(req.auth)) req.query.eq_id = req.auth.id;

    const filter = getFilter(req.query, filterField);
    const { round_id } = req.query;

    // Build include with optional round_id filter
    const matchInclude = {
      model: Match,
      as: "Matches",
      attributes: ["id", "name"],
      through: { attributes: [] },
    };

    if (round_id) {
      matchInclude.where = { round_id };
      matchInclude.required = false; // Return all teams, but only include matches from this round
    }

    const data = await Team.findAndCountAll({
      where: filter,
      attributes: { exclude: ignore },
      include: [matchInclude, GROUP_INCLUDE],
      distinct: true, // Fix count when using include with many-to-many
    });

    // With a round: flag the teams in that round -- on its roster (added
    // without a match, controllers/roundTeams.js) or in one of its matches.
    if (round_id) {
      const roster = new Set(
        (await RoundTeam.findAll({ where: { round_id }, attributes: ["team_id"], raw: true }))
          .map((r) => Number(r.team_id)),
      );
      const rows = data.rows.map((t) => {
        const row = t.toJSON();
        row.in_roster = roster.has(Number(row.id));
        row.in_round = row.in_roster || (row.Matches || []).length > 0;
        return row;
      });
      return res.status(200).json({ count: data.count, data: rows });
    }

    return res.status(200).json({ count: data.count, data: data.rows });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const getTeam = async (req, res) => {
  // Own row always; a superadmin any row; a manager its own group's rows.
  if (req.params.id != req.auth.id && !isSuperAdmin(req.auth)) {
    const target = isManager(req.auth)
      ? await Team.findByPk(req.params.id, { attributes: ["id", "group_id"] })
      : null;
    if (!target || Number(target.group_id) !== managerGroupId(req.auth)) {
      // 403, not 405: the route and method are right, the caller is not.
      return res.status(403).json({ message: "Not allowed" });
    }
  }
  const include = [
    {
      model: Match,
      as: "Matches",
      attributes: ["id", "name"],
      through: { attributes: [] },
    },
    GROUP_INCLUDE,
  ];
  await get(req, res, ignore, include);
};

// group_id / group_role as the superadmin's form sends them: "" means none,
// and a role only makes sense inside a group.
const normalizeGroupFields = (body) => {
  if ("group_id" in body) {
    body.group_id =
      body.group_id === "" || body.group_id == null ? null : Number(body.group_id);
  }
  if ("group_role" in body) {
    body.group_role = body.group_role === "manager" ? "manager" : "member";
  }
  if (body.group_id === null) body.group_role = "member";
};

const updateTeam = async (req, res) => {
  try {
    normalizeGroupFields(req.body);
    if ("group_id" in req.body) {
      // Moving (or ungrouping) a team must not strand it on its old group's
      // match rosters -- the same invariant the group endpoints enforce
      // (lib/groupRoster.js). Read the CURRENT row for the group it leaves.
      const current = await Team.findByPk(req.params.id, {
        attributes: ["id", "name", "group_id"],
      });
      if (!current) return res.status(404).json({ message: "Team not found" });
      const conflict = await groupMoveConflict(current, req.body.group_id);
      if (conflict) {
        return res.status(conflict.status).json({ message: conflict.message });
      }
    }
    req.body.password =
      req.body.password && (await encryptPassword(req.body.password));
    await update(req, res);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const removeTeam = async (req, res) => {
  await remove(req, res);
};

const signin = async (req, res) => {
  const { account, password } = req.body;
  const bootstrapAccount = process.env.BOOTSTRAP_ADMIN_ACCOUNT;
  const bootstrapPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  // The bootstrap admin: the environment password, or the one it was changed
  // to in the UI (lib/adminPassword.js).
  if (
    bootstrapAccount &&
    bootstrapPassword &&
    account === bootstrapAccount &&
    (await checkBootstrapPassword(password).catch(() => false))
  ) {
    const token = jwt.sign(
      {
        id: 0,
        name: account,
        is_admin: true,
      },
      process.env.JWT_SECRET_KEY,
      {
        algorithm: "HS256",
        expiresIn: TOKEN_TTL,
      },
    );
    return res.status(200).json({
      id: 0,
      token,
    });
  }
  try {
    // Missing credentials take the same answer as wrong ones. (They also used
    // to reach Sequelize as `account: undefined` and bcrypt as `undefined`,
    // both of which throw -- a 500 on an empty form.)
    if (!account || !password) {
      return res.status(401).json({ message: "Invalid credentials" });
    }
    const team = await Team.findOne({
      where: { account },
    });
    // One answer for both "no such account" and "wrong password": 404
    // "Account not found" vs 400 "Account or password error" told an attacker
    // which account names are real, which is all a credential-stuffing list
    // needs. The UI shows whatever `message` says (procon-react
    // api/auth.js#apiSignIn), so no message key is being broken here.
    const isMatch =
      !!team && (await comparePassword(password, team.password));
    if (!isMatch) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const payload = tokenPayload(team);
    const token = jwt.sign(payload, process.env.JWT_SECRET_KEY, {
      algorithm: "HS256",
      expiresIn: TOKEN_TTL,
    });

    return res.status(200).json({
      id: team.id,
      is_admin: payload.is_admin,
      group_id: payload.group_id,
      group_role: payload.group_role,
      token,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const createTeam = async (req, res) => {
  try {
    const team = await Team.findOne({
      where: {
        [Op.or]: [{ account: req.body.account }, { name: req.body.name }],
      },
    });
    if (team)
      return res.status(400).json({ message: `Account has already existed` });

    req.body.password = await encryptPassword(req.body.password);
    if (!req.auth?.is_admin) req.body.is_admin = false;
    normalizeGroupFields(req.body);
    await create(req, res);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/** bcrypt is slow on purpose (~70 ms a hash); run a few at a time. */
const hashAll = async (passwords, width = 8) => {
  const out = new Array(passwords.length);
  for (let i = 0; i < passwords.length; i += width) {
    const chunk = passwords.slice(i, i + width);
    const hashed = await Promise.all(chunk.map((p) => encryptPassword(p)));
    hashed.forEach((h, j) => {
      out[i + j] = h;
    });
  }
  return out;
};

/**
 * POST /team/bulk -- create many team accounts at once (SUPERADMIN ONLY).
 *
 * Body: `teams: [{name, account?, password?, group?, group_id?, group_role?}]`
 * or `csv: "name,account,password,group
..."` (header row required; only
 * `name` is mandatory), plus `create_groups` (create a `group` name that does
 * not exist yet), `password_length` (generated passwords, default 10) and
 * `dry_run` (check only).
 *
 * `account` defaults to the name; a missing password is generated. Never an
 * admin. All or nothing (lib/teamBulk.js): 400 with every problem by row, or
 * 201 with the created teams, their passwords (the only time a generated one
 * is ever shown) and the same as a CSV sheet to hand out.
 */
const bulkCreateTeams = async (req, res) => {
  try {
    const body = req.body || {};
    let entries = body.teams;
    if (typeof body.csv === "string") {
      if (Array.isArray(body.teams)) {
        return res.status(400).json({ message: "send either teams or csv, not both" });
      }
      const parsed = parseTeamCsv(body.csv);
      if (parsed.problems.length) {
        return res.status(400).json({ message: parsed.problems[0], problems: parsed.problems });
      }
      entries = parsed.rows;
    }

    const [existingTeams, groups] = await Promise.all([
      Team.findAll({ attributes: ["name", "account"], raw: true }),
      Group.findAll({ attributes: ["id", "name"], raw: true }),
    ]);
    const plan = planBulkTeams({
      entries,
      existingTeams,
      groups,
      createGroups: body.create_groups === true,
      passwordLength: body.password_length ?? DEFAULT_PASSWORD_LENGTH,
    });
    if (plan.problems.length) {
      const head = plan.problems.slice(0, 5).join("; ");
      const more = plan.problems.length > 5 ? ` (+${plan.problems.length - 5} more)` : "";
      return res.status(400).json({
        message: `Nothing was created: ${head}${more}`,
        problems: plan.problems,
      });
    }

    if (body.dry_run === true) {
      return res.status(200).json({
        dry_run: true,
        count: plan.teams.length,
        groups_to_create: plan.newGroups,
        teams: plan.teams.map(({ password: _omit, ...rest }) => rest),
      });
    }

    const hashes = await hashAll(plan.teams.map((t) => t.password));
    const transaction = await sequelize.transaction();
    let created;
    let groupsCreated = [];
    try {
      const newIds = new Map();
      for (const name of plan.newGroups) {
        const group = await Group.create({ name, description: null }, { transaction });
        newIds.set(name.trim().toLowerCase(), group.id);
        groupsCreated.push({ id: group.id, name: group.name });
      }
      const rows = plan.teams.map((t, i) => ({
        name: t.name,
        account: t.account,
        password: hashes[i],
        is_admin: false,
        group_id: t.group_id ?? (t.group_name ? newIds.get(t.group_name.toLowerCase()) : null),
        group_role: t.group_role,
      }));
      await Team.bulkCreate(rows, { transaction });
      // Read the ids back by account rather than trusting bulkCreate's.
      const saved = await Team.findAll({
        where: { account: rows.map((r) => r.account) },
        attributes: ["id", "account", "group_id"],
        transaction,
      });
      await transaction.commit();
      const idByAccount = new Map(saved.map((t) => [t.account.toLowerCase(), t]));
      created = plan.teams.map((t) => {
        const row = idByAccount.get(t.account.toLowerCase());
        return {
          id: row?.id ?? null,
          name: t.name,
          account: t.account,
          password: t.password,
          generated_password: t.generated,
          group_id: row?.group_id ?? null,
          group_name: t.group_name,
          group_role: t.group_role,
        };
      });
    } catch (error) {
      await transaction.rollback();
      if (error.name === "SequelizeUniqueConstraintError") {
        // Someone created a clashing name/account between the check and now.
        return res.status(409).json({
          message: `Nothing was created: ${error.errors?.[0]?.message || "a name or account is already taken"}`,
        });
      }
      throw error;
    }

    return res.status(201).json({
      created: created.length,
      groups_created: groupsCreated,
      teams: created,
      csv: credentialsCsv(created),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/**
 * PUT /team/password  { current_password, password } -- change YOUR OWN password.
 *
 * The current password is required. Without it a token alone was enough to
 * change the password it authenticates -- so a token picked up anywhere (it
 * lives for seven days, and the same token administers the game service) could
 * be turned into permanent ownership of the account, locking the real team out
 * mid-contest. Proving the current password is what makes the token
 * insufficient.
 *
 * The bootstrap admin (id 0, no row) changes ITS password here too: the new one
 * is stored as an override of BOOTSTRAP_ADMIN_PASSWORD (lib/adminPassword.js),
 * and editing that variable in .env later brings the environment password back.
 */
const changePassword = async (req, res) => {
  try {
    const { current_password: currentPassword, password } = req.body || {};
    if (!password) {
      return res.status(400).json({ message: "password is required" });
    }
    if (!currentPassword) {
      return res.status(400).json({ message: "current_password is required" });
    }

    // The bootstrap admin is an env-var login with no row (see signin).
    if (Number(req.auth.id) === 0) {
      if (!process.env.BOOTSTRAP_ADMIN_PASSWORD) {
        return res.status(400).json({ message: "no bootstrap admin is configured" });
      }
      if (String(password).length < 8) {
        return res
          .status(400)
          .json({ message: "the admin password must be at least 8 characters" });
      }
      if (!(await checkBootstrapPassword(String(currentPassword)))) {
        return res.status(400).json({ message: "current_password is incorrect" });
      }
      await setBootstrapPassword(String(password));
      return res.status(200).json({ id: 0 });
    }

    const team = await Team.findByPk(req.auth.id);
    if (!team) return res.status(404).json({ message: "Team not found" });

    // Same comparison as signin.
    const isMatch = await comparePassword(currentPassword, team.password);
    if (!isMatch) {
      return res.status(400).json({ message: "current_password is incorrect" });
    }

    team.password = await encryptPassword(password);
    await team.save();

    return res.status(200).json({ id: team.id });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

module.exports = {
  signin,
  createTeam,
  bulkCreateTeams,
  getTeams,
  getTeam,
  updateTeam,
  removeTeam,
  changePassword,
};
