const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

/**
 * The roster of a round: teams added to a round directly, before (or without)
 * any match. One row per (round, team). A team in one of the round's matches
 * is in the round too; this table is what lets an organiser put teams into a
 * round first and then draw pools / create matches from them
 * (controllers/roundTeams.js).
 */
class RoundTeam extends Model {}

RoundTeam.init(
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },
  },
  {
    sequelize,
    modelName: "RoundTeam",
    tableName: "round_team",
    indexes: [{ unique: true, fields: ["round_id", "team_id"] }],
  },
);

module.exports = RoundTeam;
