const mongoose = require('mongoose');

/**
 * One account-link grant per platform and user. Access and refresh tokens are
 * opaque random strings; only their HMAC hashes are stored here. A re-link
 * revokes the previous active row, so old assistant tokens stop working
 * immediately.
 */
const voiceAccountLinkSchema = new mongoose.Schema({
  platform: {
    type: String,
    enum: ['google', 'alexa'],
    required: true
  },
  clientId: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  agentUserId: { type: String, required: true },
  scope: { type: String, default: 'voice' },
  accessTokenHash: { type: String, required: true, select: false },
  accessTokenExpiresAt: { type: Date, required: true },
  refreshTokenHash: { type: String, required: true, select: false },
  refreshTokenExpiresAt: { type: Date, required: true },
  status: {
    type: String,
    enum: ['active', 'revoked'],
    default: 'active'
  },
  linkedAt: { type: Date, default: Date.now },
  lastUsedAt: { type: Date },
  revokedAt: { type: Date }
}, { timestamps: true });

voiceAccountLinkSchema.index({ accessTokenHash: 1 }, { unique: true });
voiceAccountLinkSchema.index({ refreshTokenHash: 1 }, { unique: true });
voiceAccountLinkSchema.index({ user: 1, platform: 1, status: 1 });
// Only one active link per platform/user. Revoked rows remain for audit.
voiceAccountLinkSchema.index(
  { platform: 1, user: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'active' },
    name: 'one_active_voice_link_per_platform_user'
  }
);

voiceAccountLinkSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.accessTokenHash;
    delete ret.refreshTokenHash;
    return ret;
  }
});

module.exports = mongoose.model('VoiceAccountLink', voiceAccountLinkSchema);
