const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

class Round extends Model {}

Round.init(
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
    name: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    description: {
      type: DataTypes.TEXT,
    },
    // JSON: how the round's draw was made ({seed, pool_count, school_rule, spread_schools,
    // seeded_team_ids, drawn_at_sec}). NULL = never drawn. The draw itself is
    // in round_pool (models/round_pool.js).
    draw_meta: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
  },
  {
    sequelize,
    modelName: "Round",
    tableName: "round",
    uniqueKeys: {
      Items_unique: {
        fields: ["name", "tournament_id"],
      },
    },
  }
);

module.exports = Round;
