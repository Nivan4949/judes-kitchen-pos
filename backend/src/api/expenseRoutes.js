const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Get all expenses
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const expenses = await prisma.expense.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(expenses);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create expense
router.post('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { type, amount, description, date } = req.body || {};

    if (typeof type !== 'string' || type.trim().length === 0) {
      return res.status(400).json({ error: 'Expense type is required' });
    }
    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }
    let parsedDate;
    if (date !== undefined && date !== null && date !== '') {
      parsedDate = new Date(date);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date' });
      }
    }

    const expense = await prisma.expense.create({
      data: {
        type: type.trim(),
        amount: parsedAmount,
        description: description !== undefined && description !== null ? String(description) : null,
        ...(parsedDate ? { date: parsedDate } : {})
      }
    });
    res.json(expense);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update expense
router.put('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { type, amount, description, date } = req.body || {};
    const data = {};

    if (type !== undefined) {
      if (typeof type !== 'string' || type.trim().length === 0) {
        return res.status(400).json({ error: 'Expense type must be a non-empty string' });
      }
      data.type = type.trim();
    }
    if (amount !== undefined) {
      const parsedAmount = Number(amount);
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        return res.status(400).json({ error: 'Amount must be a positive number' });
      }
      data.amount = parsedAmount;
    }
    if (description !== undefined) {
      data.description = description !== null ? String(description) : null;
    }
    if (date !== undefined) {
      const parsedDate = new Date(date);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date' });
      }
      data.date = parsedDate;
    }

    const expense = await prisma.expense.update({
      where: { id },
      data
    });
    res.json(expense);
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Expense not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Delete expense
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.expense.delete({
      where: { id }
    });
    res.json({ message: 'Deleted' });
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Expense not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
