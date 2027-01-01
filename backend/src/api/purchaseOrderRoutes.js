const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

const ALLOWED_PO_STATUSES = ['PENDING', 'CONVERTED', 'CANCELLED'];

// Get all purchase orders
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { startDate, endDate, supplierId, status } = req.query;

    const whereClause = {};
    if (startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        return res.status(400).json({ error: 'Invalid date range' });
      }
      whereClause.date = { gte: start, lte: end };
    }
    if (supplierId) whereClause.supplierId = supplierId;
    if (status) {
      if (!ALLOWED_PO_STATUSES.includes(status)) {
        return res.status(400).json({ error: `Invalid status. Allowed values: ${ALLOWED_PO_STATUSES.join(', ')}` });
      }
      whereClause.status = status;
    }

    const parsedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 200)
      : 100;

    const pos = await prisma.purchaseOrder.findMany({
      where: whereClause,
      include: {
        supplier: true,
        poItems: {
          include: { product: true }
        }
      },
      orderBy: { date: 'desc' },
      take: limit
    });

    res.json(pos);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create Purchase Order
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const {
      supplierId,
      supplierName,
      subtotal,
      taxTotal,
      totalDiscount,
      grandTotal,
      expectedDate,
      poItems
    } = req.body || {};

    if (!Array.isArray(poItems) || poItems.length === 0) {
      return res.status(400).json({ error: 'poItems must be a non-empty array' });
    }

    const normalizedItems = [];
    for (let i = 0; i < poItems.length; i++) {
      const item = poItems[i];
      const quantity = Number(item?.quantity);
      const price = Number(item?.price);
      const discount = item?.discount !== undefined ? Number(item.discount) : 0;
      const discountPercent = item?.discountPercent !== undefined ? Number(item.discountPercent) : 0;
      const taxAmount = item?.taxAmount !== undefined ? Number(item.taxAmount) : 0;
      const total = item?.total !== undefined ? Number(item.total) : (quantity * price - discount + taxAmount);

      if (!item?.productId) {
        return res.status(400).json({ error: `Item #${i + 1} requires a productId` });
      }
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a positive quantity` });
      }
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a valid price` });
      }
      if (!Number.isFinite(discount) || !Number.isFinite(discountPercent) || !Number.isFinite(taxAmount) || !Number.isFinite(total)) {
        return res.status(400).json({ error: `Item #${i + 1} has invalid numeric fields` });
      }

      normalizedItems.push({
        productId: item.productId,
        quantity,
        price,
        discount,
        discountPercent,
        taxAmount,
        total
      });
    }

    const parsedSubtotal = Number(subtotal);
    const parsedTaxTotal = Number(taxTotal);
    const parsedTotalDiscount = totalDiscount !== undefined ? Number(totalDiscount) : 0;
    const parsedGrandTotal = Number(grandTotal);

    const calcSubtotal = Number.isFinite(parsedSubtotal) ? parsedSubtotal : normalizedItems.reduce((s, i) => s + i.quantity * i.price, 0);
    const calcTaxTotal = Number.isFinite(parsedTaxTotal) ? parsedTaxTotal : normalizedItems.reduce((s, i) => s + i.taxAmount, 0);
    const calcDiscount = Number.isFinite(parsedTotalDiscount) ? parsedTotalDiscount : 0;
    const calcGrandTotal = Number.isFinite(parsedGrandTotal) ? parsedGrandTotal : (calcSubtotal + calcTaxTotal - calcDiscount);

    let parsedExpectedDate = null;
    if (expectedDate) {
      parsedExpectedDate = new Date(expectedDate);
      if (isNaN(parsedExpectedDate.getTime())) {
        return res.status(400).json({ error: 'Invalid expectedDate' });
      }
    }

    let newPO = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        newPO = await prisma.$transaction(async (tx) => {
          const [maxRow] = await tx.$queryRaw`
            SELECT COALESCE(
              MAX(NULLIF(SUBSTRING("poNumber" FROM '^([0-9]+)$'), '')::INTEGER),
              1000
            ) + 1 AS "nextNo"
            FROM "PurchaseOrder"
          `;
          const poNumber = `${Number(maxRow.nextNo)}`;

          return tx.purchaseOrder.create({
            data: {
              poNumber,
              supplierId: supplierId || null,
              supplierName: supplierName || null,
              subtotal: calcSubtotal,
              taxTotal: calcTaxTotal,
              totalDiscount: calcDiscount,
              grandTotal: calcGrandTotal,
              expectedDate: parsedExpectedDate,
              status: 'PENDING',
              poItems: {
                create: normalizedItems
              }
            },
            include: { poItems: true, supplier: true }
          });
        });
        break;
      } catch (err) {
        if (err.code === 'P2002' && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    res.status(201).json(newPO);
  } catch (error) {
    console.error('Error creating PO:', error);
    const status = error.code === 'P2002' ? 409 : 500;
    res.status(status).json({ error: error.message });
  }
});

// Update Status (Cancel or Convert)
router.patch('/:id/status', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    if (!ALLOWED_PO_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed values: ${ALLOWED_PO_STATUSES.join(', ')}` });
    }

    const updated = await prisma.purchaseOrder.update({
      where: { id },
      data: { status }
    });
    res.json(updated);
  } catch (error) {
    if (error.code === 'P2025') {
      return res.status(404).json({ error: 'Purchase order not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Delete PO (Only if PENDING)
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;

    await prisma.$transaction(async (tx) => {
      const po = await tx.purchaseOrder.findUnique({ where: { id } });
      if (!po) {
        throw Object.assign(new Error('Purchase order not found'), { status: 404 });
      }
      if (po.status !== 'PENDING') {
        throw Object.assign(new Error('Can only delete PENDING orders'), { status: 400 });
      }

      await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: id } });
      await tx.purchaseOrder.delete({ where: { id } });
    });

    res.json({ message: 'PO deleted successfully' });
  } catch (error) {
    const status = error.status || (error.code === 'P2025' ? 404 : 500);
    res.status(status).json({ error: error.message });
  }
});

module.exports = router;
