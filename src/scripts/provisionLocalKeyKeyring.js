/**
 * Ensure the local-key keyring is present, coherent, and backed up.
 *
 * Called by scripts/provision-secrets.sh on every deploy. The command is
 * idempotent: an existing valid keyring is never overwritten, an existing
 * matching backup is left untouched, and secrets are never printed.
 *
 * Recovery order when LOCAL_KEY_ENABLED=true and LOCAL_KEY_ENC_KEYS is absent:
 *   1. Restore from the encrypted keyring backup when backup + passphrase exist.
 *   2. Generate a fresh key ID 1 only when --allow-generate is supplied (the
 *      deploy script passes this only when no existing Mongo data volume is
 *      present).
 *   3. Otherwise fail with instructions to restore the backup.
 *
 * The encrypted keyring backup and its passphrase are stored in separate
 * directories by default:
 *   backup:     ~/.config/contech-local-key/keyring-backup.json
 *   passphrase: ~/.config/contech-local-key-passphrase/backup-passphrase.txt
 *
 * Usage:
 *   node src/scripts/provisionLocalKeyKeyring.js \
 *     --env-file .env --backup-dir ~/.config/contech-local-key \
 *     [--passphrase-dir ~/.config/contech-local-key-passphrase] [--allow-generate]
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { parseKeyMaterial } = require('../utils/localKey');
const { encryptBackup, decryptBackup } = require('./localKeyBackup');

const BACKUP_FILE = 'keyring-backup.json';
const PASSPHRASE_FILE = 'backup-passphrase.txt';

function log(message) {
  console.log(`[provision-local-key] ${message}`);
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] || null;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

function parseEnvText(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function quoteEnvValue(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tempPath, content, { mode });
  fs.chmodSync(tempPath, mode);
  fs.renameSync(tempPath, filePath);
  fs.chmodSync(filePath, mode);
}

function writeEnvUpdates(envFilePath, updates) {
  let text = '';
  try {
    text = fs.readFileSync(envFilePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const keys = new Set(Object.keys(updates));
  const lines = text ? text.replace(/\n$/, '').split(/\r?\n/) : [];
  const kept = lines.filter((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return !(match && keys.has(match[1]));
  });
  for (const [key, value] of Object.entries(updates)) {
    kept.push(`${key}=${quoteEnvValue(value)}`);
  }
  writeFileAtomic(envFilePath, `${kept.join('\n')}\n`, 0o600);
}

function validateKeyring(keysRaw, activeRaw) {
  const errors = [];
  const keys = new Map();

  if (!keysRaw) {
    return { ok: false, missing: true, errors: ['LOCAL_KEY_ENC_KEYS is missing'], keys };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(keysRaw);
  } catch {
    return { ok: false, missing: false, errors: ['LOCAL_KEY_ENC_KEYS is not valid JSON'], keys };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, missing: false, errors: ['LOCAL_KEY_ENC_KEYS must be a JSON object'], keys };
  }

  for (const [rawId, material] of Object.entries(parsed)) {
    if (!/^\d+$/.test(rawId)) {
      errors.push(`LOCAL_KEY_ENC_KEYS contains invalid key ID "${rawId}"`);
      continue;
    }
    const id = Number(rawId);
    if (!Number.isInteger(id) || id < 1 || id > 255) {
      errors.push(`LOCAL_KEY_ENC_KEYS key ID "${rawId}" must be between 1 and 255`);
      continue;
    }
    const key = parseKeyMaterial(material);
    if (!key) {
      errors.push(`LOCAL_KEY_ENC_KEYS["${rawId}"] must be 64 hex characters or 32-byte base64`);
      continue;
    }
    keys.set(id, key);
  }

  if (keys.size === 0 && errors.length === 0) {
    errors.push('LOCAL_KEY_ENC_KEYS must contain at least one encryption key');
  }

  let activeId = null;
  const activeText = String(activeRaw ?? '').trim();
  if (!/^\d+$/.test(activeText)) {
    errors.push('LOCAL_KEY_ENC_ACTIVE_KEY_ID must be an integer key ID from LOCAL_KEY_ENC_KEYS');
  } else {
    activeId = Number(activeText);
    if (!Number.isInteger(activeId) || activeId < 1 || activeId > 255) {
      errors.push('LOCAL_KEY_ENC_ACTIVE_KEY_ID must be between 1 and 255');
      activeId = null;
    } else if (!keys.has(activeId)) {
      errors.push(`LOCAL_KEY_ENC_ACTIVE_KEY_ID=${activeId} is not present in LOCAL_KEY_ENC_KEYS`);
    }
  }

  return {
    ok: errors.length === 0,
    missing: false,
    errors,
    keys,
    activeId
  };
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
}

/**
 * One-time migration for hosts provisioned before the passphrase was stored
 * separately: move the co-located copy out of the encrypted backup directory.
 */
