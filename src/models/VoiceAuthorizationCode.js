const mongoose = require('mongoose');

/**
 * Single-use OAuth authorization code. Only the hash is stored; the plaintext
 * code exists only in the redirect to the assistant provider.
 */
const voiceAuthorizationCodeSchema = new mongoose.Schema({
  codeHash: { type: String, required: true, unique: true, select: false },
  platform: {
    type: String,
    enum: ['google', 'alexa'],
    required: true
  },
  clientId: { type: String, required: true },
  redirectUri: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  scope: { type: String, default: 'voice' },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date }
}, { timestamps: true });

voiceAuthorizationCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('VoiceAuthorizationCode', voiceAuthorizationCodeSchema);
