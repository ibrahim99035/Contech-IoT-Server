const mongoose = require('mongoose');

/**
 * Organization is the landlord/portfolio account boundary.
 *
 * The UI calls this a "Portfolio". A personal homeowner simply has no
 * organization; their apartment is owned by its creator. Keeping the
 * organization layer optional is what lets the existing mobile app and old
 * rooms keep working unchanged.
 */
const organizationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  billingEmail: { type: String, trim: true, lowercase: true },
  timezone: { type: String, default: 'UTC' },
  locale: { type: String, enum: ['en', 'ar'], default: 'en' },
  status: {
    type: String,
    enum: ['active', 'suspended', 'archived'],
    default: 'active'
  },
  settings: {
    allowManagerInvites: { type: Boolean, default: false },
    residentInvitesEnabled: { type: Boolean, default: true }
  }
}, { timestamps: true });

organizationSchema.index({ owner: 1 });
organizationSchema.index({ status: 1 });

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

organizationSchema.pre('validate', function assignSlug(next) {
  if (!this.slug) {
    const base = slugify(this.name) || 'portfolio';
    this.slug = `${base}-${Math.random().toString(36).slice(2, 8)}`;
  }
  next();
});

module.exports = mongoose.model('Organization', organizationSchema);