function migrateLegacyPassphrase(backupDir, passphraseDir) {
  const legacyPath = path.join(backupDir, PASSPHRASE_FILE);
  const separatePath = path.join(passphraseDir, PASSPHRASE_FILE);
  if (path.resolve(legacyPath) === path.resolve(separatePath)) return;
  if (!fs.existsSync(legacyPath)) return;

  if (fs.existsSync(separatePath)) {
    const legacyValue = fs.readFileSync(legacyPath, 'utf8').trim();
    const separateValue = fs.readFileSync(separatePath, 'utf8').trim();
    if (legacyValue !== separateValue) {
      throw new Error(
        `both a legacy co-located passphrase (${legacyPath}) and a separate passphrase (${separatePath}) exist with different contents; resolve them before provisioning`
      );
    }
    fs.unlinkSync(legacyPath);
    log(`removed duplicate legacy backup passphrase (${legacyPath})`);
    return;
  }

  ensurePrivateDir(passphraseDir);
  try {
    fs.renameSync(legacyPath, separatePath);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const legacyValue = fs.readFileSync(legacyPath, 'utf8');
    writeFileAtomic(separatePath, legacyValue, 0o600);
    fs.unlinkSync(legacyPath);
  }
  fs.chmodSync(separatePath, 0o600);
  log(`moved legacy backup passphrase to separate directory (${separatePath})`);
}

function readPassphrase(passphraseDir, { create = false } = {}) {
  const envPassphrase = process.env.LOCAL_KEY_BACKUP_PASSPHRASE;
  if (envPassphrase) return envPassphrase;

  const filePath = path.join(passphraseDir, PASSPHRASE_FILE);
  try {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing) return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (!create) return null;
  ensurePrivateDir(passphraseDir);
  const generated = crypto.randomBytes(32).toString('hex');
  writeFileAtomic(filePath, `${generated}\n`, 0o600);
  log(`generated backup passphrase file ${filePath} (mode 600, separate from backup)`);
  return generated;
}

function keysMatch(expectedKeys, payloadKeys) {
  if (!payloadKeys || typeof payloadKeys !== 'object' || Array.isArray(payloadKeys)) return false;
  const payloadEntries = Object.entries(payloadKeys);
  if (payloadEntries.length !== expectedKeys.size) return false;
  for (const [rawId, material] of payloadEntries) {
    const id = Number(rawId);
    const expected = expectedKeys.get(id);
    const actual = parseKeyMaterial(material);
    if (!expected || !actual || !expected.equals(actual)) return false;
  }
  return true;
}

function backupMatches(record, expected, passphrase) {
  let payload;
  try {
    payload = decryptBackup(record, passphrase);
  } catch {
    const error = new Error('existing keyring backup cannot be decrypted with the current passphrase; refusing to overwrite it');
    error.code = 'LOCAL_KEY_BACKUP_UNREADABLE';
    throw error;
  }
  if (String(payload.localKeyEncActiveKeyId) !== String(expected.activeId)) return false;
  const enabled = String(payload.localKeyEnabled ?? 'true').toLowerCase() === 'true';
  if (enabled !== true) return false;
  let payloadKeysRaw;
  try {
    payloadKeysRaw = JSON.parse(payload.localKeyEncKeys);
  } catch {
    return false;
  }
  return keysMatch(expected.keys, payloadKeysRaw);
}

function ensureBackup(backupDir, passphraseDir, keyring, enabled) {
  const backupPath = path.join(backupDir, BACKUP_FILE);
  ensurePrivateDir(backupDir);
  const payload = {
    localKeyEnabled: String(enabled),
    localKeyEncKeys: JSON.stringify(keyring.keysRawObject),
    localKeyEncActiveKeyId: String(keyring.activeId)
  };

  let existing = null;
  try {
    existing = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`existing keyring backup at ${backupPath} is unreadable; refusing to overwrite it`);
    }
  }

  if (existing) {
    // Never mint a replacement passphrase for an existing backup file: that
    // would make the old encrypted backup unreadable and hide the mistake.
    const passphrase = readPassphrase(passphraseDir, { create: false });
    if (!passphrase) {
      throw new Error(
        `existing keyring backup at ${backupPath} requires its passphrase before it can be verified; refusing to replace it`
      );
    }
    let matches = false;
    try {
      matches = backupMatches(existing, keyring, passphrase);
    } catch (error) {
      if (error.code === 'LOCAL_KEY_BACKUP_UNREADABLE') throw error;
    }
    if (matches) {
      log(`keyring backup present and matches current keyring (${backupPath})`);
      return;
    }
  }

  const passphrase = readPassphrase(passphraseDir, { create: true });
  const encrypted = encryptBackup(payload, passphrase);
  writeFileAtomic(backupPath, `${JSON.stringify(encrypted, null, 2)}\n`, 0o600);

  const verifyRecord = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const verified = decryptBackup(verifyRecord, passphrase);
  const verifiedKeys = JSON.parse(verified.localKeyEncKeys);
  if (
    String(verified.localKeyEncActiveKeyId) !== String(keyring.activeId) ||
    !keysMatch(keyring.keys, verifiedKeys)
  ) {
    throw new Error('keyring backup verification failed after write');
  }
  log(`${existing ? 'refreshed' : 'created'} encrypted keyring backup (${backupPath})`);
}

