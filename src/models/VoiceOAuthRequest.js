const mongoose = require('mongoose');

/**
 * A pending OAuth authorize page. The random requestId binds the rendered
 * consent form to the exact client, redirect URI and state, so the form cannot
 * be tampered with and does not need a separate CSRF token.
 */
const voiceOAuthRequestSchema = new mongoose.Schema({
  requestId: { type: String, required: true, unique: true },
  platform: {
    type: String,
    enum: ['google', 'alexa'],
    required: true
  },
  clientId: { type: String, required: true },
  redirectUri: { type: String, required: true },
  state: { type: String },
  scope: { type: String, default: 'voice' },
  expiresAt: { type: Date, required: true },
  consumedAt: { type: Date }
}, { timestamps: true });

voiceOAuthRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('VoiceOAuthRequest', voiceOAuthRequestSchema);
