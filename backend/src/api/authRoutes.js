const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const auth = require('../middleware/auth');
const { getJwtSecret } = auth;

const handlePrismaError = (res, error, fallbackMessage = 'Internal server error') => {
  if (error && error.statusCode === 500) {
    return res.status(500).json({ message: fallbackMessage });
  }
  if (error && error.code === 'P2002') {
    return res.status(409).json({ message: 'Resource already exists' });
  }
  if (error && error.code === 'P2025') {
    return res.status(404).json({ message: 'Record not found' });
  }
  return res.status(500).json({ error: error ? error.message : fallbackMessage });
};

router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};

  if (!username || typeof username !== 'string' || !password || typeof password !== 'string') {
    return res.status(400).json({ message: 'Username and password are required' });
  }
  
  try {
    let user = await prisma.user.findUnique({ 
      where: { username },
      include: { license: true }
    });

    // AUTO-BOOTSTRAP: If database is empty, create a default admin
    if (!user) {
      const userCount = await prisma.user.count();
      if (userCount === 0 && username === 'admin') {
        console.log('Empty Database Detected: Bootstrapping default admin...');
        const hashedPassword = await bcrypt.hash('admin123', 10);
        user = await prisma.user.create({
          data: {
            name: 'Default Admin',
            username: 'admin',
            password: hashedPassword,
            role: 'ADMIN'
          },
          include: { license: true }
        });
      }
    }

    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials. User not found.' });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials. Password mismatch.' });
    }

    const token = jwt.sign(
      { id: user.id, name: user.name, username: user.username, role: user.role, licenseId: user.licenseId }, 
      getJwtSecret(),
      { expiresIn: '7d' }
    );

    // Record Login Activity
    await prisma.userActivity.create({
      data: { userId: user.id, type: 'LOGIN' }
    }).catch(err => console.error('Activity Log Error:', err));

    res.json({ 
      token, 
      user: { id: user.id, name: user.name, username: user.username, role: user.role, permissions: user.permissions } 
    });
  } catch (error) {
    console.error('CRITICAL LOGIN ERROR:', error);
    return handlePrismaError(res, error, 'Internal Server Error');
  }
});

// Device Registration Request
router.post('/register-device', async (req, res) => {
  const { deviceId, name, licenseKey } = req.body || {};

  if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
    return res.status(400).json({ message: 'Valid deviceId is required' });
  }
  if (!licenseKey || typeof licenseKey !== 'string' || !licenseKey.trim()) {
    return res.status(400).json({ message: 'Valid licenseKey is required' });
  }
  if (name !== undefined && name !== null && typeof name !== 'string') {
    return res.status(400).json({ message: 'Device name must be a string' });
  }

  const normalizedDeviceId = deviceId.trim();
  const normalizedKey = licenseKey.trim();

  try {
    const license = await prisma.license.findUnique({ 
      where: { key: normalizedKey },
      include: { devices: true }
    });

    if (!license || license.status !== 'ACTIVE') {
      return res.status(404).json({ message: 'Invalid or inactive license key' });
    }

    if (new Date(license.expiryDate) < new Date()) {
      return res.status(403).json({ message: 'License has expired' });
    }

    const existingDevice = await prisma.device.findUnique({
      where: { deviceId: normalizedDeviceId }
    });

    if (existingDevice && existingDevice.licenseId && existingDevice.licenseId !== license.id) {
      return res.status(409).json({ message: 'Device is already registered under a different license' });
    }

    let device;
    if (existingDevice) {
      // Allow re-registering an already-registered device against the same license
      if (!existingDevice.licenseId && license.devices.length >= license.maxDevices) {
        return res.status(403).json({ message: 'Maximum device limit reached for this license' });
      }
      device = await prisma.device.update({
        where: { deviceId: normalizedDeviceId },
        data: {
          ...(name !== undefined ? { name } : {}),
          licenseId: license.id
        }
      });
    } else {
      if (license.devices.length >= license.maxDevices) {
        return res.status(403).json({ message: 'Maximum device limit reached for this license' });
      }
      device = await prisma.device.create({
        data: {
          deviceId: normalizedDeviceId,
          name: name ?? null,
          licenseId: license.id
        }
      });
    }

    res.json({ message: 'Device registration request sent. Please contact Admin for authorization.', device });
  } catch (error) {
    return handlePrismaError(res, error);
  }
});

