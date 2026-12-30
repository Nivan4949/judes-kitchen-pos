const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

const handlePrismaError = (res, error) => {
  if (error?.code === 'P2002') {
    return res.status(409).json({ error: 'A customer with that phone or unique field already exists.' });
  }
  if (error?.code === 'P2025') {
    return res.status(404).json({ error: 'Customer not found' });
  }
  if (error?.code === 'P2003') {
    return res.status(409).json({ error: 'Cannot delete customer with linked records.' });
  }
  return res.status(500).json({ error: error.message });
};

// Get all customers
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const { search, activeOnly } = req.query;
    const customers = await prisma.customer.findMany({
      where: {
        AND: [
          search ? {
            OR: [
              { name: { contains: search || '', mode: 'insensitive' } },
              { phone: { contains: search || '', mode: 'insensitive' } },
              { email: { contains: search || '', mode: 'insensitive' } }
            ]
          } : {},
          activeOnly === 'true' ? { is_active: true } : {}
        ]
      },
      orderBy: { name: 'asc' }
    });
    res.json(customers);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Get customer by ID
router.get('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id }
    });
    if (!customer) return res.status(404).json({ message: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Create customer
router.post('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { name, phone, email, creditBalance, loyaltyPoints } = req.body;
    if (!name || typeof name !== 'string' || name.trim() === '') {
      return res.status(400).json({ error: 'Customer name is required' });
    }

    const parsedCredit = creditBalance !== undefined && creditBalance !== '' ? Number(creditBalance) : 0;
    const parsedPoints = loyaltyPoints !== undefined && loyaltyPoints !== '' ? Number(loyaltyPoints) : 0;
    if (!Number.isFinite(parsedCredit) || !Number.isFinite(parsedPoints)) {
      return res.status(400).json({ error: 'creditBalance and loyaltyPoints must be valid numbers' });
    }

    const customer = await prisma.customer.create({
      data: {
        name: name.trim(),
        phone: phone && String(phone).trim() !== '' ? String(phone).trim() : null,
        email: email && String(email).trim() !== '' ? String(email).trim() : null,
        creditBalance: parsedCredit,
        loyaltyPoints: Math.trunc(parsedPoints)
      }
    });
    res.json(customer);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Update customer (partial-safe: only updates provided fields)
router.put('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, email, creditBalance, loyaltyPoints, is_active } = req.body;
    const updateData = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim() === '') {
        return res.status(400).json({ error: 'Customer name cannot be empty' });
      }
      updateData.name = name.trim();
    }
    if (phone !== undefined) {
      updateData.phone = phone && String(phone).trim() !== '' ? String(phone).trim() : null;
    }
    if (email !== undefined) {
      updateData.email = email && String(email).trim() !== '' ? String(email).trim() : null;
    }
    if (creditBalance !== undefined && creditBalance !== '') {
      const parsedCredit = Number(creditBalance);
      if (!Number.isFinite(parsedCredit)) {
        return res.status(400).json({ error: 'creditBalance must be a valid number' });
      }
      updateData.creditBalance = parsedCredit;
    }
    if (loyaltyPoints !== undefined && loyaltyPoints !== '') {
      const parsedPoints = Number(loyaltyPoints);
      if (!Number.isFinite(parsedPoints)) {
        return res.status(400).json({ error: 'loyaltyPoints must be a valid number' });
      }
      updateData.loyaltyPoints = Math.trunc(parsedPoints);
    }
    if (is_active !== undefined) {
      updateData.is_active = Boolean(is_active);
    }

    const customer = await prisma.customer.update({
      where: { id },
      data: updateData
    });
    res.json(customer);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Toggle customer active status
router.put('/inactive/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { is_active } = req.body;
    if (is_active === undefined || typeof is_active !== 'boolean') {
      return res.status(400).json({ message: 'is_active boolean is required' });
    }
    
    const customer = await prisma.customer.update({
      where: { id },
      data: { is_active }
    });
    res.json(customer);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Loyalty Update (Earn Points from outside billing, or manual adjustment)
router.post('/loyalty/update', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { customerId, pointsToAdd, totalSpentToAdd } = req.body;
    
    if (!customerId) return res.status(400).json({ message: 'Customer ID is required' });

    const pts = pointsToAdd !== undefined ? Number(pointsToAdd) : 0;
    const spent = totalSpentToAdd !== undefined ? Number(totalSpentToAdd) : 0;
    if (!Number.isFinite(pts) || !Number.isFinite(spent)) {
      return res.status(400).json({ message: 'pointsToAdd and totalSpentToAdd must be valid numbers' });
    }

    const customer = await prisma.customer.update({
      where: { id: customerId },
      data: {
        loyaltyPoints: { increment: Math.trunc(pts) },
        totalSpent: { increment: spent },
        lastPurchaseDate: new Date()
      }
    });
    
    res.json(customer);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Loyalty Redeem (Manual redeem outside of billing - atomic conditional decrement)
router.post('/loyalty/redeem', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { customerId, pointsToRedeem } = req.body;
    
    const pts = Number(pointsToRedeem);
    if (!customerId || !Number.isFinite(pts) || pts <= 0 || !Number.isInteger(pts)) {
      return res.status(400).json({ message: 'Customer ID and positive integer pointsToRedeem are required' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.customer.updateMany({
        where: {
          id: customerId,
          loyaltyPoints: { gte: pts }
        },
        data: {
          loyaltyPoints: { decrement: pts }
        }
      });

      if (updated.count === 0) {
        const exists = await tx.customer.findUnique({ where: { id: customerId } });
        if (!exists) return { status: 404, message: 'Customer not found' };
        return { status: 400, message: 'Insufficient loyalty points' };
      }

      const updatedCustomer = await tx.customer.findUnique({ where: { id: customerId } });
      return { status: 200, data: updatedCustomer };
    });

    if (result.status !== 200) {
      return res.status(result.status).json({ message: result.message });
    }
    
    res.json(result.data);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Delete customer
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.customer.delete({
      where: { id }
    });
    res.json({ message: 'Customer deleted successfully' });
  } catch (error) {
    handlePrismaError(res, error);
  }
});

module.exports = router;
