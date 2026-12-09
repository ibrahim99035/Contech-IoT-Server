/**
 * Central authorization service for personal homes and landlord portfolios.
 *
 * Before this layer existed, controllers compared `creator` fields directly.
 * That cannot represent an organization, a property manager, or a resident
 * with a role. Every REST/socket management check should resolve access here.
 */
const Organization = require('../models/Organization');
const OrganizationMember = require('../models/OrganizationMember');
const Apartment = require('../models/Apartment');
const ApartmentMembership = require('../models/ApartmentMembership');
const Room = require('../models/Room');
const Device = require('../models/Device');

const PERMISSIONS = Object.freeze({
  PLATFORM_ADMIN: '*',
  ORG_READ: 'org:read',
  ORG_UPDATE: 'org:update',
  ORG_DELETE: 'org:delete',
  ORG_TRANSFER: 'org:transfer',
  ORG_BILLING: 'org:billing',
  ORG_MEMBER_MANAGE: 'org:member:manage',
  ORG_AUDIT_READ: 'org:audit:read',
  UNIT_READ: 'unit:read',
  UNIT_CREATE: 'unit:create',
  UNIT_UPDATE: 'unit:update',
  UNIT_DELETE: 'unit:delete',
  RESIDENT_MANAGE: 'resident:manage',
  ROOM_MANAGE: 'room:manage',
  DEVICE_MANAGE: 'device:manage',
  DEVICE_CONTROL: 'device:control',
  DEVICE_CONTROL_ALL: 'device:control:all',
  CREDENTIAL_ROTATE: 'credential:rotate'
});

const ORG_ROLE_PERMISSIONS = Object.freeze({
  owner: [
    PERMISSIONS.ORG_READ, PERMISSIONS.ORG_UPDATE, PERMISSIONS.ORG_DELETE,
    PERMISSIONS.ORG_TRANSFER, PERMISSIONS.ORG_BILLING,
    PERMISSIONS.ORG_MEMBER_MANAGE, PERMISSIONS.ORG_AUDIT_READ,
    PERMISSIONS.UNIT_READ, PERMISSIONS.UNIT_CREATE, PERMISSIONS.UNIT_UPDATE,
    PERMISSIONS.UNIT_DELETE, PERMISSIONS.RESIDENT_MANAGE,
    PERMISSIONS.ROOM_MANAGE, PERMISSIONS.DEVICE_MANAGE,
    PERMISSIONS.DEVICE_CONTROL, PERMISSIONS.DEVICE_CONTROL_ALL,
    PERMISSIONS.CREDENTIAL_ROTATE
  ],
  admin: [
    PERMISSIONS.ORG_READ, PERMISSIONS.ORG_UPDATE, PERMISSIONS.ORG_BILLING,
    PERMISSIONS.ORG_MEMBER_MANAGE, PERMISSIONS.ORG_AUDIT_READ,
    PERMISSIONS.UNIT_READ, PERMISSIONS.UNIT_CREATE, PERMISSIONS.UNIT_UPDATE,
    PERMISSIONS.UNIT_DELETE, PERMISSIONS.RESIDENT_MANAGE,
    PERMISSIONS.ROOM_MANAGE, PERMISSIONS.DEVICE_MANAGE,
    PERMISSIONS.DEVICE_CONTROL, PERMISSIONS.DEVICE_CONTROL_ALL,
    PERMISSIONS.CREDENTIAL_ROTATE
  ],
  manager: [
    PERMISSIONS.ORG_READ,
    PERMISSIONS.UNIT_READ, PERMISSIONS.UNIT_CREATE, PERMISSIONS.UNIT_UPDATE,
    PERMISSIONS.UNIT_DELETE, PERMISSIONS.RESIDENT_MANAGE,
    PERMISSIONS.ROOM_MANAGE, PERMISSIONS.DEVICE_MANAGE,
    PERMISSIONS.DEVICE_CONTROL, PERMISSIONS.DEVICE_CONTROL_ALL,
    PERMISSIONS.CREDENTIAL_ROTATE
  ],
  operator: [
    PERMISSIONS.ORG_READ, PERMISSIONS.UNIT_READ,
    PERMISSIONS.DEVICE_CONTROL, PERMISSIONS.DEVICE_CONTROL_ALL
  ],
  viewer: [PERMISSIONS.ORG_READ, PERMISSIONS.UNIT_READ]
});

