const Apartment = require('../../../models/Apartment');
const OrganizationMember = require('../../../models/OrganizationMember');
const logger = require('../../../config/logger');

exports.getApartmentsByMember = async (req, res) => {
  try {
    if (!req.user || !req.user._id) {
      return res.status(401).json({ message: 'Unauthorized access' });
    }
    
    const userId = req.user._id;

    // Organization staff may not be in apartment.members, so include every
    // unit in portfolios where they have an active staff membership.
    const orgMemberships = await OrganizationMember.find({
      user: userId,
      status: 'active'
    }).select('organization role').lean();
    const orgIds = orgMemberships.map(membership => membership.organization);
    const orgRoles = new Map(
      orgMemberships.map(membership => [String(membership.organization), membership.role])
    );

    const apartmentOr = [
      { members: userId },
      { creator: userId }
    ];
    if (orgIds.length > 0) {
      apartmentOr.push({ organization: { $in: orgIds } });
    }

    const apartments = await Apartment.find({ $or: apartmentOr })
      .populate('creator', 'name email role')
      .populate('members', 'name email role')
      .populate('organization', 'name slug')
      // The room cards in the client render type, device/user counts and ESP
      // status (RoomList.vue). Populating only `name` left every one of those
      // undefined, so rooms listed on an apartment rendered as unidentified,
      // offline, zero-device entries.
      .populate('rooms', 'name type devices users esp_component_connected creator createdAt updatedAt')
      .select('name unitLabel address creator members rooms organization createdAt updatedAt')
      .lean();

    const data = apartments.map((apartment) => ({
      ...apartment,
      accessRole: apartment.organization
        ? `org_${orgRoles.get(String(apartment.organization._id)) || 'member'}`
        : (String(apartment.creator._id || apartment.creator) === String(userId) ? 'unit_owner' : 'unit_resident')
    }));

    // Debugging info
    logger.info('User ID:', userId);
    logger.info('Found apartments:', data.length);

    // Send structured response
    res.status(200).json({
      status: "success",
      message: "Apartments fetched successfully",
      data
    });
    
  } catch (error) {
    logger.error('Error fetching apartments:', error);
    res.status(500).json({ 
      status: "error",
      message: 'Error fetching apartments for the user', 
      error: error.message 
    });
  }
};