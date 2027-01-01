/**
 * Ephemeral real-Mosquitto harness with dynamic security and TLS.
 *
 * This helper never skips. If a native broker binary/plugin and Docker are
 * both unavailable it throws, naming what is missing, so a security suite can
 * never go green without actually running against a broker.
 *
 * Mode selection:
 *   1. Native `mosquitto` + `mosquitto_dynamic_security.so` when present
 *      (CI installs the `mosquitto` and `openssl` packages).
 *   2. Docker (`eclipse-mosquitto:2.0.18`) when native packages are absent.
 *   3. Throw with the missing prerequisites.
 *
 * `MOSQUITTO_BIN` / `MOSQUITTO_DYN_SEC_PLUGIN` are strict overrides: if set to
 * a path that does not exist the harness fails immediately instead of falling
 * back, which keeps the fail-loud check meaningful.
 */

'use strict';

const { spawn, execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const mqtt = require('mqtt');

const DOCKER_IMAGE = process.env.MOSQUITTO_DOCKER_IMAGE || 'eclipse-mosquitto:2.0.18';
const DOCKER_PLUGIN = '/usr/lib/mosquitto_dynamic_security.so';

const PLUGIN_CANDIDATES = [
  '/usr/lib/x86_64-linux-gnu/mosquitto_dynamic_security.so',
  '/usr/lib/aarch64-linux-gnu/mosquitto_dynamic_security.so',
  '/usr/lib/mosquitto_dynamic_security.so',
  '/usr/lib/mosquitto/plugins/dynamic-security.so',
  '/usr/local/lib/mosquitto_dynamic_security.so',
  '/opt/homebrew/lib/mosquitto_dynamic_security.so'
];

function findMosquitto() {
  const explicit = process.env.MOSQUITTO_BIN;
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`MOSQUITTO_BIN is set to ${explicit} but that file does not exist`);
    }
    return explicit;
  }
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, 'mosquitto');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function findPlugin() {
  const explicit = process.env.MOSQUITTO_DYN_SEC_PLUGIN;
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`MOSQUITTO_DYN_SEC_PLUGIN is set to ${explicit} but that file does not exist`);
    }
    return explicit;
  }
  for (const candidate of PLUGIN_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function requireOpenssl() {
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    throw new Error(
      'openssl is required by the real-broker test harness (certificate generation) and was not found. ' +
      'Install openssl; this suite does not skip.'
    );
  }
}

function dockerAvailable() {
  const probe = spawnSync('docker', ['info'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
}

function resolveMode() {
  requireOpenssl();
  const mosquitto = findMosquitto();
  const plugin = findPlugin();
  if (mosquitto && plugin) {
    return { mode: 'native', mosquitto, plugin };
  }
  if (dockerAvailable()) {
    return { mode: 'docker', image: DOCKER_IMAGE, plugin: DOCKER_PLUGIN };
  }
  const missing = [];
  if (!mosquitto) missing.push('mosquitto broker binary (install mosquitto or set MOSQUITTO_BIN)');
  if (!plugin) missing.push('mosquitto dynamic-security plugin (install mosquitto or set MOSQUITTO_DYN_SEC_PLUGIN)');
  if (!dockerAvailable()) missing.push('Docker (not available as a fallback broker runner)');
  throw new Error(
    `Real-broker suite cannot run; missing ${missing.join('; ')}. It fails rather than skipping.`
  );
}

function hashPassword(password, iterations = 100000) {
  const salt = crypto.randomBytes(12);
  const hash = crypto.pbkdf2Sync(password, salt, iterations, 64, 'sha512');
  return {
    password: hash.toString('base64'),
    salt: salt.toString('base64'),
    iterations
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function makeCerts(dir) {
  const ca = path.join(dir, 'ca.crt');
  const caKey = path.join(dir, 'ca.key');
  const cert = path.join(dir, 'server.crt');
  const key = path.join(dir, 'server.key');
  const csr = path.join(dir, 'server.csr');
  const ext = path.join(dir, 'san.ext');
  const openssl = (args) => execFileSync('openssl', args, { stdio: 'pipe' });
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
    '-keyout', caKey, '-out', ca, '-subj', '/CN=ConTech Test CA']);
  openssl(['req', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-keyout', key, '-out', csr,
    '-subj', '/CN=localhost']);
  fs.writeFileSync(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  openssl(['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial',
    '-out', cert, '-days', '825', '-sha256', '-extfile', ext]);
  return { ca, cert, key };
}

function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) return reject(new Error(`broker port ${port} never opened`));
        setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function tail(file, lines = 40) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-lines).join('\n');
  } catch (_) {
    return '(no broker log)';
  }
}

