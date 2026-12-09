/**
 * The bootstrap admin's password (account BOOTSTRAP_ADMIN_ACCOUNT, id 0).
 *
 * The bootstrap admin has no `team` row: it signs in with the password in the
 * environment (BOOTSTRAP_ADMIN_PASSWORD). Changing it in the UI stores a bcrypt
 * hash of the new password in `app_setting` ("bootstrap_admin_password"),
 * together with a bcrypt hash of the environment password it replaced.
 *
 * Which password works:
 *   - no stored override                    -> the environment password;
 *   - an override made under the CURRENT
 *     environment password                  -> the override only;
 *   - the environment password was changed
 *     since (someone edited .env)           -> the environment password again.
 * So editing BOOTSTRAP_ADMIN_PASSWORD in .env (and restarting) is always the
 * way back in when the UI password is lost -- no database surgery needed.
 *
 * `store` is injectable for the tests: {get(key) -> string|null, set(key, value)}.
 */
const { comparePassword, encryptPassword } = require("./encrypt");

const KEY = "bootstrap_admin_password";

const dbStore = () => {
  const AppSetting = require("../models/app_setting");
  return {
    get: async (key) => (await AppSetting.findByPk(key))?.value ?? null,
    set: async (key, value) => {
      await AppSetting.upsert({ key, value });
    },
  };
};

const readOverride = async (store) => {
  const raw = await store.get(KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && parsed.hash && parsed.env_hash ? parsed : null;
  } catch {
    return null;
  }
};

/** Is the stored override still tied to the current environment password? */
const activeOverride = async (store, envPassword) => {
  const override = await readOverride(store);
  if (!override) return null;
  return (await comparePassword(envPassword, override.env_hash)) ? override : null;
};

/**
 * @param {string} password  what the user typed
 * @param {{envPassword?: string, store?: object}} [opts]
 * @returns {Promise<boolean>}
 */
const checkBootstrapPassword = async (
  password,
  { envPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD, store = dbStore() } = {},
) => {
  if (!envPassword || typeof password !== "string" || !password) return false;
  const override = await activeOverride(store, envPassword);
  if (override) return comparePassword(password, override.hash);
  return password === envPassword;
};

/**
 * Store a new bootstrap admin password (the caller has already checked the
 * current one with checkBootstrapPassword).
 */
const setBootstrapPassword = async (
  password,
  { envPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD, store = dbStore(), now = Date.now() } = {},
) => {
  if (!envPassword) throw new Error("BOOTSTRAP_ADMIN_PASSWORD is not set");
  const value = JSON.stringify({
    hash: await encryptPassword(password),
    env_hash: await encryptPassword(envPassword),
    changed_at_sec: Math.floor(now / 1000),
  });
  await store.set(KEY, value);
};

module.exports = { KEY, checkBootstrapPassword, setBootstrapPassword };
