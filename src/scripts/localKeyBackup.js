/**
 * Encrypted backup/restore for local-key encryption material.
 *
 * Usage:
 *   LOCAL_KEY_BACKUP_PASSPHRASE='...' npm run local-key:backup -- --out /secure/path/keyring.json
 *   LOCAL_KEY_BACKUP_PASSPHRASE='...' npm run local-key:restore -- --in /secure/path/keyring.json --out /secure/path/local-key.env
 *
 * The passphrase may also be piped on stdin. The restore command writes a
 * mode-0600 env fragment and never prints key material.
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');

const FORMAT_VERSION = 1;
const SCRYPT_KEY_LENGTH = 32;
const IV_LENGTH = 12;
const AAD = Buffer.from('contech-local-key-backup:v1', 'utf8');

function argValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] || null;
}

function readPassphrase() {
  const envValue = process.env.LOCAL_KEY_BACKUP_PASSPHRASE;
  if (envValue) return envValue;
  if (!process.stdin.isTTY) {
    const piped = fs.readFileSync(0, 'utf8').trim();
    if (piped) return piped;
  }
  throw new Error('LOCAL_KEY_BACKUP_PASSPHRASE is required (or pipe the passphrase on stdin)');
}

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(passphrase, salt, SCRYPT_KEY_LENGTH);
}

function encryptBackup(backup, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(backup), 'utf8')),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  return {
    version: FORMAT_VERSION,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    createdAt: new Date().toISOString()
  };
}

function decryptBackup(record, passphrase) {
  if (!record || record.version !== FORMAT_VERSION || record.algorithm !== 'aes-256-gcm') {
    throw new Error('Unsupported local-key backup format');
  }
  const salt = Buffer.from(record.salt, 'base64');
  const iv = Buffer.from(record.iv, 'base64');
  const tag = Buffer.from(record.tag, 'base64');
  const ciphertext = Buffer.from(record.ciphertext, 'base64');
  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

function backup() {
  const out = argValue('--out');
  if (!out) throw new Error('Usage: localKeyBackup.js backup --out <file>');

  const rawKeys = process.env.LOCAL_KEY_ENC_KEYS;
  if (!rawKeys) throw new Error('LOCAL_KEY_ENC_KEYS is not set');
  const parsed = JSON.parse(rawKeys);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new Error('LOCAL_KEY_ENC_KEYS is not a non-empty JSON object');
  }

  const backupPayload = {
    localKeyEnabled: process.env.LOCAL_KEY_ENABLED || 'true',
    localKeyEncKeys: rawKeys,
    localKeyEncActiveKeyId: process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID || ''
  };
  const encrypted = encryptBackup(backupPayload, readPassphrase());
  fs.writeFileSync(out, JSON.stringify(encrypted, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  console.log(`[local-key-backup] wrote encrypted keyring backup to ${out}`);
}

function restore() {
  const input = argValue('--in');
  const out = argValue('--out');
  if (!input || !out) throw new Error('Usage: localKeyBackup.js restore --in <file> --out <file>');

  const encrypted = JSON.parse(fs.readFileSync(input, 'utf8'));
  const payload = decryptBackup(encrypted, readPassphrase());
  if (!payload.localKeyEncKeys || !payload.localKeyEncActiveKeyId) {
    throw new Error('Backup does not contain complete local-key configuration');
  }

  const lines = [
    `LOCAL_KEY_ENABLED=${payload.localKeyEnabled}`,
    `LOCAL_KEY_ENC_KEYS=${payload.localKeyEncKeys}`,
    `LOCAL_KEY_ENC_ACTIVE_KEY_ID=${payload.localKeyEncActiveKeyId}`,
    ''
  ];
  fs.writeFileSync(out, lines.join('\n'), { mode: 0o600 });
  fs.chmodSync(out, 0o600);
  console.log(`[local-key-backup] restored env fragment to ${out}`);
}

function main() {
  const command = process.argv[2];
  if (command === 'backup') return backup();
  if (command === 'restore') return restore();
  throw new Error('Usage: localKeyBackup.js <backup|restore> [options]');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[local-key-backup] ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  encryptBackup,
  decryptBackup,
  FORMAT_VERSION
};
