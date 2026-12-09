/**
 * Scheduled match opening: a match with `activate_at_sec` (epoch seconds) is
 * turned active when that time comes, and its games are unlocked on the engine
 * (lib/engineGames.js#setLockOnMatchGames) -- exactly what an organiser does by
 * hand with the active switch. Same shape as the auto-reset cron
 * (lib/autoReset.js): a 15 s tick, ticks never stack, and the claim is one
 * conditional UPDATE so two instances cannot both open (and log) a match.
 *
 * If the engine is unreachable the match is still active in the manager and
 * the failure is logged; the organiser can toggle the switch to re-sync.
 */
const { Op } = require("sequelize");
const { migrated, Match } = require("../models");
const { setLockOnMatchGames } = require("./engineGames");

const TICK_MS = Number(process.env.AUTO_ACTIVATE_TICK_MS || 15_000);

let running = false;

const runAutoActivateTick = async (nowSec = Math.floor(Date.now() / 1000)) => {
  if (running) return [];
  running = true;
  const opened = [];
  try {
    // The column is added by a boot migration (models/index.js).
    await migrated;
    const due = await Match.findAll({
      where: { is_active: false, activate_at_sec: { [Op.ne]: null, [Op.lte]: nowSec } },
      attributes: ["id", "name", "activate_at_sec"],
    });
    for (const match of due) {
      const [claimed] = await Match.update(
        { is_active: true, activate_at_sec: null },
        { where: { id: match.id, is_active: false, activate_at_sec: { [Op.lte]: nowSec } } },
      );
      if (!claimed) continue;
      const sync = await setLockOnMatchGames([match.id], false);
      const failed = sync.filter((row) => !row.ok);
      console.log(
        `auto-activate match ${match.id} (${match.name}): opened, ` +
          `${sync.length - failed.length}/${sync.length} game(s) unlocked`,
      );
      opened.push({ id: match.id, games: sync.length, failed: failed.length });
    }
  } catch (error) {
    console.error(`auto-activate tick failed: ${error.message}`);
  } finally {
    running = false;
  }
  return opened;
};

const startAutoActivateCron = () => {
  const timer = setInterval(runAutoActivateTick, TICK_MS);
  if (timer.unref) timer.unref();
  console.log(`auto-activate cron started (tick ${TICK_MS} ms)`);
  return timer;
};

module.exports = { runAutoActivateTick, startAutoActivateCron };
