const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

/**
 * Question bank: boards generated (or imported) AHEAD of the event, so that on
 * match day a question is created from a stored board instead of waiting on
 * the generator. See controllers/bank.js and lib/bank.js.
 *
 * A bank board is a /game/init body with the per-question parts left out:
 * no game_id, no startsAt, and ONE template team whose `agents` list is the
 * shared start layout (every team starts there -- the docs require an identical
 * layout). The question create path re-points `teams` at the match's roster
 * (controllers/question.js#applyMatchRoster), so the template's team id is
 * never used.
 *
 * The size/day/agent columns are copied out of the board when it is stored so
 * the list endpoint can show and filter them without parsing every board.
 */
class QuestionBank extends Model {}

QuestionBank.init(
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    // A free label ("easy #12", "final reserve"). Not unique.
    name: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    // "easy" | "medium" | "hard" | "very_hard" for a generated board; whatever
    // the importer said (or null) for an imported one.
    difficulty: {
      type: DataTypes.STRING(32),
      allowNull: true,
    },
    // The generator seed, so a board can be regenerated or reported. Null for
    // an imported board that did not carry one.
    seed: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    // "generate" | "import"
    source: {
      type: DataTypes.STRING(16),
      allowNull: false,
      defaultValue: "generate",
    },
    width: { type: DataTypes.INTEGER, allowNull: true },
    height: { type: DataTypes.INTEGER, allowNull: true },
    days: { type: DataTypes.INTEGER, allowNull: true },
    agents: { type: DataTypes.INTEGER, allowNull: true },
    spots: { type: DataTypes.INTEGER, allowNull: true },
    brands: { type: DataTypes.INTEGER, allowNull: true },
    // Sum of daySeconds + the agent-selection window: how long one game on
    // this board occupies the schedule. Used to chain start times.
    duration_seconds: { type: DataTypes.INTEGER, allowNull: true },
    // The board sets `allow_decorative_islands` (a "freestyle" map: some
    // non-Pond cells may be unreachable). Copied out like the columns above.
    freestyle: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    board: {
      type: DataTypes.TEXT("long"),
      allowNull: false,
    },
    note: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    // How many questions were created from this board. A used board is NOT
    // locked: reusing one is allowed, the UI just prefers unused boards.
    used_count: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    // Epoch seconds (see models/question.js#auto_reset_at_sec for why not a
    // DATETIME on this deployment).
    last_used_at_sec: {
      type: DataTypes.BIGINT,
      allowNull: true,
    },
    // The question id the board was last used for (a UUID; not a FK -- the
    // question may be deleted later and the bank row must survive it).
    last_used_question_id: {
      type: DataTypes.STRING(64),
      allowNull: true,
    },
  },
  {
    sequelize,
    modelName: "QuestionBank",
    tableName: "question_bank",
    indexes: [{ fields: ["difficulty"] }, { fields: ["used_count"] }],
  },
);

module.exports = QuestionBank;
