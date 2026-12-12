/**
 * Translation helpers between Contech devices and assistant payloads.
 * Platform-neutral code lives in voiceControlService; this file only maps
 * shapes so both adapters stay small.
 */

'use strict';

const GOOGLE_TYPE_MAP = {
  light: 'action.devices.types.LIGHT',
  switch: 'action.devices.types.SWITCH',
  outlet: 'action.devices.types.OUTLET'
};

const ALEXA_CATEGORY_MAP = {
  light: 'LIGHT',
  switch: 'SWITCH',
  outlet: 'OUTLET'
};

function deviceType(device) {
  return String(device.type || '').toLowerCase();
}

function uniqueNicknames(device) {
  const names = [device.name, ...(Array.isArray(device.nicknames) ? device.nicknames : [])];
  return Array.from(new Set(names.filter(Boolean)));
}

function googleDevice(device, room) {
  const type = deviceType(device);
  const traits = ['action.devices.traits.OnOff'];
  const attributes = {};

  if (device.capabilities && device.capabilities.brightness) {
    traits.push('action.devices.traits.Brightness');
  }
  if (device.capabilities && device.capabilities.color) {
    traits.push('action.devices.traits.ColorSetting');
    attributes.colorModel = 'rgb';
  }

  return {
    id: String(device._id),
    type: GOOGLE_TYPE_MAP[type] || 'action.devices.types.SWITCH',
    traits,
    name: {
      name: device.name,
      nicknames: uniqueNicknames(device)
    },
    willReportState: false,
    roomHint: room ? room.name : undefined,
    deviceInfo: {
      manufacturer: 'Contech',
      model: device.type,
      hwVersion: '1.0',
      swVersion: '1.0'
    },
    attributes
  };
}

function googleState(device) {
  const state = {
    online: Boolean(device.isOnline),
    on: device.status === 'on'
  };

  if (device.capabilities && device.capabilities.brightness) {
    state.brightness = Number(device.brightness ?? 0);
  }

  if (device.capabilities && device.capabilities.color && device.color &&
    device.color.spectrumRgb !== undefined && device.color.spectrumRgb !== null) {
    state.color = { spectrumRgb: device.color.spectrumRgb };
  }

  return state;
}

function alexaEndpoint(device, room) {
  const type = deviceType(device);
  const capabilities = [
    {
      type: 'AlexaInterface',
      interface: 'Alexa',
      version: '3'
    },
    {
      type: 'AlexaInterface',
      interface: 'Alexa.PowerController',
      version: '3',
      properties: {
        supported: [{ name: 'powerState' }],
        proactivelyReported: true,
        retrievable: true
      }
    }
  ];

  if (device.capabilities && device.capabilities.brightness) {
    capabilities.push({
      type: 'AlexaInterface',
      interface: 'Alexa.BrightnessController',
      version: '3',
      properties: {
        supported: [{ name: 'brightness' }],
        proactivelyReported: true,
        retrievable: true
      }
    });
  }

  if (device.capabilities && device.capabilities.color) {
    capabilities.push({
      type: 'AlexaInterface',
      interface: 'Alexa.ColorController',
      version: '3',
      properties: {
        supported: [{ name: 'color' }],
        proactivelyReported: true,
        retrievable: true
      }
    });
  }

  return {
    endpointId: String(device._id),
    manufacturerName: 'Contech',
    friendlyName: device.name,
    description: room ? `${device.name} in ${room.name}` : device.name,
    displayCategories: [ALEXA_CATEGORY_MAP[type] || 'SWITCH'],
    cookie: {},
    capabilities
  };
}

function hsvToRgbInt(hue, saturation, brightness) {
  const h = ((Number(hue) % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, Number(saturation)));
  const v = Math.max(0, Math.min(1, Number(brightness)));
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;

  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const toByte = (value) => Math.round((value + m) * 255);
  return (toByte(r) << 16) | (toByte(g) << 8) | toByte(b);
}

function rgbIntToHsv(rgb) {
  const value = Number(rgb);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = 60 * (((g - b) / delta) % 6);
    else if (max === g) hue = 60 * (((b - r) / delta) + 2);
    else hue = 60 * (((r - g) / delta) + 4);
  }
  if (hue < 0) hue += 360;

  return {
    hue: Math.round(hue * 100) / 100,
    saturation: max === 0 ? 0 : Math.round((delta / max) * 1000) / 1000,
    brightness: Math.round(max * 1000) / 1000
  };
}

function alexaProperties(device) {
  const now = new Date().toISOString();
  const properties = [
    {
      namespace: 'Alexa.PowerController',
      name: 'powerState',
      value: device.status === 'on' ? 'ON' : 'OFF',
      timeOfSample: now,
      uncertaintyInMilliseconds: 0
    }
  ];

  if (device.capabilities && device.capabilities.brightness) {
    properties.push({
      namespace: 'Alexa.BrightnessController',
      name: 'brightness',
      value: Number(device.brightness ?? 0),
      timeOfSample: now,
      uncertaintyInMilliseconds: 0
    });
  }

  if (device.capabilities && device.capabilities.color) {
    properties.push({
      namespace: 'Alexa.ColorController',
      name: 'color',
      value: device.color && device.color.spectrumRgb !== undefined && device.color.spectrumRgb !== null
        ? rgbIntToHsv(device.color.spectrumRgb)
        : { hue: 0, saturation: 0, brightness: 1 },
      timeOfSample: now,
      uncertaintyInMilliseconds: 0
    });
  }

  return properties;
}

module.exports = {
  deviceType,
  googleDevice,
  googleState,
  alexaEndpoint,
  alexaProperties,
  hsvToRgbInt,
  rgbIntToHsv
};