const UNIT_ROLE_PERMISSIONS = Object.freeze({
  owner: [
    PERMISSIONS.UNIT_READ, PERMISSIONS.UNIT_UPDATE, PERMISSIONS.UNIT_DELETE,
    PERMISSIONS.RESIDENT_MANAGE, PERMISSIONS.ROOM_MANAGE,
    PERMISSIONS.DEVICE_MANAGE, PERMISSIONS.DEVICE_CONTROL,
    PERMISSIONS.DEVICE_CONTROL_ALL, PERMISSIONS.CREDENTIAL_ROTATE
  ],
  manager: [
    PERMISSIONS.UNIT_READ, PERMISSIONS.UNIT_UPDATE,
    PERMISSIONS.RESIDENT_MANAGE, PERMISSIONS.ROOM_MANAGE,
    PERMISSIONS.DEVICE_MANAGE, PERMISSIONS.DEVICE_CONTROL,
    PERMISSIONS.DEVICE_CONTROL_ALL, PERMISSIONS.CREDENTIAL_ROTATE
  ],
  resident: [PERMISSIONS.UNIT_READ, PERMISSIONS.DEVICE_CONTROL],
  viewer: [PERMISSIONS.UNIT_READ]
});

function idEquals(a, b) {
  return a && b && String(a) === String(b);
}

function isPlatformAdmin(user) {
  return user && user.role === 'admin';
}

function permissionsForOrgRole(role) {
  return ORG_ROLE_PERMISSIONS[role] || [];
}

function permissionsForUnitRole(role) {
  return UNIT_ROLE_PERMISSIONS[role] || [];
}

function mergePermissions(...permissionLists) {
  const merged = new Set();
  for (const list of permissionLists) {
    for (const permission of list || []) merged.add(permission);
  }
  return Array.from(merged);
}

function hasPermission(access, permission) {
  if (!access || !permission) return false;
  const permissions = access.permissions || [];
  return permissions.includes(PERMISSIONS.PLATFORM_ADMIN) || permissions.includes(permission);
}

function scopeAppliesToApartment(membership, apartment) {
  if (!membership) return false;
  const scope = membership.scope || { type: 'all' };
  if (!scope.type || scope.type === 'all') return true;
  if (scope.type === 'apartments') {
    return (scope.apartmentIds || []).some(apartmentId => idEquals(apartmentId, apartment._id));
  }
  if (scope.type === 'properties') {
    return Boolean(apartment.property) &&
      (scope.propertyIds || []).some(propertyId => idEquals(propertyId, apartment.property));
  }
  return false;
}

function platformAdminAccess(user, resourceType, extra = {}) {
  return {
    resourceType,
    role: 'platform_admin',
    permissions: [PERMISSIONS.PLATFORM_ADMIN],
    userId: user._id,
    isPlatformAdmin: true,
    ...extra
  };
}

async function resolveOrganizationAccess(user, organizationId) {
  if (!user || !organizationId) return null;
  const organization = await Organization.findById(organizationId);
  if (!organization || organization.status === 'archived') return null;

  if (isPlatformAdmin(user)) {
    return platformAdminAccess(user, 'organization', { organization, organizationId: organization._id });
  }
  if (organization.status !== 'active') return null;

  const membership = await OrganizationMember.findOne({
    organization: organization._id,
    user: user._id,
    status: 'active'
  });

  if (!membership && !idEquals(organization.owner, user._id)) return null;

  const roleName = membership ? membership.role : 'owner';
  return {
    resourceType: 'organization',
    organization,
    organizationId: organization._id,
    membership: membership || null,
    role: `org_${roleName}`,
    roleName,
    orgRole: roleName,
    scope: membership ? (membership.scope || { type: 'all' }) : { type: 'all' },
    permissions: mergePermissions(permissionsForOrgRole(roleName)),
    isPlatformAdmin: false
  };
}

