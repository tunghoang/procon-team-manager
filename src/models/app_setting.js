const { DataTypes, Model } = require("sequelize");
const sequelize = require("./dbInstance");

/**
 * Small key/value store for server-wide settings that must survive restarts
 * but have no table of their own. Values are opaque strings (usually JSON).
 *
 * Keys in use:
 *   "bootstrap_admin_password" -- the bootstrap admin's password once changed
 *     in the UI (lib/adminPassword.js).
 */
class AppSetting extends Model {}

AppSetting.init(
  {
    key: {
      type: DataTypes.STRING(64),
      primaryKey: true,
    },
    value: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
  },
  {
    sequelize,
    modelName: "AppSetting",
    tableName: "app_setting",
  },
);

module.exports = AppSetting;
