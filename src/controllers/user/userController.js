const User = require('../../models/User');

// Get all users (admin access)
exports.getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select('-password');
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching users' });
  }
};

exports.getUserById = async (req, res) => {
  try {
    const userId = req.params.id; // Get the user ID from the request parameters

    // Find the user by ID
    const user = await User.findById(userId).select('-password');

    // Check if the user was found
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching user' });
  }
};

// Delete a user by ID
exports.deleteUser = async (req, res) => {
  try {
    await User.findByIdAndDelete(req.params.id);
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Error deleting user' });
  }
};

// Get all customers
exports.getCustomers = async (req, res) => {
  try {
    const customers = await User.find({ role: 'customer' }).select('-password');
    res.json(customers);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching customers' });
  }
};

// Get all admins
exports.getAdmins = async (req, res) => {
  try {
    const admins = await User.find({ role: 'admin' }).select('-password');
    res.json(admins);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching admins' });
  }
};

// Get all moderators
exports.getModerators = async (req, res) => {
  try {
    const moderators = await User.find({ role: 'moderator' }).select('-password');
    res.json(moderators);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching moderators' });
  }
};

// Get Current User Info
exports.getCurrentUser = async (req, res) => {
  try {
    // "Get current user" must be derived from the token, not a body user ID;
    // otherwise any authenticated user could enumerate other profiles.
    const user = await User.findById(req.user._id).select('-password');

    // If no user is found, return a 404 response
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Respond with the user data
    res.json(user);
  } catch (error) {
    res.status(500).json({ message: 'Error fetching user data' });
  }
};

// Update the authenticated user's own profile.
// Deliberately allow-lists fields: role, active, emailActivated, password, and
// apartment/device/task links must never be mass-assignable from this route.
exports.updateUser = async (req, res) => {
  try {
    if (!req.user?._id) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const updates = {};
    if (req.body.name !== undefined) updates.name = req.body.name;
    if (req.body.contactInfo !== undefined) updates.contactInfo = req.body.contactInfo;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ message: 'No supported profile fields supplied' });
    }

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: updates },
      { new: true, runValidators: true }
    ).select('-password');

    if (!updatedUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json(updatedUser);
  } catch (error) {
    res.status(500).json({ message: 'Error updating user' });
  }
};