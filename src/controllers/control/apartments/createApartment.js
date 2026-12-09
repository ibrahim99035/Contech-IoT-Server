const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const { apartmentSchema } = require('../../../validation/apartmentValidation');
const accessService = require('../../../services/accessService');
const unitController = require('../../organizations/unitController');
const features = require('../../../config/features');

exports.createApartment = async (req, res) => {
  let session = null;
  let useTransaction = false;

  try {
    // The creator is the authenticated caller, never a body field. Validate the
    // caller-supplied part only, then bind the identity from the token.
    const { creator: _ignoredCreator, ...body } = req.body;
    const { error } = apartmentSchema.validate(body);
    if (error) {
      return res.status(400).json({ message: error.details[0].message });
    }

    // Organization-backed units are created through the portfolio service so
    // membership, audit, and the org plan are applied consistently.
    if (body.organizationId) {
      if (!features.isOrgManagementEnabled()) {
        return res.status(404).json({
          success: false,
          message: 'Organization management is not enabled',
          code: 'ORG_MANAGEMENT_DISABLED'
        });
      }
      const access = await accessService.resolveOrganizationAccess(req.user, body.organizationId);
      if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.UNIT_CREATE)) {
        return res.status(403).json({
          success: false,
          message: 'You do not have permission to create units in this portfolio',
          code: 'FORBIDDEN'
        });
      }

      const apartment = await unitController.createUnitDocument({
        req,
        organization: access.organization,
        input: {
          name: body.name,
          unitLabel: body.unitLabel,
          address: body.address,
          propertyId: body.propertyId
        },
        source: 'admin'
      });

      return res.status(201).json({
        success: true,
        data: unitController.unitView(apartment),
        message: 'Apartment created successfully'
      });
    }

    const creatorId = String(req.user._id);

    try {
      session = await mongoose.startSession();
      session.startTransaction();
      useTransaction = true;
    } catch (e) {
      session = null;
      useTransaction = false;
    }

    const apartmentData = {
      name: body.name,
      unitLabel: body.unitLabel || undefined,
      address: body.address || undefined,
      creator: req.user._id,
      members: [...new Set([creatorId, ...(body.members || [])])]
    };

    let apartment;
    if (useTransaction && session) {
      try {
        apartment = await Apartment.create([apartmentData], { session });
        await User.findByIdAndUpdate(req.user._id, { $push: { apartments: apartment[0]._id } }, { session });
        await session.commitTransaction();
        session.endSession();
        apartment = apartment[0];
      } catch (txError) {
        if (session.inTransaction()) {
          await session.abortTransaction();
        }
        session.endSession();
        // Fallback without transaction if standalone MongoDB doesn't support transactions
        apartment = await Apartment.create(apartmentData);
        await User.findByIdAndUpdate(req.user._id, { $push: { apartments: apartment._id } });
      }
    } else {
      apartment = await Apartment.create(apartmentData);
      await User.findByIdAndUpdate(req.user._id, { $push: { apartments: apartment._id } });
    }

    // New personal apartments get an explicit owner membership. Legacy
    // apartments are covered by the backfill script and the access-service
    // fallback until it runs.
    await ApartmentMembership.updateOne(
      { apartment: apartment._id, user: req.user._id },
      {
        $setOnInsert: {
          apartment: apartment._id,
          user: req.user._id,
          role: 'owner',
          status: 'active',
          source: 'creator',
          joinedAt: new Date()
        }
      },
      { upsert: true }
    );

    return res.status(201).json({
      success: true,
      data: apartment,
      message: 'Apartment created successfully'
    });
  } catch (error) {
    if (session && session.inTransaction()) {
      await session.abortTransaction();
      session.endSession();
    }
    return res.status(500).json({ message: 'Error creating apartment', error: error.message });
  }
};
