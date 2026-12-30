const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');
const whatsappUtil = require('../utils/whatsappUtil');
const pdfUtil = require('../utils/pdfUtil');
const { getDateRange } = require('../utils/dateUtil');

// GET sales return as PDF (Public for WhatsApp API - ABSOLUTE TOP PRIORITY)
router.get('/:id/pdf', async (req, res) => {
  try {
    const { id } = req.params;
    const salesReturn = await prisma.salesReturn.findUnique({
      where: { id },
      include: { 
        returnItems: { include: { product: true } }, 
        customer: true 
      }
    });

    if (!salesReturn) return res.status(404).send('Credit Note not found');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=CreditNote-${salesReturn.returnNo}.pdf`);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    pdfUtil.generateReturnPDF(salesReturn, res);
  } catch (error) {
    console.error('PDF Error:', error);
    res.status(500).send('Error generating PDF');
  }
});

// Create new sales return (Credit Note)
router.post('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const {
      orderId,
      customerId,
      returnItems,
      subtotal,
      taxTotal,
      totalAmount,
      reason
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

    let salesReturn = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        salesReturn = await prisma.$transaction(async (tx) => {
          // 1. Collision-safe sequential Return Number
          const [maxRow] = await tx.$queryRaw`
            SELECT COALESCE(
              MAX(NULLIF(SUBSTRING("returnNo" FROM '^([0-9]+)$'), '')::INTEGER),
              1000
            ) + 1 AS "nextNo"
            FROM "SalesReturn"
          `;
          const returnNo = `${Number(maxRow.nextNo)}`;

          // 2. Create the Sales Return with items
          const newReturn = await tx.salesReturn.create({
            data: {
              returnNo,
              orderId: orderId || null,
              customerId: customerId || null,
              subtotal: computedSubtotal,
              taxTotal: computedTaxTotal,
              totalAmount: computedTotalAmount,
              reason: reason || null,
              status: 'COMPLETED',
              returnItems: {
                create: normalizedItems
              }
            },
            include: { returnItems: true }
          });

          // 3. Parallel Inventory Updates
          const inventoryUpdates = normalizedItems.map(item => [
            tx.product.update({
              where: { id: item.productId },
              data: { stockQuantity: { increment: item.quantity } }
            }),
            tx.inventoryLog.create({
              data: {
                productId: item.productId,
                type: 'IN',
                quantity: item.quantity,
                reason: `Sales Return ${returnNo}`
              }
            })
          ]).flat();

          // 4. Update customer credit balance (positive = customer owes store, so refund decrements it)
          if (customerId) {
            inventoryUpdates.push(
              tx.customer.update({
                where: { id: customerId },
                data: { creditBalance: { decrement: computedTotalAmount } }
              })
            );
          }

          await Promise.all(inventoryUpdates);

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

    // 5. Automated WhatsApp Messaging (Credit Note)
    if (salesReturn && salesReturn.customerId) {
      try {
        const customer = await prisma.customer.findUnique({ where: { id: salesReturn.customerId } });
        if (customer && customer.phone) {
          const waResult = await whatsappUtil.sendReturnReceipt(salesReturn, customer.phone, req.headers.host);
          salesReturn.whatsappStatus = waResult;
        }
      } catch (err) {
        console.error('WhatsApp Automation (Return) Error:', err);
      }
    }

    res.json(salesReturn);
  } catch (error) {
    console.error('Sales Return Error:', error);
    const status = error.code === 'P2025' ? 404 : (error.code === 'P2002' ? 409 : 500);
    res.status(status).json({ error: error.message });
  }
});

// Get all sales returns with filtering
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { startDate, endDate, filter, timezoneOffset } = req.query;
    let where = {};

    if (filter || (startDate && endDate)) {
      where.createdAt = getDateRange(filter || 'Custom', startDate, endDate, parseInt(timezoneOffset || 0, 10) || 0);
    }

    const returns = await prisma.salesReturn.findMany({
      where,
      include: {
        customer: true,
        order: true,
        returnItems: {
          include: {
            product: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Calculate summaries
    const summary = {
      totalReturns: returns.reduce((sum, r) => sum + r.totalAmount, 0),
      count: returns.length,
      totalTax: returns.reduce((sum, r) => sum + r.taxTotal, 0)
    };

    res.json({ details: returns, summary });
  } catch (error) {
    console.error('Fetch Returns Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get single return details
router.get('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const salesReturn = await prisma.salesReturn.findUnique({
      where: { id },
      include: {
        customer: true,
        order: true,
        returnItems: {
          include: {
            product: true
          }
        }
      }
    });
    
    if (!salesReturn) {
      return res.status(404).json({ error: 'Sales return not found' });
    }
    
    res.json(salesReturn);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
module.exports = router;
