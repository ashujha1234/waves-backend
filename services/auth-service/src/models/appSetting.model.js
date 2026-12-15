import mongoose from 'mongoose';

/**
 * One row per console setting that was changed from its default (AD-2).
 * A key with no row = the default in config/settingsCatalog.js. The free-mail
 * blocklist is the row `freeMailDomains` (an array).
 */
const appSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    value: mongoose.Schema.Types.Mixed,
    updatedBy: String,
  },
  { timestamps: true }
);

export const AppSetting = mongoose.model('AppSetting', appSettingSchema);
