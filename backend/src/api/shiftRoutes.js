const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Get active shift for a cashier
router.get('/active', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const activeShift = await prisma.shift.findFirst({
      where: {
        cashierId: req.user.id,
        status: 'OPEN'
      }
    });
    
    if (!activeShift) {
      return res.json({ active: false });
    }

    // Calculate live totals for the active shift
    const stats = await getShiftStats(activeShift.cashierId, activeShift.openingTime);
    const expectedClosingCash = activeShift.openingCash + stats.cashSales - stats.expenses - stats.refunds;
    res.json({
      active: true,
      shift: {
        ...activeShift,
        ...stats,
        expectedClosingCash
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all shift closing reports (Admin/Manager only)
router.get('/history', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const shifts = await prisma.shift.findMany({
      orderBy: {
        openingTime: 'desc'
      }
    });
    res.json(shifts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Open a new shift
router.post('/open', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { openingCash } = req.body;
  const parsedOpeningCash = Number(openingCash);
  if (openingCash === undefined || openingCash === null || openingCash === '' || !Number.isFinite(parsedOpeningCash) || parsedOpeningCash < 0) {
    return res.status(400).json({ error: 'Valid non-negative opening cash is required' });
  }

  try {
    // Check if shift is already open for this user
    const existing = await prisma.shift.findFirst({
      where: {
        cashierId: req.user.id,
        status: 'OPEN'
      }
    });

    if (existing) {
      return res.status(400).json({ error: 'A shift is already open for this user.' });
    }

    const newShift = await prisma.shift.create({
      data: {
        cashierId: req.user.id,
        cashierName: req.user.name || req.user.username || 'Cashier',
        openingCash: parsedOpeningCash,
        status: 'OPEN'
      }
    });

    res.json(newShift);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Close active shift
router.post('/close', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { actualClosingCash, notes } = req.body;
  const parsedClosingCash = Number(actualClosingCash);

  if (actualClosingCash === undefined || actualClosingCash === null || actualClosingCash === '' || !Number.isFinite(parsedClosingCash) || parsedClosingCash < 0) {
    return res.status(400).json({ error: 'Valid non-negative actual closing cash is required' });
  }

  try {
    const activeShift = await prisma.shift.findFirst({
      where: {
        cashierId: req.user.id,
        status: 'OPEN'
      }
    });

    if (!activeShift) {
      return res.status(404).json({ error: 'No active shift found to close' });
    }

    const stats = await getShiftStats(activeShift.cashierId, activeShift.openingTime);
    const expectedClosingCash = activeShift.openingCash + stats.cashSales - stats.expenses - stats.refunds;
    const differenceAmount = parsedClosingCash - expectedClosingCash;

    const closedShift = await prisma.shift.update({
      where: { id: activeShift.id },
      data: {
        status: 'CLOSED',
        closingTime: new Date(),
        cashSales: stats.cashSales,
        upiSales: stats.upiSales,
        cardSales: stats.cardSales,
        creditSales: stats.creditSales,
        expenses: stats.expenses,
        refunds: stats.refunds,
        discounts: stats.discounts,
        expectedClosingCash,
        actualClosingCash: parsedClosingCash,
        differenceAmount,
        notes: notes || null
      }
    });

    res.json(closedShift);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper to calculate sales, expenses, discounts, and refunds for a shift time window
async function getShiftStats(cashierId, openingTime) {
  // 1. Get valid orders created by this cashier during shift
  const orders = await prisma.order.findMany({
    where: {
      creatorId: cashierId,
      createdAt: { gte: openingTime },
      status: { notIn: ['PENDING_APPROVAL', 'CANCELLED'] }
    },
    include: {
      payments: true
    }
  });

  let cashSales = 0;
  let upiSales = 0;
  let cardSales = 0;
  let creditSales = 0;
  let discounts = 0;

  orders.forEach(order => {
    discounts += order.discount || 0;
    creditSales += order.balance || 0;

    order.payments.forEach(payment => {
      if (payment.status === 'SUCCESS') {
        const method = (payment.method || '').toUpperCase();
        if (method === 'CASH') cashSales += payment.amount;
        else if (method === 'UPI') upiSales += payment.amount;
        else if (method === 'CARD') cardSales += payment.amount;
      }
    });
  });

  // Also include credit settlement payments collected during this shift for earlier orders
  const priorOrderSettlements = await prisma.payment.findMany({
    where: {
      createdAt: { gte: openingTime },
      status: 'SUCCESS',
      order: {
        creatorId: cashierId,
        createdAt: { lt: openingTime },
        status: { notIn: ['PENDING_APPROVAL', 'CANCELLED'] }
      }
    }
  });

  priorOrderSettlements.forEach(payment => {
    const method = (payment.method || '').toUpperCase();
    if (method === 'CASH') cashSales += payment.amount;
    else if (method === 'UPI') upiSales += payment.amount;
    else if (method === 'CARD') cardSales += payment.amount;
  });

  // 2. Get non-discount expenses recorded after shift opening (paid from drawer cash)
  const expensesList = await prisma.expense.findMany({
    where: {
      createdAt: { gte: openingTime },
      type: { not: 'Discount' }
    }
  });
  const expenses = expensesList.reduce((sum, e) => sum + e.amount, 0);

  // 3. Get refunds (e.g. sales returns with cash refund)
  const refundsList = await prisma.salesReturn.findMany({
    where: {
      createdAt: { gte: openingTime }
    }
  });
  const refunds = refundsList.reduce((sum, r) => sum + r.totalAmount, 0);

  return {
    cashSales,
    upiSales,
    cardSales,
    creditSales,
    expenses,
    refunds,
    discounts
  };
}

module.exports = router;
