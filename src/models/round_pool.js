const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

/**
 * The draw ("bốc thăm chia bảng") of a round: which pool each team was drawn
 * into. One row per (round, team). See controllers/draw.js and lib/draw.js.
 *
 * Called a POOL in code (and "Bảng" / "Group" in the UI) because "group"
 * already means a school (models/group.js, team.group_id) in this codebase.
 *
 * The round standings use this to split the tables (lib/hexudonSummary.js
 * passes it through; procon-react utils/group-standings.js reads it), and a
 * match created for a pool carries the same label in `match.pool`.
 */
class RoundPool extends Model {}

RoundPool.init(
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    // "A", "B", ... (lib/draw.js#poolLabel)
    pool: {
      type: DataTypes.STRING(16),
      allowNull: false,
    },
    // Order inside the pool, i.e. the order the team was drawn in. Purely for
    // display: the standings rank by points, not by slot.
    slot: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    // Drawn as a seeded ("hạt giống") team.
    seeded: {
      type: DataTypes.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    },
  },
  {
    sequelize,
    modelName: "RoundPool",
    tableName: "round_pool",
    indexes: [{ unique: true, fields: ["round_id", "team_id"] }],
  },
);

module.exports = RoundPool;
