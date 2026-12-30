const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Get all suppliers
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { search, activeOnly } = req.query;
    const suppliers = await prisma.supplier.findMany({
      where: {
        AND: [
          search ? {
            OR: [
              { name: { contains: search || '', mode: 'insensitive' } },
              { phone: { contains: search || '' } },
              { gstNo: { contains: search || '', mode: 'insensitive' } }
            ]
          } : {},
          activeOnly === 'true' ? { is_active: true } : {}
        ]
      },
      orderBy: { name: 'asc' }
    });
    res.json(suppliers);
  } catch (error) {
    console.error('Error in GET /api/suppliers:', error);
    res.status(500).json({ error: error.message });
  }
});

// Create supplier
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { name, phone, email, gstNo, address, openingBalance } = req.body || {};
    if (typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Supplier name is required' });
    }
    const parsedOpening = openingBalance !== undefined ? Number(openingBalance) : 0;
    if (!Number.isFinite(parsedOpening)) {
      return res.status(400).json({ error: 'openingBalance must be a valid number' });
    }

    const supplier = await prisma.supplier.create({
      data: {
        name: name.trim(),
        phone: phone || null,
        email: email || null,
        gstNo: gstNo || null,
        address: address || null,
        openingBalance: parsedOpening
      }
    });
    res.json(supplier);
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'A supplier with this phone number already exists' });
    }
    res.status(500).json({ error: error.message });
  }
});

