/**
 * Test-only provisioning stub for suites that are not exercising the real
 * broker. It replaces only the exported service functions on the live module
 * object; production code has no test bypass and the real-broker suite
 * (`test/run-mqtt-provisioning.js`) exercises the real provisioning paths.
 *
 * Install this before `startServer()` in suites that create rooms over HTTP
 * without a Mosquitto+dynsec broker available.
 */

'use strict';

const mqttProvisioning = require('../../src/services/mqttProvisioning');

let installedStub = null;
let failNextError = null;

function installProvisioningStub() {
  if (installedStub) return installedStub;

  const stub = {
    calls: {
      provision: [],
      rotate: [],
      deprovision: [],
      ensureShared: 0,
      ensureApi: 0
    },
    failNext(error) {
      failNextError = error;
    },
    reset() {
      stub.calls.provision.length = 0;
      stub.calls.rotate.length = 0;
      stub.calls.deprovision.length = 0;
      stub.calls.ensureShared = 0;
      stub.calls.ensureApi = 0;
      failNextError = null;
    }
  };

  function maybeFail(roomId, espId) {
    if (!failNextError) return;
    const error = failNextError;
    failNextError = null;
    if (error instanceof Error) throw error;
    throw new mqttProvisioning.ProvisioningRefused(roomId, espId, new Error(String(error)));
  }

  mqttProvisioning.provisionBoard = async (input = {}) => {
    maybeFail(input.roomId, input.espId);
    const username = mqttProvisioning.mqttUsernameForRoom(input.roomId);
    const password = input.password || mqttProvisioning.generateMqttPassword();
    stub.calls.provision.push({ roomId: input.roomId, espId: input.espId, username });
    return {
      username,
      password,
      roleName: mqttProvisioning.mqttRoleNameForRoom(input.roomId),
      fingerprint: mqttProvisioning.boardAclFingerprint(input.roomId, input.espId)
    };
  };

  mqttProvisioning.rotateBoardPassword = async (input = {}) => {
    maybeFail(input.roomId, input.espId);
    stub.calls.rotate.push({ roomId: input.roomId, espId: input.espId });
    return {
      username: mqttProvisioning.mqttUsernameForRoom(input.roomId),
      roleName: mqttProvisioning.mqttRoleNameForRoom(input.roomId),
      fingerprint: mqttProvisioning.boardAclFingerprint(input.roomId, input.espId)
    };
  };

  mqttProvisioning.ensureBoardPassword = async (input = {}) => {
    maybeFail(input.roomId, input.espId);
    stub.calls.rotate.push({ roomId: input.roomId, espId: input.espId });
    return {
      provisioned: false,
      fingerprint: mqttProvisioning.boardAclFingerprint(input.roomId, input.espId)
    };
  };

  mqttProvisioning.verifyBoardProvisioning = async ({ roomId, espId } = {}) => ({
    valid: true,
    fingerprint: mqttProvisioning.boardAclFingerprint(roomId, espId)
  });

  mqttProvisioning.deprovisionBoard = async (input = {}) => {
    stub.calls.deprovision.push({ roomId: input.roomId, username: input.username });
  };

  mqttProvisioning.ensureSharedAccount = async () => {
    stub.calls.ensureShared += 1;
  };

  mqttProvisioning.ensureApiIdentity = async (input = {}) => {
    stub.calls.ensureApi += 1;
    return {
      username: input.username || mqttProvisioning.apiUsername(),
      roleName: mqttProvisioning.API_ROLE,
      fingerprint: 'test-api-identity'
    };
  };

  installedStub = stub;
  return stub;
}

module.exports = { installProvisioningStub };
