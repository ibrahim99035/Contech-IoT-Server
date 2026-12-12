/**
 * Amazon Alexa Smart Home directive handler.
 *
 * Requests are signature-verified and bearer-authenticated before reaching
 * here. All device access and state changes go through voiceControlService.
 */

'use strict';

const crypto = require('crypto');
const voiceControlService = require('../../services/voice/voiceControlService');
const voiceDeviceMapper = require('../../services/voice/voiceDeviceMapper');
const logger = require('../../config/logger');
const { AppError } = require('../../middleware/errorHandler');

function messageId() {
  return crypto.randomUUID();
}

function directiveOf(body) {
  return (body && (body.directive || body.event || body.request)) || null;
}

function response(res, correlationToken, properties) {
  const header = {
    namespace: 'Alexa',
    name: 'Response',
    messageId: messageId(),
    payloadVersion: '3'
  };
  if (correlationToken) header.correlationToken = correlationToken;

  return res.status(200).json({
    event: { header, payload: {} },
    context: { properties: properties || [] }
  });
}

function errorResponse(res, correlationToken, type, message) {
  const header = {
    namespace: 'Alexa',
    name: 'ErrorResponse',
    messageId: messageId(),
    payloadVersion: '3'
  };
  if (correlationToken) header.correlationToken = correlationToken;

  return res.status(200).json({
    event: {
      header,
      payload: { type, message }
    }
  });
}

function alexaErrorType(error) {
  if (error.code === 'DEVICE_NOT_FOUND' || error.code === 'FORBIDDEN') return 'NO_SUCH_ENDPOINT';
  if (error.code === 'DEVICE_OFFLINE') return 'ENDPOINT_UNREACHABLE';
  if (
    error.code === 'DEVICE_NOT_SUPPORTED' ||
    error.code === 'UNSUPPORTED_COMMAND' ||
    error.code === 'INVALID_BRIGHTNESS' ||
    error.code === 'INVALID_COLOR'
  ) {
    return 'NOT_SUPPORTED_IN_CURRENT_MODE';
  }
  return 'INTERNAL_ERROR';
}

async function handleDiscovery(user) {
  const devices = await voiceControlService.listControllableDevices(user);
  return devices.map(({ device, room }) => voiceDeviceMapper.alexaEndpoint(device, room));
}

async function freshProperties(user, endpointId) {
  const { device } = await voiceControlService.getControllableDevice(user, endpointId);
  return voiceDeviceMapper.alexaProperties(device);
}

exports.alexaHandler = async (req, res) => {
  const directive = directiveOf(req.body);
  const header = directive && directive.header;
  const namespace = header && header.namespace;
  const name = header && header.name;
  const correlationToken = header && header.correlationToken;
  const endpointId = directive && directive.endpoint && directive.endpoint.endpointId;
  const user = req.user;
  const io = req.app.get('io');

  if (!header || !namespace || !name) {
    return errorResponse(res, correlationToken, 'INVALID_DIRECTIVE', 'Malformed Alexa directive');
  }

  logger.info('Alexa voice request', {
    namespace,
    name,
    messageId: header.messageId,
    userId: String(user._id),
    endpointId
  });

  try {
    if (namespace === 'Alexa.Discovery' && name === 'Discover') {
      const endpoints = await handleDiscovery(user);
      return res.status(200).json({
        event: {
          header: {
            namespace: 'Alexa.Discovery',
            name: 'Discover.Response',
            messageId: messageId(),
            payloadVersion: '3'
          },
          payload: { endpoints }
        }
      });
    }

    if (namespace === 'Alexa.Authorization' && name === 'AcceptGrant') {
      return response(res, correlationToken, []);
    }

    if (!endpointId) {
      return errorResponse(res, correlationToken, 'INVALID_DIRECTIVE', 'Missing endpointId');
    }

    if (namespace === 'Alexa' && name === 'ReportState') {
      return response(res, correlationToken, await freshProperties(user, endpointId));
    }

    if (namespace === 'Alexa.PowerController' && (name === 'TurnOn' || name === 'TurnOff')) {
      await voiceControlService.executeCommand({
        platform: 'alexa',
        user,
        deviceId: endpointId,
        command: name === 'TurnOn' ? 'on' : 'off',
        params: {},
        requestId: header.messageId,
        io
      });
      return response(res, correlationToken, await freshProperties(user, endpointId));
    }

    if (namespace === 'Alexa.BrightnessController' && name === 'SetBrightness') {
      const brightness = directive.payload && directive.payload.brightness;
      await voiceControlService.executeCommand({
        platform: 'alexa',
        user,
        deviceId: endpointId,
        command: 'brightness',
        params: { brightness },
        requestId: header.messageId,
        io
      });
      return response(res, correlationToken, await freshProperties(user, endpointId));
    }

    if (namespace === 'Alexa.ColorController' && name === 'SetColor') {
      const color = directive.payload && directive.payload.color;
      if (!color || !Number.isFinite(Number(color.hue)) ||
        !Number.isFinite(Number(color.saturation)) ||
        !Number.isFinite(Number(color.brightness))) {
        throw new AppError('Invalid color value', 400, 'INVALID_COLOR');
      }
      const spectrumRgb = voiceDeviceMapper.hsvToRgbInt(
        color.hue,
        color.saturation,
        color.brightness
      );
      await voiceControlService.executeCommand({
        platform: 'alexa',
        user,
        deviceId: endpointId,
        command: 'color',
        params: { color: { spectrumRgb } },
        requestId: header.messageId,
        io
      });
      return response(res, correlationToken, await freshProperties(user, endpointId));
    }

    return errorResponse(res, correlationToken, 'INVALID_DIRECTIVE', 'Unsupported directive');
  } catch (error) {
    logger.warn('Alexa directive failed', {
      namespace,
      name,
      endpointId,
      userId: String(user._id),
      error: error.message
    });
    return errorResponse(res, correlationToken, alexaErrorType(error), 'Request failed');
  }
};
