/**
 * Amazon Alexa request verification.
 *
 * Checks the certificate URL, validates the certificate chain to Amazon Root
 * CA 1, verifies the RSA-SHA1 request signature, rejects stale timestamps and
 * matches the configured skill ID. Verification can be disabled only for local
 * tests (`ALEXA_SIGNATURE_VERIFICATION_ENABLED=false`).
 */

'use strict';

const crypto = require('crypto');
const voiceConfig = require('../config/voiceConfig');
const logger = require('../config/logger');

const CERT_URL_HOST = 's3.amazonaws.com';
const CERT_URL_PATH_PREFIX = '/echo.api/';
const AMAZON_ROOT_CA_URL = 'https://www.amazontrust.com/repository/AmazonRootCA1.pem';
const MAX_CLOCK_SKEW_MS = 150 * 1000;
const CERT_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

const certCache = new Map();
const rootCache = { pem: null, fetchedAt: 0 };
let warnedMissingSkillId = false;

function invalid(res) {
  return res.status(401).json({
    success: false,
    message: 'Invalid Alexa request',
    code: 'INVALID_ALEXA_REQUEST'
  });
}

function isValidCertUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.hostname !== CERT_URL_HOST) return false;
  if (url.port && url.port !== '443') return false;
  if (url.username || url.password) return false;
  if (!url.pathname.startsWith(CERT_URL_PATH_PREFIX)) return false;
  if (url.search || url.hash) return false;
  return true;
}

async function fetchText(url) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`Certificate fetch failed with ${response.status}`);
  }
  return response.text();
}

async function getCertChain(certUrl) {
  const cached = certCache.get(certUrl);
  if (cached && Date.now() - cached.fetchedAt < CERT_TTL_MS) return cached.pem;

  const pem = await fetchText(certUrl);
  certCache.set(certUrl, { pem, fetchedAt: Date.now() });
  if (certCache.size > 20) {
    const oldest = Array.from(certCache.keys())[0];
    certCache.delete(oldest);
  }
  return pem;
}

async function getAmazonRootCa() {
  if (rootCache.pem && Date.now() - rootCache.fetchedAt < CERT_TTL_MS) return rootCache.pem;
  const pem = await fetchText(AMAZON_ROOT_CA_URL);
  rootCache.pem = pem;
  rootCache.fetchedAt = Date.now();
  return pem;
}

function parseCertificates(pem) {
  const blocks = String(pem).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  if (blocks.length === 0) throw new Error('No certificates in chain');
  return blocks.map((block) => new crypto.X509Certificate(block));
}

function isCurrentlyValid(cert) {
  const now = Date.now();
  return new Date(cert.validFrom).getTime() <= now && now <= new Date(cert.validTo).getTime();
}

async function verifyCertificateChain(certUrl) {
  const [chainPem, rootPem] = await Promise.all([
    getCertChain(certUrl),
    getAmazonRootCa()
  ]);

  const chain = parseCertificates(chainPem);
  const root = new crypto.X509Certificate(rootPem);

  if (!isCurrentlyValid(chain[0])) throw new Error('Leaf certificate is not currently valid');
  if (!chain[0].checkHost('echo-api.amazon.com')) {
    throw new Error('Leaf certificate is not valid for echo-api.amazon.com');
  }

  for (let index = 0; index < chain.length - 1; index += 1) {
    if (!chain[index].checkIssued(chain[index + 1])) {
      throw new Error('Certificate chain is not properly signed');
    }
  }

  const last = chain[chain.length - 1];
  if (!last.checkIssued(root)) {
    throw new Error('Certificate chain does not terminate at Amazon Root CA 1');
  }
  if (!root.checkIssued(root)) {
    throw new Error('Amazon root certificate is not self-signed');
  }

  return chain[0];
}

function verifySignature(leafCert, rawBody, signatureBase64) {
  const verifier = crypto.createVerify('RSA-SHA1');
  verifier.update(rawBody);
  return verifier.verify(leafCert.publicKey, signatureBase64, 'base64');
}

function timestampIsFresh(body) {
  const timestamp = body && body.request && body.request.timestamp;
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return false;
  return Math.abs(Date.now() - parsed) <= MAX_CLOCK_SKEW_MS;
}

function skillIdFrom(body) {
  return (body && body.context && body.context.System && body.context.System.application &&
    body.context.System.application.applicationId) ||
    (body && body.session && body.session.application && body.session.application.applicationId) ||
    '';
}

async function verifyAlexaRequest(req, res, next) {
  if (!voiceConfig.isAlexaSignatureVerificationEnabled()) return next();

  try {
    const certUrl = req.headers['signaturecertchainurl'];
    const signature = req.headers['signature-128'];
    const rawBody = req.rawBody;

    if (!certUrl || !signature || !rawBody) return invalid(res);
    if (!isValidCertUrl(certUrl)) return invalid(res);

    const leaf = await verifyCertificateChain(certUrl);
    if (!verifySignature(leaf, rawBody, signature)) return invalid(res);
    if (!timestampIsFresh(req.body)) return invalid(res);

    const expectedSkillId = voiceConfig.getAlexaSkillId();
    if (expectedSkillId && skillIdFrom(req.body) !== expectedSkillId) return invalid(res);
    if (!expectedSkillId && !warnedMissingSkillId) {
      warnedMissingSkillId = true;
      logger.warn('ALEXA_SKILL_ID is not set; Alexa requests are verified by signature only');
    }

    return next();
  } catch (error) {
    logger.warn('Alexa request verification failed', { error: error.message });
    return invalid(res);
  }
}

module.exports = {
  verifyAlexaRequest,
  isValidCertUrl
};
