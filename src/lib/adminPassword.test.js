/**
 * Tests for the bootstrap admin's password override, lib/adminPassword.js.
 *
 * Run with:  node src/lib/adminPassword.test.js
 */

const assert = require("assert");
const { KEY, checkBootstrapPassword, setBootstrapPassword } = require("./adminPassword");

const memoryStore = () => {
  const data = new Map();
  return { data, get: async (k) => data.get(k) ?? null, set: async (k, v) => data.set(k, v) };
};

(async () => {
  let passed = 0;
  const store = memoryStore();
  const env = { envPassword: "env-secret", store };

  // No override: only the environment password.
  assert.strictEqual(await checkBootstrapPassword("env-secret", env), true);
  assert.strictEqual(await checkBootstrapPassword("wrong", env), false);
  assert.strictEqual(await checkBootstrapPassword("", env), false);
  assert.strictEqual(await checkBootstrapPassword(undefined, env), false);
  passed += 1;

  // Changed in the UI: the new one works, the environment one no longer does.
  await setBootstrapPassword("new-password-1", env);
  const stored = JSON.parse(store.data.get(KEY));
  assert.ok(stored.hash && stored.env_hash && stored.changed_at_sec);
  assert.ok(!store.data.get(KEY).includes("new-password-1"), "plaintext must not be stored");
  assert.ok(!store.data.get(KEY).includes("env-secret"), "plaintext must not be stored");
  assert.strictEqual(await checkBootstrapPassword("new-password-1", env), true);
  assert.strictEqual(await checkBootstrapPassword("env-secret", env), false);
  passed += 1;

  // Changed again.
  await setBootstrapPassword("new-password-2", env);
  assert.strictEqual(await checkBootstrapPassword("new-password-2", env), true);
  assert.strictEqual(await checkBootstrapPassword("new-password-1", env), false);
  passed += 1;

  // Someone edits .env: the environment password wins again (the way back in).
  const edited = { envPassword: "env-secret-2", store };
  assert.strictEqual(await checkBootstrapPassword("env-secret-2", edited), true);
  assert.strictEqual(await checkBootstrapPassword("new-password-2", edited), false);
  passed += 1;

  // No bootstrap admin configured: nothing signs in.
  assert.strictEqual(await checkBootstrapPassword("x", { envPassword: "", store }), false);
  await assert.rejects(() => setBootstrapPassword("x", { envPassword: "", store }));
  passed += 1;

  // A corrupt stored value is ignored rather than locking the admin out.
  store.data.set(KEY, "{not json");
  assert.strictEqual(await checkBootstrapPassword("env-secret", env), true);
  passed += 1;

  console.log(`adminPassword.test.js: ${passed} passed`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
