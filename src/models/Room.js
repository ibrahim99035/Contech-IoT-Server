const mongoose = require('mongoose');
const { ROOM_TYPES } = require('../constants/roomTypes');
const bcrypt = require('bcryptjs');
const { generateOfflineId } = require('../utils/roomOfflineId');


const roomSchema = new mongoose.Schema({
  name: { type: String, required: true },
  type: { 
    type: String, 
    enum: ROOM_TYPES,
    default: 'other',
    required: true
  },
  creator: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  apartment: { type: mongoose.Schema.Types.ObjectId, ref: 'Apartment', required: true },
  devices: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Device' }],
  users: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  // Legacy client-supplied board password. Kept during the migration so an
  // already-provisioned board can keep authenticating with the value the old
  // app sent. New rooms also get a server-generated roomSecretHash.
  roomPassword: { type: String },
  // Server-generated room secret. Only the bcrypt hash is stored.
  roomSecretHash: { type: String },
  roomSecretVersion: { type: Number, default: 1 },
  roomSecretRotatedAt: { type: Date },
  // Per-board MQTT identity. The plaintext MQTT password is never stored; it is
  // returned once by the create/rotate response.
  mqttUsername: { type: String },
  mqttCredentialVersion: { type: Number, default: 0 },
  mqttProvisioningStatus: {
    type: String,
    enum: ['disabled', 'pending', 'pending_reconfiguration', 'ready', 'failed'],
    default: 'disabled'
  },
  mqttProvisionedAt: { type: Date },
  mqttProvisioningError: { type: String },
  esp_component_connected: { type: Boolean, default: false },
  esp_id: { type: String },
  // Stable, retrievable identifier used by the mobile app and board in offline
  // mode. Not an authentication secret and never rotated.
  offlineId: { type: String }
}, { timestamps: true });

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

function isBcryptHash(value) {
  return typeof value === 'string' && BCRYPT_HASH_PATTERN.test(value);
}

// Hash any plaintext credential before saving. The explicit isBcryptHash check
// keeps callers that already hold a hash from double-hashing it.
roomSchema.pre('save', async function (next) {
  try {
    for (const field of ['roomPassword', 'roomSecretHash']) {
      if (this.isModified(field) && this[field] && !isBcryptHash(this[field])) {
        this[field] = await bcrypt.hash(this[field], 10);
      }
    }
    next();
  } catch (error) {
    next(error);
  }
});

// Assign esp_id before the insert. Doing this in post('save') left a window where
// the row was indexed with no esp_id, which collided with every other such room
// on the unique index. New rooms use the room id so the MQTT topic and the
// persisted board identity cannot drift apart; existing rows keep their value.
roomSchema.pre('validate', function (next) {
  if (!this.esp_id) {
    this.esp_id = `esp_${this._id}`;
  }
  if (!this.offlineId) {
    this.offlineId = generateOfflineId();
  }
  next();
});

// Uniqueness only applies to rooms that actually have an esp_id, so that any
// number of not-yet-paired rooms can coexist.
roomSchema.index(
  { esp_id: 1 },
  { unique: true, partialFilterExpression: { esp_id: { $type: 'string' } } }
);

roomSchema.index(
  { offlineId: 1 },
  { unique: true, partialFilterExpression: { offlineId: { $type: 'string' } } }
);

// Never serialize room credentials. Endpoints that need to return the
// plaintext secret do so explicitly and only once.
roomSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.roomPassword;
    delete ret.roomSecretHash;
    delete ret.mqttProvisioningError;
    return ret;
  }
});

async function compareHash(enteredPassword, hash) {
  if (!enteredPassword || !isBcryptHash(hash)) return false;
  try {
    return await bcrypt.compare(enteredPassword, hash);
  } catch {
    return false;
  }
}

// Accept either the server-generated secret or the legacy client-supplied
// password during the transition. Existing rooms only have roomPassword;
// new rooms normally have both.
roomSchema.methods.matchRoomPassword = async function (enteredPassword) {
  if (!enteredPassword) return false;
  if (await compareHash(enteredPassword, this.roomSecretHash)) return true;
  return compareHash(enteredPassword, this.roomPassword);
};

module.exports = mongoose.model('Room', roomSchema);