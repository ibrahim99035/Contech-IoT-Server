const mongoose = require('mongoose');

/**
 * Optional grouping for landlords who manage buildings/sites containing
 * multiple units. Apartments can belong directly to an organization without a
 * property, so this model is additive and does not change existing data.
 */
const propertySchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  address: { type: String, trim: true },
  timezone: { type: String, default: 'UTC' },
  status: { type: String, enum: ['active', 'archived'], default: 'active' }
}, { timestamps: true });

propertySchema.index({ organization: 1, status: 1 });

module.exports = mongoose.model('Property', propertySchema);
