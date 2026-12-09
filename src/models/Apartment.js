const mongoose = require('mongoose');

const apartmentSchema = new mongoose.Schema({
    name: { type: String, required: true },
    creator: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }, // Creator of the apartment (legacy ownership signal)
    // When set, the organization owns the unit. The creator is kept for audit
    // and for the old client's "created by" display, but organization access
    // rules take precedence for management operations.
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization' },
    // Optional building/site grouping for multi-unit landlords.
    property: { type: mongoose.Schema.Types.ObjectId, ref: 'Property' },
    unitLabel: { type: String, trim: true, maxlength: 60 },
    address: { type: String, trim: true, maxlength: 300 },
    members: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], // Legacy unit access cache
    rooms: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Room' }], // Rooms in the apartment
}, { timestamps: true });

// Indexes for query performance
apartmentSchema.index({ creator: 1 });
apartmentSchema.index({ members: 1 });
apartmentSchema.index({ organization: 1 });
apartmentSchema.index({ property: 1 });
apartmentSchema.index({ organization: 1, createdAt: -1 });

module.exports = mongoose.model('Apartment', apartmentSchema);