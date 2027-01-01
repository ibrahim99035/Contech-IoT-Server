const mongoose = require('mongoose');
const { ROOM_TYPES } = require('../constants/roomTypes');
const bcrypt = require('bcryptjs');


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
  // SHA-256 fingerprint of the broker ACLs/client binding verified at
  // provisioning time. Used to detect broker drift on retries/backfill.
  mqttAclFingerprint: { type: String },
  esp_component_connected: { type: Boolean, default: false },
  esp_id: { type: String },
  // AES-256-GCM envelope for the 64-hex local key, bound by AAD to the room
  // and board. Never serialized; read only through GET /local-key.
  localKey: { type: String },
  localKeyDeviceId: { type: String },
  localKeyVersion: { type: Number, default: 0 },
  localKeyUpdatedAt: { type: Date },
  localKeyUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

function isBcryptHash(value) {
  return typeof value === 'string' && BCRYPT_HASH_PATTERN.test(value);
}

const LOCAL_KEY_RESET_UNSET_FIELDS = [
  'localKey',
  'localKeyDeviceId',
  'localKeyUpdatedBy'
];

function updateSetsEspId(update) {
  if (!update || Array.isArray(update) || typeof update !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(update, 'esp_id')) return true;
  return Boolean(update.$set && Object.prototype.hasOwnProperty.call(update.$set, 'esp_id'));
}

function readUpdatedEspId(update) {
  if (update.$set && Object.prototype.hasOwnProperty.call(update.$set, 'esp_id')) {
    return update.$set.esp_id;
  }
  return update.esp_id;
}

function normalizeEspId(value) {
  return value === undefined || value === null ? '' : String(value);
}

async function updateChangesEspId(query) {
  const update = query.getUpdate();
  const nextEspId = normalizeEspId(readUpdatedEspId(update));
  const filter = query.getFilter() || {};

  if (query.op === 'updateMany') {
    // Skip the reset only when every matched room already holds the value.
    const changingFilter = nextEspId
      ? { $and: [filter, { esp_id: { $ne: nextEspId } }] }
      : {
          $and: [
            filter,
            { esp_id: { $exists: true, $nin: [null, ''] } }
          ]
        };
    return Boolean(await query.model.exists(changingFilter));
  }

  const current = await query.model.findOne(filter).select('esp_id').lean();
  if (!current) return false;
  return normalizeEspId(current.esp_id) !== nextEspId;
}

function resetLocalKeyInUpdate(update) {
  if (!update || Array.isArray(update)) return update;
  const hasOperators = Object.keys(update).some((key) => key.startsWith('$'));
  const normalized = hasOperators ? { ...update } : { $set: { ...update } };
  const set = { ...(normalized.$set || {}) };
  const unset = { ...(normalized.$unset || {}) };
  const inc = { ...(normalized.$inc || {}) };

  for (const field of LOCAL_KEY_RESET_UNSET_FIELDS) {
    delete normalized[field];
    delete set[field];
    unset[field] = 1;
  }
  delete normalized.localKeyVersion;
  delete set.localKeyVersion;
  delete set.localKeyUpdatedAt;
  set.localKeyUpdatedAt = new Date();
  inc.localKeyVersion = Number(inc.localKeyVersion || 0) + 1;

  normalized.$set = set;
  normalized.$unset = unset;
  normalized.$inc = inc;
  return normalized;
}

// Re-pairing a room to a different board invalidates any key bound to the
// old board. Bump the version so stale writes cannot overwrite the reset.
roomSchema.pre('save', async function () {
  if (!this.isNew && this.isModified('esp_id')) {
    this.localKey = undefined;
    this.localKeyDeviceId = undefined;
    this.localKeyUpdatedAt = new Date();
    this.localKeyUpdatedBy = undefined;
    this.localKeyVersion = (this.localKeyVersion || 0) + 1;
  }
  for (const field of ['roomPassword', 'roomSecretHash']) {
    if (this.isModified(field) && this[field] && !isBcryptHash(this[field])) {
      this[field] = await bcrypt.hash(this[field], 10);
    }
  }
});

// Query updates bypass document middleware. Mirror the re-pair cleanup for
// updateOne/updateMany/findOneAndUpdate so a genuine esp_id change cannot leave
// a key bound to the previous board or leave the write version stale. Whole-
// document updates that resubmit the existing esp_id must not clear the key.
roomSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'findByIdAndUpdate'], async function () {
  if (this._localKeyResetApplied) return;
  const update = this.getUpdate();
  if (!updateSetsEspId(update)) return;
  if (!(await updateChangesEspId(this))) return;
  this._localKeyResetApplied = true;
  this.setUpdate(resetLocalKeyInUpdate(update));
});

// Assign esp_id before the insert. Doing this in post('save') left a window where
// the row was indexed with no esp_id, which collided with every other such room
// on the unique index. New rooms use the room id so the MQTT topic and the
// persisted board identity cannot drift apart; existing rows keep their value.
roomSchema.pre('validate', function () {
  if (!this.esp_id) {
    this.esp_id = `esp_${this._id}`;
  }
});

// Uniqueness only applies to rooms that actually have an esp_id, so that any
// number of not-yet-paired rooms can coexist.
roomSchema.index(
  { esp_id: 1 },
  { unique: true, partialFilterExpression: { esp_id: { $type: 'string' } } }
);

// Never serialize local-key material or credential hashes. The key is
// returned only by the dedicated no-store GET endpoint after decryption.
roomSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.roomPassword;
    delete ret.roomSecretHash;
    delete ret.mqttProvisioningError;
    delete ret.mqttAclFingerprint;
    delete ret.localKey;
    delete ret.localKeyDeviceId;
    delete ret.localKeyVersion;
    delete ret.localKeyUpdatedAt;
    delete ret.localKeyUpdatedBy;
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