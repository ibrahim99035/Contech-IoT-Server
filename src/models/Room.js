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
  roomPassword: { type: String }, 
  roomSecretVersion: { type: Number, default: 1 },
  roomSecretRotatedAt: { type: Date },
  esp_component_connected: { type: Boolean, default: false },
  esp_id: { type: String }
}, { timestamps: true });

// Hash the roomPassword before saving if it's provided and modified
roomSchema.pre('save', async function (next) {
  if (!this.isModified('roomPassword') || !this.roomPassword) {
    return next();
  }
  try {
    const salt = await bcrypt.genSalt(10);
    this.roomPassword = await bcrypt.hash(this.roomPassword, salt);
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
  next();
});

// Uniqueness only applies to rooms that actually have an esp_id, so that any
// number of not-yet-paired rooms can coexist.
roomSchema.index(
  { esp_id: 1 },
  { unique: true, partialFilterExpression: { esp_id: { $type: 'string' } } }
);

// Never serialize room credentials. Endpoints that need to return the
// plaintext secret do so explicitly and only once.
roomSchema.set('toJSON', {
  transform: (doc, ret) => {
    delete ret.roomPassword;
    return ret;
  }
});

// Method to match entered password with hashed roomPassword
roomSchema.methods.matchRoomPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.roomPassword);
};

module.exports = mongoose.model('Room', roomSchema);