async function resolveApartmentAccess(user, apartmentOrId) {
  if (!user || !apartmentOrId) return null;
  // Always resolve the apartment from the database. Accepting an in-memory
  // object via the `apartmentOrId._id` shortcut risks using a partially-loaded
  // document that is missing `organization` or membership data, which would
  // silently deny access to org-owned units.
  const apartmentId = apartmentOrId._id ? apartmentOrId._id : apartmentOrId;
  const apartment = await Apartment.findById(apartmentId)
    .select('name creator organization property unitLabel address members rooms');

  if (!apartment) return null;

  if (isPlatformAdmin(user)) {
    return platformAdminAccess(user, 'apartment', {
      apartment,
      apartmentId: apartment._id,
      organizationId: apartment.organization || null,
      billingAccount: apartment.organization
        ? { type: 'organization', id: apartment.organization }
        : { type: 'user', id: apartment.creator }
    });
  }

  const unitMembership = await ApartmentMembership.findOne({
    apartment: apartment._id,
    user: user._id,
    status: 'active'
  });

  let orgAccess = null;
  if (apartment.organization) {
    const organization = await Organization.findById(apartment.organization);
    if (!organization || organization.status !== 'active') return null;

    const orgMembership = await OrganizationMember.findOne({
      organization: organization._id,
      user: user._id,
      status: 'active'
    });

    // The portfolio owner can access their units even without an
    // OrganizationMember record, mirroring resolveOrganizationAccess.
    if (!orgMembership && idEquals(organization.owner, user._id)) {
      orgAccess = {
        organization,
        organizationId: organization._id,
        membership: null,
        roleName: 'owner',
        orgRole: 'owner',
        scope: { type: 'all' },
        permissions: permissionsForOrgRole('owner')
      };
    } else if (orgMembership && scopeAppliesToApartment(orgMembership, apartment)) {
      orgAccess = {
        organization,
        organizationId: organization._id,
        membership: orgMembership,
        roleName: orgMembership.role,
        orgRole: orgMembership.role,
        scope: orgMembership.scope || { type: 'all' },
        permissions: permissionsForOrgRole(orgMembership.role)
      };
    }
  }

  let unitAccess = null;
  if (unitMembership) {
    unitAccess = {
      membership: unitMembership,
      roleName: unitMembership.role,
      unitRole: unitMembership.role,
      permissions: permissionsForUnitRole(unitMembership.role)
    };
  } else if (!apartment.organization) {
    // Legacy personal apartments have no membership document until backfill.
    if (idEquals(apartment.creator, user._id)) {
      unitAccess = {
        roleName: 'owner',
        unitRole: 'owner',
        permissions: permissionsForUnitRole('owner'),
        legacy: true
      };
    } else if ((apartment.members || []).some(memberId => idEquals(memberId, user._id))) {
      unitAccess = {
        roleName: 'resident',
        unitRole: 'resident',
        permissions: permissionsForUnitRole('resident'),
        legacy: true
      };
    }
  }

  if (!orgAccess && !unitAccess) return null;

  const role = orgAccess
    ? `org_${orgAccess.orgRole}`
    : `unit_${unitAccess.unitRole}`;

  return {
    resourceType: 'apartment',
    apartment,
    apartmentId: apartment._id,
    organizationId: apartment.organization || null,
    organization: orgAccess ? orgAccess.organization : null,
    membership: orgAccess ? orgAccess.membership : (unitAccess && unitAccess.membership) || null,
    role,
    roleName: orgAccess ? orgAccess.orgRole : unitAccess.unitRole,
    orgRole: orgAccess ? orgAccess.orgRole : null,
    unitRole: unitAccess ? unitAccess.unitRole : null,
    scope: orgAccess ? orgAccess.scope : { type: 'all' },
    permissions: mergePermissions(
      orgAccess ? orgAccess.permissions : [],
      unitAccess ? unitAccess.permissions : []
    ),
    billingAccount: apartment.organization
      ? { type: 'organization', id: apartment.organization }
      : { type: 'user', id: apartment.creator },
    isPlatformAdmin: false
  };
}