function buildConfig({ plainPort, tlsPort, caFile, certFile, keyFile, plugin, dynsecFile, addresses }) {
  const bind = addresses ? ` ${addresses}` : '';
  return [
    'allow_anonymous false',
    'persistence false',
    `listener ${plainPort}${bind}`,
    `listener ${tlsPort}${bind}`,
    'tls_version tlsv1.2',
    // Exact M5 policy: ECDHE + AEAD only, TLS 1.2 still enabled for ESP8266.
    'ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305',
    'ciphers_tls1.3 TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256',
    `cafile ${caFile}`,
    `certfile ${certFile}`,
    `keyfile ${keyFile}`,
    `plugin ${plugin}`,
    `plugin_opt_config_file ${dynsecFile}`,
    'log_dest file /mosquitto/log/mosquitto.log',
    'log_type all',
    ''
  ].join('\n');
}

function writeDynsec(file, adminUsername, adminPassword) {
  const admin = hashPassword(adminPassword);
  fs.writeFileSync(file, JSON.stringify({
    defaultACLAccess: {
      publishClientSend: false,
      publishClientReceive: false,
      subscribe: false,
      unsubscribe: false
    },
    clients: [{
      username: adminUsername,
      textName: 'test dynsec admin',
      password: admin.password,
      salt: admin.salt,
      iterations: admin.iterations,
      roles: [{ rolename: 'admin' }]
    }],
    roles: [{
      rolename: 'admin',
      acls: [
        { acltype: 'publishClientSend', topic: '$CONTROL/dynamic-security/#', allow: true },
        { acltype: 'publishClientSend', topic: '#', allow: true },
        { acltype: 'publishClientReceive', topic: '$CONTROL/dynamic-security/#', allow: true },
        { acltype: 'subscribePattern', topic: '$CONTROL/dynamic-security/#', allow: true },
        { acltype: 'publishClientReceive', topic: '#', allow: true },
        { acltype: 'subscribePattern', topic: '#', allow: true },
        { acltype: 'unsubscribePattern', topic: '#', allow: true }
      ]
    }]
  }, null, 2));
  fs.chmodSync(file, 0o600);
}