// GET /ledger
router.get('/:id/ledger', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const supplier = await prisma.supplier.findUnique({
      where: { id },
      include: {
        purchases: {
          include: { payments: true },
          orderBy: { date: 'asc' }
        },
        purchaseReturns: {
          orderBy: { date: 'asc' }
        }
      }
    });

    if (!supplier) return res.status(404).json({ message: 'Supplier not found' });

    // Construct Ledger
    let transactions = [];

    // 1. Opening Balance (Credit)
    transactions.push({
      date: supplier.createdAt,
      type: 'OPENING_BALANCE',
      description: 'Initial balance at onboard',
      debit: 0,
      credit: supplier.openingBalance
    });

    // 2. Purchases (Stock In) -> Increases what we owe (Credit)
    supplier.purchases.forEach(p => {
      transactions.push({
        date: p.date,
        type: 'PURCHASE',
        reference: p.invoiceNo,
        description: `Purchase Invoice: ${p.invoiceNo}`,
        debit: 0,
        credit: p.grandTotal,
        balanceDue: p.balanceDue,
        id: p.id
      });

      // Payments made against this purchase -> Decreases what we owe (Debit)
      p.payments.forEach(pay => {
        transactions.push({
          date: pay.date,
          type: 'PAYMENT',
          reference: p.invoiceNo,
          description: `Payment for ${p.invoiceNo} (${pay.method})`,
          debit: pay.amount,
          credit: 0,
          id: pay.id
        });
      });
    });

    // 3. Raw Material Purchases (from Recipe & Raw Materials -> Procurement)
    // Only match strictly by supplierId when present; fallback by name ONLY when supplierId IS NULL
    const rawPurchases = await prisma.$queryRaw`
      SELECT id, "invoiceNo", "totalAmount", status, "paymentMode", "paymentStatus", date
      FROM "RawMaterialPurchase"
      WHERE status != 'CANCELLED'
        AND "supplierId" = ${id}
      ORDER BY date ASC
    `;

    rawPurchases.forEach(rmp => {
      if (rmp.status === 'CANCELLED') return;
      const amount = Number(rmp.totalAmount) || 0;
      const statusSuffix = rmp.paymentStatus && rmp.paymentStatus !== 'PAID' ? ` (${rmp.paymentStatus})` : '';
      transactions.push({
        date: rmp.date,
        type: 'PURCHASE',
        reference: rmp.invoiceNo,
        description: `Raw Material Purchase: ${rmp.invoiceNo}${statusSuffix}`,
        debit: 0,
        credit: amount,
        id: rmp.id
      });

      if (rmp.paymentStatus === 'PAID' && amount > 0) {
        transactions.push({
          date: rmp.date,
          type: 'PAYMENT',
          reference: rmp.invoiceNo,
          description: `Payment for ${rmp.invoiceNo} (${rmp.paymentMode || 'CASH'})`,
          debit: amount,
          credit: 0,
          id: `${rmp.id}-pay`
        });
      }
    });

    // 4. Purchase Returns -> Decreases what we owe (Debit)
    supplier.purchaseReturns.forEach(pr => {
      transactions.push({
        date: pr.date,
        type: 'RETURN',
        reference: pr.returnNo,
        description: `Purchase Return: ${pr.returnNo}`,
        debit: pr.totalAmount,
        credit: 0,
        id: pr.id
      });
    });

    // Sort by date (keeping OPENING_BALANCE first, and PURCHASE before PAYMENT on equal timestamps)
    transactions.sort((a, b) => {
      if (a.type === 'OPENING_BALANCE') return -1;
      if (b.type === 'OPENING_BALANCE') return 1;
      const dateA = a.date ? new Date(a.date).getTime() : 0;
      const dateB = b.date ? new Date(b.date).getTime() : 0;
      if (dateA !== dateB) return dateA - dateB;
      if (a.type === 'PURCHASE' && b.type === 'PAYMENT') return -1;
      if (a.type === 'PAYMENT' && b.type === 'PURCHASE') return 1;
      return 0;
    });

    let runningBalance = 0;
    const ledger = transactions.map(t => {
      runningBalance += (t.credit - t.debit);
      return { ...t, balance: runningBalance };
    });

    res.json({
      supplier: { id: supplier.id, name: supplier.name },
      summary: {
        openingBalance: supplier.openingBalance,
        currentBalance: runningBalance
      },
      ledger: ledger.reverse() // Newest first for UI
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /history
router.get('/:id/history', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const history = await prisma.purchase.findMany({
      where: { supplierId: id },
      include: {
        purchaseItems: {
          include: { product: true }
        }
      },
      orderBy: { date: 'desc' }
    });
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /:id
router.get('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const supplier = await prisma.supplier.findUnique({
      where: { id },
      include: {
        purchases: {
          orderBy: { date: 'desc' },
          take: 5
        }
      }
    });
    if (!supplier) return res.status(404).json({ message: 'Supplier not found' });
    res.json(supplier);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update supplier (only update provided fields)
router.put('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, email, gstNo, address, openingBalance, is_active } = req.body || {};
    const data = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return res.status(400).json({ error: 'Supplier name must be a non-empty string' });
      }
      data.name = name.trim();
    }
    if (phone !== undefined) data.phone = phone || null;
    if (email !== undefined) data.email = email || null;
    if (gstNo !== undefined) data.gstNo = gstNo || null;
    if (address !== undefined) data.address = address || null;
    if (openingBalance !== undefined) {
      const parsedOpening = Number(openingBalance);
      if (!Number.isFinite(parsedOpening)) {
        return res.status(400).json({ error: 'openingBalance must be a valid number' });
      }
      data.openingBalance = parsedOpening;
    }
    if (is_active !== undefined) {
      if (typeof is_active !== 'boolean') {
        return res.status(400).json({ error: 'is_active must be a boolean' });
      }
      data.is_active = is_active;
    }

    const supplier = await prisma.supplier.update({
      where: { id },
      data
    });
    res.json(supplier);
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'A supplier with this phone number already exists' });
    }
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Supplier not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Toggle inactive status
router.patch('/:id/status', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { is_active } = req.body || {};

    if (typeof is_active !== 'boolean') {
      return res.status(400).json({ message: 'is_active (boolean) is required' });
    }

    const supplier = await prisma.supplier.update({
      where: { id },
      data: { is_active }
    });
    res.json(supplier);
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Supplier not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Delete supplier (hard delete only if no linked records exist)
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;

    const [
      purchasesCount,
      purchaseOrdersCount,
      purchaseReturnsCount,
      purchasePaymentsCount,
      rawMaterialPurchasesCount
    ] = await Promise.all([
      prisma.purchase.count({ where: { supplierId: id } }),
      prisma.purchaseOrder.count({ where: { supplierId: id } }),
      prisma.purchaseReturn.count({ where: { supplierId: id } }),
      prisma.purchasePayment.count({ where: { supplierId: id } }),
      prisma.rawMaterialPurchase.count({ where: { supplierId: id } })
    ]);

    const totalRefs =
      purchasesCount +
      purchaseOrdersCount +
      purchaseReturnsCount +
      purchasePaymentsCount +
      rawMaterialPurchasesCount;

    if (totalRefs > 0) {
      return res.status(409).json({
        error: 'Cannot delete supplier with existing purchases, orders, returns, payments, or raw material purchases. Please disable them instead.',
        counts: {
          purchases: purchasesCount,
          purchaseOrders: purchaseOrdersCount,
          purchaseReturns: purchaseReturnsCount,
          purchasePayments: purchasePaymentsCount,
          rawMaterialPurchases: rawMaterialPurchasesCount
        }
      });
    }

    await prisma.supplier.delete({
      where: { id }
    });
    res.json({ message: 'Supplier deleted successfully' });
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Supplier not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
