const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');
const { getDateRange } = require('../utils/dateUtil');

// Create new purchase return (Debit Note)
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const {
      purchaseId,
      supplierId,
      supplierName,
      returnItems,
      subtotal,
      taxTotal,
      totalAmount,
      reason,
      date
    } = req.body || {};

    if (!Array.isArray(returnItems) || returnItems.length === 0) {
      return res.status(400).json({ error: 'returnItems must be a non-empty array' });
    }

    const normalizedItems = [];
    for (let i = 0; i < returnItems.length; i++) {
      const item = returnItems[i];
      const quantity = Number(item?.quantity);
      const price = Number(item?.price);
      const taxAmount = item?.taxAmount !== undefined ? Number(item.taxAmount) : 0;
      const total = item?.total !== undefined ? Number(item.total) : (quantity * price + taxAmount);

      if (!item?.productId) {
        return res.status(400).json({ error: `Item #${i + 1} requires a productId` });
      }
      if (!Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a positive quantity` });
      }
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a valid price` });
      }
      if (!Number.isFinite(taxAmount) || taxAmount < 0 || !Number.isFinite(total) || total < 0) {
        return res.status(400).json({ error: `Item #${i + 1} has invalid tax or total amount` });
      }

      normalizedItems.push({
        productId: item.productId,
        quantity,
        price,
        taxAmount,
        total
      });
    }

    const computedSubtotal = subtotal !== undefined
      ? Number(subtotal)
      : normalizedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
    const computedTaxTotal = taxTotal !== undefined
      ? Number(taxTotal)
      : normalizedItems.reduce((sum, item) => sum + item.taxAmount, 0);
    const computedTotalAmount = totalAmount !== undefined
      ? Number(totalAmount)
      : normalizedItems.reduce((sum, item) => sum + item.total, 0);

    if (!Number.isFinite(computedSubtotal) || !Number.isFinite(computedTaxTotal) || !Number.isFinite(computedTotalAmount) || computedTotalAmount < 0) {
      return res.status(400).json({ error: 'Invalid return totals' });
    }

    const returnDate = date ? new Date(date) : new Date();
    if (isNaN(returnDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date' });
    }

    // Aggregate required quantities per product to validate stock accurately
    const qtyByProduct = new Map();
    for (const item of normalizedItems) {
      qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) || 0) + item.quantity);
    }

    let purchaseReturn = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        purchaseReturn = await prisma.$transaction(async (tx) => {
          // 1. Validate products and sufficient stock inside transaction
          for (const [productId, requiredQty] of qtyByProduct.entries()) {
            const product = await tx.product.findUnique({ where: { id: productId } });
            if (!product) {
              throw Object.assign(new Error(`Product ${productId} not found`), { status: 404 });
            }
            if (product.stockQuantity < requiredQty) {
              throw Object.assign(
                new Error(`Insufficient stock for "${product.name}": available ${product.stockQuantity}, returning ${requiredQty}`),
                { status: 400 }
              );
            }
          }

          // 2. Validate linked purchase if supplied
          let linkedPurchase = null;
          if (purchaseId) {
            linkedPurchase = await tx.purchase.findUnique({ where: { id: purchaseId } });
            if (!linkedPurchase) {
              throw Object.assign(new Error('Referenced purchase not found'), { status: 404 });
            }
          }

          // 3. Collision-safe sequential Return Number
          const [maxRow] = await tx.$queryRaw`
            SELECT COALESCE(
              MAX(NULLIF(SUBSTRING("returnNo" FROM '^([0-9]+)$'), '')::INTEGER),
              1000
            ) + 1 AS "nextNo"
            FROM "PurchaseReturn"
          `;
          const returnNo = `${Number(maxRow.nextNo)}`;

          // 4. Create the Purchase Return with items
          const newReturn = await tx.purchaseReturn.create({
            data: {
              returnNo,
              purchaseId: purchaseId || null,
              supplierId: supplierId || linkedPurchase?.supplierId || null,
              supplierName: supplierName || linkedPurchase?.supplierName || null,
              subtotal: computedSubtotal,
              taxTotal: computedTaxTotal,
              totalAmount: computedTotalAmount,
              reason: reason || null,
              date: returnDate,
              status: 'COMPLETED',
              returnItems: {
                create: normalizedItems
              }
            },
            include: { returnItems: true }
          });

          // 5. Inventory Updates
          for (const item of normalizedItems) {
            await tx.product.update({
              where: { id: item.productId },
              data: { stockQuantity: { decrement: item.quantity } }
            });
            await tx.inventoryLog.create({
              data: {
                productId: item.productId,
                type: 'OUT',
                quantity: item.quantity,
                reason: `Purchase Return ${returnNo}`
              }
            });
          }

          // 6. Reduce linked purchase balanceDue / update paymentStatus
          if (linkedPurchase) {
            const newBalanceDue = Math.max(0, Number(linkedPurchase.balanceDue) - computedTotalAmount);
            const newPaymentStatus = newBalanceDue <= 0.01
              ? 'PAID'
              : (Number(linkedPurchase.amountPaid) > 0 ? 'PARTIAL' : 'PENDING');

            await tx.purchase.update({
              where: { id: linkedPurchase.id },
              data: {
                balanceDue: newBalanceDue,
                paymentStatus: newPaymentStatus
              }
            });
          }

          return newReturn;
        }, { timeout: 15000 });
        break;
      } catch (err) {
        if (err.code === 'P2002' && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    res.json(purchaseReturn);
  } catch (error) {
    console.error('Purchase Return Error:', error);
    const status = error.status || (error.code === 'P2002' ? 409 : 500);
    res.status(status).json({ error: error.message });
  }
});

// Get all purchase returns with filtering
router.get('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { startDate, endDate, filter, timezoneOffset } = req.query;
    const tz = parseInt(timezoneOffset || 0, 10) || 0;
    const hasDateFilter = Boolean(filter || (startDate && endDate));
    const dateRange = hasDateFilter
      ? getDateRange(filter || 'Custom', startDate, endDate, tz)
      : null;

    let returns;
    try {
      returns = await prisma.purchaseReturn.findMany({
        where: dateRange ? { date: dateRange } : {},
        include: {
          purchase: true,
          returnItems: {
            include: {
              product: true
            }
          }
        },
        orderBy: { date: 'desc' }
      });
    } catch (dateErr) {
      returns = await prisma.purchaseReturn.findMany({
        where: dateRange ? { createdAt: dateRange } : {},
        include: {
          purchase: true,
          returnItems: {
            include: {
              product: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      });
    }

    // Calculate summaries
    const summary = {
      totalReturns: returns.reduce((sum, r) => sum + r.totalAmount, 0),
      count: returns.length,
      totalTax: returns.reduce((sum, r) => sum + r.taxTotal, 0)
    };

    res.json({ details: returns, summary });
  } catch (error) {
    console.error('Fetch Purchase Returns Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get single return details
router.get('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const purchaseReturn = await prisma.purchaseReturn.findUnique({
      where: { id },
      include: {
        purchase: true,
        returnItems: {
          include: {
            product: true
          }
        }
      }
    });

    if (!purchaseReturn) {
      return res.status(404).json({ error: 'Purchase return not found' });
    }

    res.json(purchaseReturn);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
