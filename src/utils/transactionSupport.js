/**
 * Detect whether the connected MongoDB deployment supports multi-document
 * transactions (i.e. it is a replica set or sharded cluster). Standalone
 * MongoDB - common for local development and test suites - rejects transaction
 * commands, so callers should fall back to non-transactional writes.
 *
 * The result is cached for the lifetime of the process because topology does
 * not change while the server is running.
 */
const mongoose = require('mongoose');

let transactionSupport = null; // null = unknown, true = supported, false = not

async function supportsTransactions() {
  if (transactionSupport !== null) return transactionSupport;
  try {
    const admin = mongoose.connection.db.admin();
    const info = await admin.command({ replSetGetStatus: 1 });
    transactionSupport = info.ok === 1;
  } catch (error) {
    transactionSupport = false;
  }
  return transactionSupport;
}

module.exports = { supportsTransactions };