async function startBroker({
  adminUsername = 'dynsec-admin',
  adminPassword = 'test-admin-password'
} = {}) {
  const resolved = resolveMode();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'contech-broker-'));
  const certDir = path.join(tempRoot, 'certs');
  const configDir = path.join(tempRoot, 'config');
  const dataDir = path.join(tempRoot, 'data');
  const logDir = path.join(tempRoot, 'log');
  for (const dir of [certDir, configDir, dataDir, logDir]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o700);
  }
  const certs = makeCerts(certDir);
  const dynsecFile = path.join(dataDir, 'dynamic-security.json');
  writeDynsec(dynsecFile, adminUsername, adminPassword);

  let plainPort;
  let tlsPort;
  let child = null;
  let containerName = null;
  let logFile = '';
  let childOutput = '';
  const captureChild = (stream) => {
    if (!stream) return;
    stream.on('data', (chunk) => {
      childOutput = (childOutput + chunk.toString()).slice(-8192);
    });
  };
  const brokerDiagnostics = () => {
    const hint = /Unable to open config file/.test(childOutput)
      ? '\nHint: an AppArmor profile for the mosquitto executable may be denying access to the temp config; unload it or point MOSQUITTO_BIN at an unconfined copy of the binary.'
      : '';
    return `--- broker log ---\n${tail(logFile)}\n--- broker stdout/stderr ---\n${childOutput || '(none)'}${hint}`;
  };
  const cleanup = () => {
    if (child) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      child = null;
    }
    if (containerName) {
      try { execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
      containerName = null;
    }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };

  try {
    let configFile;
    let spawnArgs;
    if (resolved.mode === 'native') {
      plainPort = await freePort();
      tlsPort = await freePort();
      configFile = path.join(configDir, 'mosquitto.conf');
      logFile = path.join(logDir, 'mosquitto.log');
      fs.writeFileSync(configFile, buildConfig({
        plainPort,
        tlsPort,
        caFile: certs.ca,
        certFile: certs.cert,
        keyFile: certs.key,
        plugin: resolved.plugin,
        dynsecFile,
        addresses: '127.0.0.1'
      }).replace('log_dest file /mosquitto/log/mosquitto.log', `log_dest file ${logFile}`));
      spawnArgs = [resolved.mosquitto, ['-c', configFile]];
    } else {
      plainPort = await freePort();
      tlsPort = await freePort();
      configFile = path.join(configDir, 'mosquitto.conf');
      logFile = path.join(logDir, 'mosquitto.log');
      fs.writeFileSync(configFile, buildConfig({
        plainPort: 1883,
        tlsPort: 8883,
        caFile: '/mosquitto/certs/ca.crt',
        certFile: '/mosquitto/certs/server.crt',
        keyFile: '/mosquitto/certs/server.key',
        plugin: resolved.plugin,
        dynsecFile: '/mosquitto/data/dynamic-security.json'
      }));
      containerName = `contech-broker-test-${process.pid}-${Date.now()}`;
      // Run as the invoking user with an explicit entrypoint: the image's
      // root entrypoint chowns mounted host directories to uid 1883.
      const uid = process.getuid ? process.getuid() : 0;
      const gid = process.getgid ? process.getgid() : 0;
      spawnArgs = ['docker', [
        'run', '--rm', '--name', containerName,
        '--user', `${uid}:${gid}`,
        '--entrypoint', '/usr/sbin/mosquitto',
        '-p', `127.0.0.1:${plainPort}:1883`,
        '-p', `127.0.0.1:${tlsPort}:8883`,
        '-v', `${configDir}:/mosquitto/config`,
        '-v', `${certDir}:/mosquitto/certs`,
        '-v', `${dataDir}:/mosquitto/data`,
        '-v', `${logDir}:/mosquitto/log`,
        resolved.image,
        '-c', '/mosquitto/config/mosquitto.conf'
      ]];
      const [cmd, args] = spawnArgs;
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      captureChild(child.stdout);
      captureChild(child.stderr);
    }

    if (resolved.mode === 'native') {
      const [cmd, args] = spawnArgs;
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      captureChild(child.stdout);
      captureChild(child.stderr);
    }

    try {
      await waitForPort(tlsPort, 15000);
      await waitForPort(plainPort, 15000);
    } catch (error) {
      throw new Error(`${error.message}\n${brokerDiagnostics()}`);
    }

    const plainUrl = `mqtt://127.0.0.1:${plainPort}`;
    const tlsUrl = `mqtts://127.0.0.1:${tlsPort}`;

    // Prove the admin can authenticate over TLS before returning the broker.
    const probe = mqtt.connect(tlsUrl, {
      ca: fs.readFileSync(certs.ca),
      username: adminUsername,
      password: adminPassword,
      clientId: `broker-readiness-${process.pid}`,
      reconnectPeriod: 0,
      connectTimeout: 5000
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('admin probe timed out')), 10000);
      probe.once('connect', () => {
        clearTimeout(timer);
        probe.end(true);
        resolve();
      });
      probe.once('error', (error) => {
        clearTimeout(timer);
        probe.end(true);
        reject(new Error(`admin could not authenticate: ${error.message}`));
      });
    }).catch((error) => {
      throw new Error(`${error.message}\n${brokerDiagnostics()}`);
    });

    return {
      mode: resolved.mode,
      plainUrl,
      tlsUrl,
      url: plainUrl,
      plainPort,
      tlsPort,
      caFile: certs.ca,
      configFile,
      dir: tempRoot,
      logFile,
      adminUsername,
      adminPassword,
      logTail: (lines = 40) => tail(logFile, lines),
      stop: async () => cleanup()
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function connectClient(url, { caFile, username, password, clientId, protocolVersion = 4 } = {}) {
  const options = {
    username,
    password,
    clientId,
    protocolVersion,
    reconnectPeriod: 0,
    connectTimeout: 5000,
    clean: true
  };
  if (url.startsWith('mqtts://')) options.ca = fs.readFileSync(caFile);
  const client = mqtt.connect(url, options);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error(`connect timed out for ${clientId}`));
    }, 8000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('error', (error) => {
      clearTimeout(timer);
      client.end(true);
      reject(error);
    });
  });
}

async function expectConnectRefused(url, credentials) {
  let client;
  try {
    client = await connectClient(url, credentials);
  } catch (error) {
    return error;
  }
  client.end(true);
  throw new Error(`expected the broker to refuse ${credentials.username}, but the connection succeeded`);
}

module.exports = {
  startBroker,
  connectClient,
  expectConnectRefused,
  hashPassword,
  findMosquitto,
  findPlugin,
  resolveMode
};
