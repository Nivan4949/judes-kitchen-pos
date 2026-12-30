const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');
const crypto = require('crypto');

// List all licenses (Admin only)
router.get('/all', auth(['ADMIN']), async (req, res) => {
    try {
        const licenses = await prisma.license.findMany({
            include: { _count: { select: { devices: true, users: true } } },
            orderBy: { createdAt: 'desc' }
        });
        res.json(licenses);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Generate a new license key (Admin only)
router.post('/generate', auth(['ADMIN']), async (req, res) => {
    const { maxDevices, expiryMonths } = req.body || {};

    const parsedMaxDevices = maxDevices === undefined || maxDevices === null ? 1 : Number(maxDevices);
    const parsedExpiryMonths = expiryMonths === undefined || expiryMonths === null ? 12 : Number(expiryMonths);

    if (!Number.isInteger(parsedMaxDevices) || parsedMaxDevices <= 0) {
        return res.status(400).json({ message: 'maxDevices must be a positive integer' });
    }
    if (!Number.isInteger(parsedExpiryMonths) || parsedExpiryMonths <= 0) {
        return res.status(400).json({ message: 'expiryMonths must be a positive integer' });
    }

    try {
        const key = crypto.randomBytes(8).toString('hex').toUpperCase(); // Example: A1B2C3D4E5F6G7H8
        const expiryDate = new Date();
        expiryDate.setMonth(expiryDate.getMonth() + parsedExpiryMonths);

        const license = await prisma.license.create({
            data: {
                key,
                maxDevices: parsedMaxDevices,
                expiryDate,
                status: 'ACTIVE'
            }
        });

        res.json({ message: 'License key generated successfully', license });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Validate license status
router.post('/validate', async (req, res) => {
    const { key } = req.body || {};

    if (!key || typeof key !== 'string' || !key.trim()) {
        return res.status(400).json({ valid: false, message: 'Valid license key is required' });
    }

    try {
        const license = await prisma.license.findUnique({ 
            where: { key: key.trim() },
            include: { _count: { select: { devices: true } } }
        });

        if (!license) {
            return res.status(404).json({ valid: false, message: 'License not found' });
        }

        const isExpired = new Date(license.expiryDate) < new Date();
        const isActive = license.status === 'ACTIVE' && !isExpired;

        res.json({
            valid: isActive,
            status: license.status,
            isExpired,
            expiryDate: license.expiryDate,
            devicesUsed: license._count.devices,
            maxDevices: license.maxDevices
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
