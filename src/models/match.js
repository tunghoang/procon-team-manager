const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

class Match extends Model {}

Match.init(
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
    start_time: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    end_time: {
      type: DataTypes.DATE,
      defaultValue: DataTypes.NOW,
    },
    is_active: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    // Scheduled opening: when set (epoch SECONDS, like question.auto_reset_at_sec
    // -- DATETIME had a timezone skew), lib/autoActivate.js turns the match
    // active at that time and unlocks its games on the engine. Cleared once
    // the match is active.
    activate_at_sec: {
      type: DataTypes.BIGINT,
      allowNull: true,
      defaultValue: null,
    },
    // Practice match: each team plays its own isolated, self-paced game
    // (the game service creates one solo game per team).
    is_practice: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    // Competitive practice (only meaningful with is_practice): a submitted day
    // is final -- teams can't reset or re-submit an earlier day, and compete on
    // a shared leaderboard. Plain self-paced practice leaves this false.
    no_reset: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    // Owning group (models/group.js) when a group manager set the match up.
    // Such a match is visible to that group and the superadmin only, and only
    // that group's members can be rostered on it. NULL = an organiser match.
    group_id: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    // The draw pool ("A", "B", ...) this match was created for by
    // POST /round/:id/draw/matches. NULL = not a pool match. The round
    // standings group a pool match's questions under this label.
    pool: {
      type: DataTypes.STRING(16),
      allowNull: true,
    },
  },
  {
    sequelize,
    modelName: "Match",
    tableName: "match",
    indexes: [{ unique: true, fields: ["name", "round_id"] }],
    //  uniqueKeys: {
    //    Items_unique: {
    //      fields: ["name", "round_id"],
    //    },
    //  },
  },
);

module.exports = Match;
