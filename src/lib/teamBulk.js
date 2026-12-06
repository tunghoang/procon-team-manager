/**
 * Batch team creation (POST /team/bulk), the pure part: read the rows,
 * check them, and plan what to create. The controller only loads the existing
 * names/accounts/groups, hashes the passwords and writes the plan in one
 * transaction (controllers/team.js#bulkCreateTeams).
 *
 * All or nothing: every problem in the batch is reported at once, naming the
 * row, and nothing is created while any is left -- a half-created roster is
 * worse than none, because re-running the fixed batch would then clash with
 * its own first half.
 *
 * Names and accounts are compared case-insensitively and trimmed: the `team`
 * table's unique keys use MySQL's default case-insensitive collation, so
 * "UET 1" and "uet 1" would collide there anyway -- better to say so up front
 * than to fail on the INSERT.
 */
const crypto = require("crypto");

const MAX_BULK_TEAMS = 500;
const MAX_FIELD = 255;
const DEFAULT_PASSWORD_LENGTH = 10;
// No 0/O, 1/l/I: these passwords are printed and typed in by hand.
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const randomPassword = (length = DEFAULT_PASSWORD_LENGTH) => {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  }
  return out;
};

const key = (value) => String(value).trim().toLowerCase();

/**
 * Minimal RFC 4180 CSV: comma separated, double-quoted fields may hold commas,
 * quotes ("") and newlines. The first non-empty line is the header; columns
 * are matched by name (name, account, password, group, group_id, group_role),
 * unknown columns are ignored, blank lines skipped.
 *
 * @returns {{rows: object[], problems: string[]}}
 */
const parseTeamCsv = (text) => {
  const records = [];
  let field = "";
  let record = [];
  let quoted = false;
  const src = String(text ?? "").replace(/^﻿/, ""); // Excel's BOM
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"' && field === "") {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (quoted) return { rows: [], problems: ["CSV: unterminated quoted field"] };
  if (field !== "" || record.length) {
    record.push(field);
    records.push(record);
  }
  const nonEmpty = records.filter((r) => r.some((cell) => cell.trim() !== ""));
  if (!nonEmpty.length) return { rows: [], problems: ["CSV is empty"] };
  const header = nonEmpty[0].map((h) => h.trim().toLowerCase());
  if (!header.includes("name")) {
    return { rows: [], problems: ['CSV header must have a "name" column'] };
  }
  const known = ["name", "account", "password", "group", "group_id", "group_role"];
  const rows = nonEmpty.slice(1).map((r) => {
    const row = {};
    header.forEach((h, i) => {
      if (!known.includes(h)) return;
      const v = (r[i] ?? "").trim();
      if (v !== "") row[h] = v;
    });
    return row;
  });
  return { rows, problems: [] };
};

/**
 * Check a batch and plan it.
 *
 * @param {object}   input
 * @param {object[]} input.entries        [{name, account?, password?, group?, group_id?, group_role?}]
 * @param {object[]} input.existingTeams  [{name, account}] already in the table
 * @param {object[]} input.groups         [{id, name}] already in the table
 * @param {boolean}  input.createGroups   create a group named in `group` that does not exist
 * @param {number}   input.passwordLength length of a generated password (6..64)
 * @param {Function} input.makePassword   injectable for tests
 * @returns {{problems: string[], teams: object[], newGroups: string[]}}
 *   teams: [{row, name, account, password, generated, group_id, group_name, group_role}]
 *   -- `group_id` is null for a group still to be created (`group_name` set).
 */
