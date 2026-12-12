/**
 * Google Smart Home fulfillment.
 *
 * Account linking happens through the OAuth endpoints in voiceRoutes; this
 * handler only receives Google-issued access tokens (see voiceAuth) and
 * delegates all authorization/state changes to voiceControlService.
 */

'use strict';

const voiceControlService = require('../../services/voice/voiceControlService');
const voiceDeviceMapper = require('../../services/voice/voiceDeviceMapper');
const voiceTokenService = require('../../services/voice/voiceTokenService');
const logger = require('../../config/logger');

function requestIdOf(body) {
  return body && body.requestId;
}

function googleError(res, requestId, errorCode, debugString) {
  return res.status(200).json({
    requestId,
    payload: {
      errorCode,
      debugString: debugString || errorCode
    }
  });
}

function mapCommand(execution) {
  const command = execution && execution.command;
  const params = (execution && execution.params) || {};

  if (command === 'action.devices.commands.OnOff') {
    return { command: params.on ? 'on' : 'off', params: {} };
  }
  if (command === 'action.devices.commands.BrightnessAbsolute') {
    return { command: 'brightness', params: { brightness: params.brightness } };
  }
  if (command === 'action.devices.commands.ColorAbsolute') {
    return { command: 'color', params: { color: params.color || {} } };
  }

  return { command: null, params: {} };
}

function mapErrorCode(error) {
  if (error.code === 'DEVICE_OFFLINE') return 'deviceOffline';
  if (error.code === 'DEVICE_NOT_FOUND' || error.code === 'FORBIDDEN') return 'deviceNotFound';
  if (
    error.code === 'DEVICE_NOT_SUPPORTED' ||
    error.code === 'UNSUPPORTED_COMMAND' ||
    error.code === 'INVALID_BRIGHTNESS' ||
    error.code === 'INVALID_COLOR'
  ) {
    return 'functionNotSupported';
  }
  return 'hardError';
}

function successState(state) {
  if (!state.online) return { online: false };
  return state;
}

exports.googleAssistantFulfillment = async (req, res) => {
  const requestId = requestIdOf(req.body);
  const input = req.body && Array.isArray(req.body.inputs) ? req.body.inputs[0] : null;
  const intent = input && input.intent;
  const user = req.user;
  const io = req.app.get('io');

  if (!requestId || !input || !intent) {
    return res.status(400).json({
      success: false,
      message: 'Malformed Google Smart Home request',
      code: 'INVALID_REQUEST'
    });
  }

  logger.info('Google Assistant request', {
    requestId,
    intent,
    userId: String(user._id)
  });

  try {
    if (intent === 'action.devices.SYNC') {
      const devices = await voiceControlService.listControllableDevices(user);
      return res.status(200).json({
        requestId,
        payload: {
          agentUserId: (req.voiceLink && req.voiceLink.agentUserId) || String(user._id),
          devices: devices.map(({ device, room }) => voiceDeviceMapper.googleDevice(device, room))
        }
      });
    }

    if (intent === 'action.devices.QUERY') {
      const requested = (input.payload && input.payload.devices) || [];
      const states = {};

      for (const item of requested) {
        const deviceId = item && item.id;
        if (!deviceId) continue;
        try {
          const state = await voiceControlService.getState(user, deviceId);
          states[deviceId] = { status: 'SUCCESS', ...successState(state) };
        } catch (error) {
          states[deviceId] = {
            status: 'ERROR',
            errorCode: mapErrorCode(error)
          };
        }
      }

      return res.status(200).json({
        requestId,
        payload: { devices: states }
      });
    }

    if (intent === 'action.devices.EXECUTE') {
      const commandGroups = (input.payload && input.payload.commands) || [];
      const results = [];

      for (const group of commandGroups) {
        const devices = (group && group.devices) || [];
        const executions = (group && group.execution) || [];

        for (const item of devices) {
          const deviceId = item && item.id;
          if (!deviceId) continue;

          try {
            if (!Array.isArray(executions) || executions.length === 0) {
              const error = new Error('Missing execution');
              error.code = 'UNSUPPORTED_COMMAND';
              throw error;
            }

            let state = null;
            for (const execution of executions) {
              const mapped = mapCommand(execution);
              if (!mapped.command) {
                const error = new Error('Unsupported command');
                error.code = 'UNSUPPORTED_COMMAND';
                throw error;
              }
              state = await voiceControlService.executeCommand({
                platform: 'google',
                user,
                deviceId,
                command: mapped.command,
                params: mapped.params,
                requestId,
                io
              });
            }

            results.push({
              ids: [deviceId],
              status: 'SUCCESS',
              states: successState(state || {})
            });
          } catch (error) {
            results.push({
              ids: [deviceId],
              status: 'ERROR',
              errorCode: mapErrorCode(error)
            });
          }
        }
      }

      return res.status(200).json({
        requestId,
        payload: { commands: results }
      });
    }

    if (intent === 'action.devices.DISCONNECT') {
      if (req.voiceLink) {
        await voiceTokenService.revokeLink(req.voiceLink._id);
      }
      return res.status(200).json({ requestId, payload: {} });
    }

    return googleError(res, requestId, 'hardError', 'Unsupported intent');
  } catch (error) {
    logger.error('Google Assistant fulfillment failed', {
      requestId,
      intent,
      userId: String(user._id),
      error: error.message
    });
    return googleError(res, requestId, mapErrorCode(error), 'Request failed');
  }
};