function main() {
  const envFilePath = path.resolve(argValue('--env-file') || path.join(process.cwd(), '.env'));
  const backupDir = path.resolve(
    argValue('--backup-dir') ||
      process.env.LOCAL_KEY_CONFIG_DIR ||
      path.join(os.homedir(), '.config', 'contech-local-key')
  );
  const passphraseDir = path.resolve(
    argValue('--passphrase-dir') ||
      process.env.LOCAL_KEY_PASSPHRASE_DIR ||
      path.join(os.homedir(), '.config', 'contech-local-key-passphrase')
  );
  if (backupDir === passphraseDir) {
    throw new Error('the keyring backup passphrase must be stored in a directory separate from the encrypted backup');
  }
  migrateLegacyPassphrase(backupDir, passphraseDir);
  const allowGenerate = hasFlag('--allow-generate') ||
    String(argValue('--allow-generate') || '').toLowerCase() === 'true';

  let envText = '';
  try {
    envText = fs.readFileSync(envFilePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const fileValues = parseEnvText(envText);
  const effective = (name) => {
    const fromProcess = process.env[name];
    if (fromProcess !== undefined && fromProcess !== '') return fromProcess;
    return fileValues[name];
  };

  const enabled = String(effective('LOCAL_KEY_ENABLED') || 'false').toLowerCase() === 'true';
  if (!enabled) {
    log('LOCAL_KEY_ENABLED is not true; skipping keyring provisioning');
    return;
  }

  let keysRaw = effective('LOCAL_KEY_ENC_KEYS') || '';
  let activeRaw = effective('LOCAL_KEY_ENC_ACTIVE_KEY_ID') || '';
  let validation = validateKeyring(keysRaw, activeRaw);
  let envUpdates = null;

  if (!validation.ok && !validation.missing) {
    throw new Error(`invalid local-key keyring: ${validation.errors.join('; ')}`);
  }

  if (validation.missing) {
    const backupPath = path.join(backupDir, BACKUP_FILE);
    const backupExists = fs.existsSync(backupPath);

    if (backupExists) {
      const passphrase = readPassphrase(passphraseDir, { create: false });
      if (!passphrase) {
        throw new Error(
          `local-key keyring is missing and encrypted backup exists at ${backupPath} but no passphrase is available; restore it explicitly before deploying`
        );
      }
      let record;
      let payload;
      try {
        record = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
        payload = decryptBackup(record, passphrase);
      } catch {
        throw new Error(`local-key keyring is missing and backup at ${backupPath} could not be decrypted; refusing to generate a new key`);
      }
      const restoredKeys = payload.localKeyEncKeys;
      const restoredActive = payload.localKeyEncActiveKeyId;
      const restoredCheck = validateKeyring(restoredKeys, restoredActive);
      if (!restoredCheck.ok) {
        throw new Error(`local-key backup is incomplete: ${restoredCheck.errors.join('; ')}`);
      }
      keysRaw = restoredKeys;
      activeRaw = String(restoredActive);
      validation = restoredCheck;
      envUpdates = {
        LOCAL_KEY_ENABLED: 'true',
        LOCAL_KEY_ENC_KEYS: keysRaw,
        LOCAL_KEY_ENC_ACTIVE_KEY_ID: activeRaw
      };
      log(`restored local-key keyring from encrypted backup (${backupPath})`);
    } else if (allowGenerate) {
      const generatedKey = crypto.randomBytes(32).toString('hex');
      const generated = { 1: generatedKey };
      keysRaw = JSON.stringify(generated);
      activeRaw = '1';
      validation = validateKeyring(keysRaw, activeRaw);
      if (!validation.ok) {
        throw new Error(`generated keyring failed validation: ${validation.errors.join('; ')}`);
      }
      envUpdates = {
        LOCAL_KEY_ENABLED: 'true',
        LOCAL_KEY_ENC_KEYS: keysRaw,
        LOCAL_KEY_ENC_ACTIVE_KEY_ID: activeRaw
      };
      log('created fresh local-key keyring with encryption key ID 1');
    } else {
      throw new Error(
        'local-key keyring is missing, no backup is available, and generating a new key is disabled because existing data may contain encrypted envelopes; restore the keyring backup or re-run on a fresh host with --allow-generate'
      );
    }
  }

  if (envUpdates) {
    writeEnvUpdates(envFilePath, envUpdates);
    log(`updated local-key configuration in ${envFilePath} (mode 600)`);
  } else {
    log(`local-key keyring present with key IDs ${Array.from(validation.keys.keys()).sort((a, b) => a - b).join(',')} (active ${validation.activeId})`);
  }

  ensureBackup(backupDir, passphraseDir, {
    keysRawObject: JSON.parse(keysRaw),
    keys: validation.keys,
    activeId: validation.activeId
  }, true);
}

try {
  main();
} catch (error) {
  console.error(`[provision-local-key] ERROR: ${error.message}`);
  process.exit(1);
}