// Change Password (Self-service or Admin)
router.post('/change-password', auth(), async (req, res) => {
  const { userId, currentPassword, newPassword } = req.body || {};
  const targetUserId = userId || req.user.id;

  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ message: 'New password must be at least 6 characters long' });
  }

  if (req.user.id !== targetUserId && req.user.role !== 'ADMIN') {
    return res.status(403).json({ message: 'Unauthorized. You can only change your own password.' });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: targetUserId }
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found in system' });
    }

    if (req.user.id === targetUserId || req.user.role !== 'ADMIN') {
      if (!currentPassword || typeof currentPassword !== 'string') {
        return res.status(400).json({ message: 'Current password is required' });
      }
      const isMatch = await bcrypt.compare(currentPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({ message: 'Incorrect current password' });
      }
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword }
    });

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    console.error('Password Update Error:', error);
    return handlePrismaError(res, error);
  }
});

// Admin Reset Password (Admin only)
router.post('/admin/reset-password', auth(['ADMIN']), async (req, res) => {
  const { targetUserId, newPassword } = req.body || {};

  if (!targetUserId || typeof targetUserId !== 'string') {
    return res.status(400).json({ message: 'targetUserId is required' });
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ message: 'New password must be at least 6 characters long' });
  }

  try {
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: targetUserId },
      data: { password: hashedPassword }
    });

    res.json({ message: 'User password reset successfully' });
  } catch (error) {
    return handlePrismaError(res, error);
  }
});

// Create new user (Admin only)
router.post('/users', auth(['ADMIN']), async (req, res) => {
  const { name, username, password, role, permissions } = req.body || {};

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ message: 'Name is required' });
  }
  if (!username || typeof username !== 'string' || !username.trim()) {
    return res.status(400).json({ message: 'Username is required' });
  }
  if (!password || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters long' });
  }

  try {
    const existingUser = await prisma.user.findUnique({ where: { username: username.trim() } });
    if (existingUser) {
      return res.status(409).json({ message: 'Username already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = await prisma.user.create({
      data: {
        name: name.trim(),
        username: username.trim(),
        password: hashedPassword,
        role: role || 'CASHIER',
        permissions: permissions || null
      }
    });

    res.status(201).json({ 
      message: 'User created successfully', 
      user: { id: newUser.id, name: newUser.name, username: newUser.username, role: newUser.role } 
    });
  } catch (error) {
    console.error('User Creation Error:', error);
    return handlePrismaError(res, error);
  }
});

// Get all users (Admin only, for user selection)
router.get('/users', auth(['ADMIN']), async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      select: { id: true, name: true, username: true, role: true, permissions: true }
    });
    res.json(users);
  } catch (error) {
    return handlePrismaError(res, error);
  }
});

// Update User Profile & Permissions (Admin only)
router.put('/users/:id', auth(['ADMIN']), async (req, res) => {
  const { id } = req.params;
  const { name, role, permissions } = req.body || {};
  
  try {
    const dataToUpdate = {};
    if (name !== undefined) dataToUpdate.name = name;
    if (role !== undefined) dataToUpdate.role = role;
    if (permissions !== undefined) dataToUpdate.permissions = permissions;

    const updatedUser = await prisma.user.update({
      where: { id },
      data: dataToUpdate
    });

    res.json({ 
      message: 'User updated successfully', 
      user: { 
        id: updatedUser.id, 
        name: updatedUser.name, 
        role: updatedUser.role,
        permissions: updatedUser.permissions 
      } 
    });
  } catch (error) {
    return handlePrismaError(res, error);
  }
});

// Delete User (Admin only)
router.delete('/users/:id', auth(['ADMIN']), async (req, res) => {
  const { id } = req.params;
  
  try {
    if (id === req.user.id) {
      return res.status(400).json({ message: 'Self-deletion is not allowed. Safety first!' });
    }

    const existingUser = await prisma.user.findUnique({ where: { id } });
    if (!existingUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Clean up relations to avoid Prisma constraint errors
    // 1. Delete associated user activities
    await prisma.userActivity.deleteMany({
      where: { userId: id }
    });

    // 2. Unlink any orders created by this user
    if (prisma.order) {
      await prisma.order.updateMany({
        where: { creatorId: id },
        data: { creatorId: null }
      });
    }

    // 3. Unlink any devices associated with this user
    if (prisma.device) {
      await prisma.device.updateMany({
        where: { userId: id },
        data: { userId: null }
      });
    }

    // 4. Finally delete the user
    await prisma.user.delete({
      where: { id }
    });

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('User Delete Error:', error);
    return handlePrismaError(res, error);
  }
});

// Logout (Record activity)
router.post('/logout', auth(), async (req, res) => {
  try {
    await prisma.userActivity.create({
      data: { userId: req.user.id, type: 'LOGOUT' }
    });
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    return handlePrismaError(res, error);
  }
});

module.exports = router;
