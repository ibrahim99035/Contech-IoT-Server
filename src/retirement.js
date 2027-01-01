/**
 * Shared-account retirement preconditions as code.
 *
 * Retirement (disabling the shared broker client) is only allowed when every
 * precondition is checked against evidence rather than a declaration:
 *
 *  1. the API has its own least-privilege identity (`contech-api` with role
 *     `api-server`), it is enabled, and the role has the ACLs the API needs;
 *  2. that identity has been proven against the same broker being retired with
 *     effective permissions: publish a room command, receive a board status,
 *     refused on a board tree, refused on another room's command topic;
 *  3. the running API has actually switched: the broker shows the API connected
 *     under the new identity and no connection under the shared identity;
 *  4. a named human approved this cutover with a timestamp.
 *
 * Anything missing refuses. A verification against a different broker URL
 * cannot authorise a production cutover.
 *
 * The action itself stays a manual runbook command (disableClient/enableClient)
 * so role ACLs are never touched.
 */

'use strict';

const API_ROLE = 'api-server';
const DEFAULT_API_CLIENT = 'contech-api';

const REQUIRED_ACLS = [
  { acltype: 'publishClientSend', topic: 'home-automation/esp/room/+/#' },
  { acltype: 'publishClientReceive', topic: 'home-automation/esp/+/status' },
  { acltype: 'subscribePattern', topic: 'home-automation/esp/+/status' }
];

const REQUIRED_CHECKS = ['publishCommand', 'receiveStatus', 'boardTreeDenied', 'foreignRoomDenied'];

const VERIFICATION_MAX_AGE_DAYS = 7;
const APPROVAL_MAX_AGE_DAYS = 2;

class RetirementRefused extends Error {
  constructor(reason, detail) {
    super(reason);
    this.name = 'RetirementRefused';
    this.code = 'RETIREMENT_REFUSED';
    this.detail = detail;
    this.exitCode = 2;
  }
}

function normalizeUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
}

function assertRetirementAllowed({
  sharedClient,
  apiClient = DEFAULT_API_CLIENT,
  targetBrokerUrl,
  apiClientDoc,
  apiRole,
  verification,
  connections,
  approval,
  now = Date.now()
}) {
  if (!apiClient) {
    throw new RetirementRefused('no replacement API identity named; create one first (precondition 1)', { sharedClient });
  }
  if (apiClient === sharedClient) {
    throw new RetirementRefused('the replacement API identity is the shared account itself', { sharedClient, apiClient });
  }
  if (!apiClientDoc) {
    throw new RetirementRefused(
      `API identity ${apiClient} does not exist yet; create it and switch the API to it before disabling ${sharedClient} (precondition 1)`,
      { apiClient }
    );
  }
  if (apiClientDoc.disabled) {
    throw new RetirementRefused(`API identity ${apiClient} is disabled`, { apiClient });
  }
  const roleNames = (apiClientDoc.roles || []).map((role) => role.rolename);
  if (!roleNames.includes(API_ROLE)) {
    throw new RetirementRefused(`API identity ${apiClient} does not carry the ${API_ROLE} role`, { apiClient, roleNames });
  }
  if (!apiRole) throw new RetirementRefused(`role ${API_ROLE} does not exist`, { apiClient });
  const missing = REQUIRED_ACLS.filter((required) => !(apiRole.acls || []).some(
    (acl) => acl.acltype === required.acltype && acl.topic === required.topic
  ));
  if (missing.length) {
    throw new RetirementRefused(`role ${API_ROLE} is missing ${missing.length} ACL(s) the API needs`, { missing });
  }

  // Precondition 1: identity proven on the same broker (not a local fixture).
  if (!verification) {
    throw new RetirementRefused(
      `no verification for ${apiClient}; prove the identity on the production broker before disabling ${sharedClient} (precondition 1)`,
      { apiClient }
    );
  }
  if (normalizeUrl(verification.brokerUrl) !== normalizeUrl(targetBrokerUrl)) {
    throw new RetirementRefused(
      'the verification was run against a different broker than the one being retired on',
      { verifiedAgainst: verification.brokerUrl, target: targetBrokerUrl }
    );
  }
  if (verification.client !== apiClient) {
    throw new RetirementRefused(
      `the verification on file is for ${verification.client}, not ${apiClient}`,
      { apiClient, verifiedClient: verification.client }
    );
  }
  const ageDays = (now - new Date(verification.verifiedAt).getTime()) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays > VERIFICATION_MAX_AGE_DAYS) {
    throw new RetirementRefused(
      `the verification for ${apiClient} is ${Number.isFinite(ageDays) ? ageDays.toFixed(1) : 'an unknown number of'} days old; re-run it (max ${VERIFICATION_MAX_AGE_DAYS} days)`,
      { apiClient, verifiedAt: verification.verifiedAt }
    );
  }
  const failedChecks = REQUIRED_CHECKS.filter((name) => !verification.checks || verification.checks[name] !== true);
  if (failedChecks.length) {
    throw new RetirementRefused(
      `the verification did not prove: ${failedChecks.join(', ')} (effective permissions, not declared ones)`,
      { apiClient, checks: verification.checks }
    );
  }

  // Precondition 2: the running API switched and nothing uses the shared identity.
  if (!connections || !Array.isArray(connections.clients)) {
    throw new RetirementRefused(
      'the broker connected-client list was not read, so it is not proven that the API switched identity (precondition 2)',
      { apiClient }
    );
  }
  const underNew = connections.clients.filter((client) => client.username === apiClient && client.connected);
  const underShared = connections.clients.filter((client) => client.username === sharedClient && client.connected);
  if (underNew.length === 0) {
    throw new RetirementRefused(
      `no connected client is authenticated as ${apiClient}; the API has not switched yet (precondition 2)`,
      { apiClient, connected: connections.clients.filter((client) => client.connected).map((client) => `${client.clientId}/${client.username}`) }
    );
  }
  if (underShared.length > 0) {
    throw new RetirementRefused(
      `${underShared.length} client(s) are still connected as ${sharedClient}; retiring now would disconnect them (precondition 2)`,
      { stillConnected: underShared.map((client) => client.clientId) }
    );
  }

  // Precondition 3: named human approver + timestamp.
  if (!approval || !approval.approvedBy || !approval.approvedAt) {
    throw new RetirementRefused(
      'no approval artefact: record who approved this cutover and when (precondition 3)',
      { apiClient }
    );
  }
  const approvalAgeDays = (now - new Date(approval.approvedAt).getTime()) / 86400000;
  if (!Number.isFinite(approvalAgeDays) || approvalAgeDays > APPROVAL_MAX_AGE_DAYS) {
    throw new RetirementRefused('the approval artefact is older than 2 days; get a fresh approval', { approvedAt: approval.approvedAt });
  }

  return { allowed: true, apiClient, ageDays, approvedBy: approval.approvedBy };
}

module.exports = {
  assertRetirementAllowed,
  RetirementRefused,
  API_ROLE,
  DEFAULT_API_CLIENT,
  REQUIRED_ACLS,
  REQUIRED_CHECKS,
  VERIFICATION_MAX_AGE_DAYS,
  APPROVAL_MAX_AGE_DAYS
};