const planBulkTeams = ({
  entries,
  existingTeams = [],
  groups = [],
  createGroups = false,
  passwordLength = DEFAULT_PASSWORD_LENGTH,
  makePassword = randomPassword,
}) => {
  const problems = [];
  if (!Array.isArray(entries) || !entries.length) {
    return { problems: ["teams must be a non-empty array (or send csv)"], teams: [], newGroups: [] };
  }
  if (entries.length > MAX_BULK_TEAMS) {
    return {
      problems: [`at most ${MAX_BULK_TEAMS} teams per call (got ${entries.length})`],
      teams: [],
      newGroups: [],
    };
  }
  const length = Number(passwordLength);
  if (!Number.isInteger(length) || length < 6 || length > 64) {
    return { problems: ["password_length must be an integer from 6 to 64"], teams: [], newGroups: [] };
  }

  const takenNames = new Set(existingTeams.map((t) => key(t.name)));
  const takenAccounts = new Set(existingTeams.map((t) => key(t.account)));
  const groupById = new Map(groups.map((g) => [Number(g.id), g]));
  const groupByName = new Map(groups.map((g) => [key(g.name), g]));
  const seenNames = new Map(); // key -> row
  const seenAccounts = new Map();
  const newGroups = new Map(); // key -> spelling of the first row that named it

  const teams = [];
  entries.forEach((entry, index) => {
    const row = index + 1;
    const where = `row ${row}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${where}: must be an object`);
      return;
    }
    const name = typeof entry.name === "string" || typeof entry.name === "number"
      ? String(entry.name).trim()
      : "";
    if (!name) {
      problems.push(`${where}: name is required`);
      return;
    }
    const label = `${where} ("${name}")`;
    const accountRaw = entry.account ?? name;
    const account = String(accountRaw).trim();
    if (!account) problems.push(`${label}: account is empty`);
    if (name.length > MAX_FIELD) problems.push(`${label}: name is longer than ${MAX_FIELD}`);
    if (account.length > MAX_FIELD) problems.push(`${label}: account is longer than ${MAX_FIELD}`);

    if (takenNames.has(key(name))) problems.push(`${label}: name is already taken`);
    else if (seenNames.has(key(name))) {
      problems.push(`${label}: name repeats row ${seenNames.get(key(name))}`);
    }
    if (!seenNames.has(key(name))) seenNames.set(key(name), row);
    if (account) {
      if (takenAccounts.has(key(account))) {
        problems.push(`${label}: account "${account}" is already taken`);
      } else if (seenAccounts.has(key(account))) {
        problems.push(`${label}: account "${account}" repeats row ${seenAccounts.get(key(account))}`);
      }
      if (!seenAccounts.has(key(account))) seenAccounts.set(key(account), row);
    }

    let password = entry.password == null ? "" : String(entry.password);
    let generated = false;
    if (password === "") {
      password = makePassword(length);
      generated = true;
    }

    // Group: by id, or by name (case-insensitive).
    let groupId = null;
    let groupName = null;
    const rawId = entry.group_id;
    const rawName = entry.group == null ? "" : String(entry.group).trim();
    if (rawId !== undefined && rawId !== null && rawId !== "") {
      const group = groupById.get(Number(rawId));
      if (!group) {
        problems.push(`${label}: group_id ${rawId} does not exist`);
      } else {
        groupId = group.id;
        groupName = group.name;
        if (rawName && key(rawName) !== key(group.name)) {
          problems.push(
            `${label}: group "${rawName}" does not match group_id ${rawId} ("${group.name}")`,
          );
        }
      }
    } else if (rawName) {
      const group = groupByName.get(key(rawName));
      if (group) {
        groupId = group.id;
        groupName = group.name;
      } else if (createGroups) {
        if (!newGroups.has(key(rawName))) newGroups.set(key(rawName), rawName);
        groupName = newGroups.get(key(rawName));
      } else {
        problems.push(
          `${label}: group "${rawName}" does not exist -- create it first or send create_groups: true`,
        );
      }
    }

    const role = entry.group_role == null || entry.group_role === "" ? "member" : String(entry.group_role);
    if (role !== "member" && role !== "manager") {
      problems.push(`${label}: group_role must be "member" or "manager"`);
    } else if (role === "manager" && !groupName) {
      problems.push(`${label}: a group manager needs a group`);
    }

    teams.push({
      row,
      name,
      account,
      password,
      generated,
      group_id: groupId,
      group_name: groupName,
      group_role: role === "manager" ? "manager" : "member",
    });
  });

  return { problems, teams, newGroups: [...newGroups.values()] };
};

const csvCell = (value) => {
  const s = value == null ? "" : String(value);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The credentials sheet handed back after a batch: one line per team. */
const credentialsCsv = (teams) =>
  [
    "name,account,password,group",
    ...teams.map((t) => [t.name, t.account, t.password, t.group_name ?? ""].map(csvCell).join(",")),
  ].join("\n");

module.exports = {
  DEFAULT_PASSWORD_LENGTH,
  MAX_BULK_TEAMS,
  PASSWORD_ALPHABET,
  credentialsCsv,
  parseTeamCsv,
  planBulkTeams,
  randomPassword,
};