async function resolveRoomAccess(user, roomOrId) {
  if (!user || !roomOrId) return null;
  // Always resolve via a string ID. A Mongoose ObjectId is a Buffer whose
  // `_id` property is itself, so the `roomOrId._id ? roomOrId : findById`
  // shortcut would incorrectly use the ObjectId as the room document.
  const roomId = String(roomOrId._id || roomOrId);
  const room = await Room.findById(roomId).select('name creator apartment users devices');

  if (!room) {
    return null;
  }

  if (!room.apartment) {
    return null;
  }

  const apartmentAccess = await resolveApartmentAccess(user, room.apartment);
  if (!apartmentAccess) return null;

  // Residents only see rooms they have been explicitly assigned to, or rooms
  // they created. Portfolio staff and unit owner/manager/viewer roles see every
  // room in their scope; their route-level permission still controls writes.
  const canSeeAllRooms = apartmentAccess.isPlatformAdmin ||
    Boolean(apartmentAccess.orgRole) ||
    ['owner', 'manager', 'viewer'].includes(apartmentAccess.unitRole);
  if (!canSeeAllRooms) {
    const isAssigned = (room.users || []).some(userId => idEquals(userId, user._id));
    const isRoomCreator = idEquals(room.creator, user._id);
    if (!isAssigned && !isRoomCreator) return null;
  }

  return {
    ...apartmentAccess,
    resourceType: 'room',
    room,
    roomId: room._id
  };
}

async function resolveDeviceAccess(user, deviceOrId) {
  if (!user || !deviceOrId) return null;
  // Always resolve via a string ID. A Mongoose ObjectId is a Buffer whose
  // `_id` property is itself, so the `deviceOrId._id ? deviceOrId : findById`
  // shortcut would incorrectly use the ObjectId as the device document.
  const deviceId = String(deviceOrId._id || deviceOrId);
  const device = await Device.findById(deviceId).select('name creator room users');

  if (!device) {
    return null;
  }

  const roomAccess = await resolveRoomAccess(user, device.room);
  if (!roomAccess) {
    return null;
  }

  const canSeeAllDevices = hasPermission(roomAccess, PERMISSIONS.DEVICE_CONTROL_ALL) ||
    roomAccess.isPlatformAdmin ||
    Boolean(roomAccess.orgRole) ||
    ['owner', 'manager', 'viewer'].includes(roomAccess.unitRole);

  if (canSeeAllDevices) {
    return { ...roomAccess, resourceType: 'device', device, deviceId: device._id };
  }

  const isAssigned = (device.users || []).some(userId => idEquals(userId, user._id));
  const isDeviceCreator = idEquals(device.creator, user._id);
  if (!isAssigned && !isDeviceCreator) return null;

  return {
    ...roomAccess,
    resourceType: 'device',
    device,
    deviceId: device._id
  };
}

module.exports = {
  PERMISSIONS,
  ORG_ROLE_PERMISSIONS,
  UNIT_ROLE_PERMISSIONS,
  permissionsForOrgRole,
  permissionsForUnitRole,
  mergePermissions,
  hasPermission,
  resolveOrganizationAccess,
  resolveApartmentAccess,
  resolveRoomAccess,
  resolveDeviceAccess
};
