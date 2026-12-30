const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Get count of purchases
router.get('/count', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const count = await prisma.purchase.count();
    res.json({ count });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get unique supplier names for suggestions
router.get('/suppliers/suggestions', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const purchases = await prisma.purchase.findMany({
      select: { supplierName: true },
      distinct: ['supplierName'],
    });
    const suppliers = purchases.map(p => p.supplierName).filter(Boolean);
    res.json(suppliers);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create new purchase (Stock In)
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const body = req.body || {};
    const {
      supplierId,
      supplierName,
      purchaseItems,
      paymentMode,
      paymentStatus,
      date
    } = body;

    if (!Array.isArray(purchaseItems) || purchaseItems.length === 0) {
      return res.status(400).json({ error: 'purchaseItems must be a non-empty array' });
    }

    const validItems = [];
    for (let i = 0; i < purchaseItems.length; i++) {
      const item = purchaseItems[i];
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

      validItems.push({
        productId: item.productId,
        quantity,
        price,
        discount,
        discountPercent,
        taxAmount,
        total
      });
    }

    const subtotal = Number(body.subtotal);
    const taxTotal = Number(body.taxTotal);
    const totalDiscount = Number(body.totalDiscount);
    const grandTotal = Number(body.grandTotal);
    const amountPaid = Number(body.amountPaid);

    const calcSubtotal = Number.isFinite(subtotal) ? subtotal : validItems.reduce((s, i) => s + i.quantity * i.price, 0);
    const calcTaxTotal = Number.isFinite(taxTotal) ? taxTotal : validItems.reduce((s, i) => s + i.taxAmount, 0);
    const calcDiscount = Number.isFinite(totalDiscount) ? totalDiscount : 0;
    const calcGrandTotal = Number.isFinite(grandTotal) ? grandTotal : (calcSubtotal + calcTaxTotal - calcDiscount);
    const calcAmountPaid = Number.isFinite(amountPaid) ? Math.max(0, amountPaid) : 0;
    const rawBalanceDue = body.balanceDue !== undefined ? Number(body.balanceDue) : (calcGrandTotal - calcAmountPaid);
    const calcBalanceDue = Number.isFinite(rawBalanceDue) ? Math.max(0, rawBalanceDue) : Math.max(0, calcGrandTotal - calcAmountPaid);
    const calcPaymentStatus = paymentStatus || (calcBalanceDue <= 0.01 ? 'PAID' : (calcAmountPaid > 0 ? 'PARTIAL' : 'PENDING'));
    const purchaseDate = date ? new Date(date) : new Date();
    if (isNaN(purchaseDate.getTime())) {
      return res.status(400).json({ error: 'Invalid date' });
    }

    let purchase = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        purchase = await prisma.$transaction(async (tx) => {
          // 1. Collision-safe sequential Purchase Invoice Number
          const [maxRow] = await tx.$queryRaw`
            SELECT COALESCE(
              MAX(NULLIF(SUBSTRING("invoiceNo" FROM '^([0-9]+)$'), '')::INTEGER),
              1000
            ) + 1 AS "nextNo"
            FROM "Purchase"
          `;
          const invoiceNo = `${Number(maxRow.nextNo)}`;

          // 2. Create the purchase record
          const newPurchase = await tx.purchase.create({
            data: {
              invoiceNo,
              supplierId: supplierId || null,
              supplierName: supplierName || null,
              subtotal: calcSubtotal,
              taxTotal: calcTaxTotal,
              totalDiscount: calcDiscount,
              grandTotal: calcGrandTotal,
              amountPaid: calcAmountPaid,
              balanceDue: calcBalanceDue,
              paymentMode: paymentMode || 'CASH',
              paymentStatus: calcPaymentStatus,
              date: purchaseDate,
              status: 'COMPLETED',
              purchaseItems: {
                create: validItems
              },
              payments: calcAmountPaid > 0 ? {
                create: {
                  amount: calcAmountPaid,
                  method: paymentMode || 'CASH',
                  date: purchaseDate
                }
              } : undefined
            }
          });

          // 3. Parallel Inventory Updates
          const inventoryUpdates = validItems.map(item => [
            tx.product.update({
              where: { id: item.productId },
              data: {
                stockQuantity: { increment: item.quantity },
                purchasePrice: item.price // Update master inventory price
              }
            }),
            tx.inventoryLog.create({
              data: {
                productId: item.productId,
                type: 'IN',
                quantity: item.quantity,
                reason: `Purchase ${invoiceNo}`
              }
            })
          ]).flat();

          await Promise.all(inventoryUpdates);

          return newPurchase;
        });
        break;
      } catch (err) {
        if (err.code === 'P2002' && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    // Emit real-time events AFTER transaction commits
    const io = req.app.get('io');
    if (io) {
      io.emit('INVENTORY_UPDATE', { items: validItems.map(pi => ({ id: pi.productId, quantity: pi.quantity })) });
    }

    res.json(purchase);
  } catch (error) {
    console.error('Purchase Error:', error);
    const status = error.status || (error.code === 'P2002' ? 409 : (error.code === 'P2025' ? 404 : 500));
    res.status(status).json({ error: error.message });
  }
});

// Add payment to an existing purchase
router.post('/:id/payments', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { method, transactionId, date } = req.body || {};
    const amount = Number((req.body || {}).amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }

    const paymentDate = date ? new Date(date) : new Date();
    if (isNaN(paymentDate.getTime())) {
      return res.status(400).json({ error: 'Invalid payment date' });
    }

    const updatedPurchase = await prisma.$transaction(async (tx) => {
      const purchase = await tx.purchase.findUnique({
        where: { id },
        include: { payments: true }
      });

      if (!purchase) {
        throw Object.assign(new Error('Purchase not found'), { status: 404 });
      }
      if (amount > Number(purchase.balanceDue) + 0.01) {
        throw Object.assign(new Error('Payment exceeds balance due'), { status: 400 });
      }

      const newPaid = Number(purchase.amountPaid) + amount;
      const newBalance = Math.max(0, Number(purchase.grandTotal) - newPaid);

      // Create payment record
      await tx.purchasePayment.create({
        data: {
          purchaseId: id,
          amount,
          method: method || 'CASH',
          transactionId: transactionId || null,
          date: paymentDate
        }
      });

      // Update purchase totals
      return await tx.purchase.update({
        where: { id },
        data: {
          amountPaid: newPaid,
          balanceDue: newBalance,
          paymentStatus: newBalance <= 0.01 ? 'PAID' : 'PARTIAL'
        }
      });
    });

    res.json(updatedPurchase);
  } catch (error) {
    const status = error.status || (error.code === 'P2025' ? 404 : 500);
    res.status(status).json({ error: error.message });
  }
});

// Get purchase by ID
router.get('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const purchase = await prisma.purchase.findUnique({
      where: { id: req.params.id },
      include: { purchaseItems: { include: { product: true } } }
    });
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
    res.json(purchase);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update purchase bill (with inventory reconciliation)
router.put('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      supplierId,
      supplierName,
      purchaseItems: newItems,
      subtotal,
      taxTotal,
      totalDiscount,
      grandTotal,
      amountPaid,
      paymentMode,
      date
    } = req.body || {};

    if (!Array.isArray(newItems) || newItems.length === 0) {
      return res.status(400).json({ error: 'purchaseItems must be a non-empty array' });
    }

    const validNewItems = [];
    for (let i = 0; i < newItems.length; i++) {
      const item = newItems[i];
      if (!item?.productId) {
        return res.status(400).json({ error: `Item #${i + 1} requires a valid productId` });
      }
      const quantity = Number(item.quantity);
      const price = Number(item.price);
      const discount = item.discount !== undefined ? Number(item.discount) : 0;
      const discountPercent = item.discountPercent !== undefined ? Number(item.discountPercent) : 0;
      const taxAmount = item.taxAmount !== undefined ? Number(item.taxAmount) : 0;
      const total = item.total !== undefined ? Number(item.total) : (quantity * price - discount + taxAmount);

      if (!Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a positive quantity` });
      }
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: `Item #${i + 1} requires a valid price` });
      }
      if (!Number.isFinite(discount) || !Number.isFinite(discountPercent) || !Number.isFinite(taxAmount) || !Number.isFinite(total)) {
        return res.status(400).json({ error: `Item #${i + 1} has invalid numeric fields` });
      }

      validNewItems.push({
        productId: item.productId,
        quantity,
        price,
        discount,
        discountPercent,
        taxAmount,
        total
      });
    }

    let parsedDate;
    if (date !== undefined && date !== null && date !== '') {
      parsedDate = new Date(date);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: 'Invalid date' });
      }
    }

    let affectedProductIds = [];

    const updatedPurchase = await prisma.$transaction(async (tx) => {
      const oldPurchase = await tx.purchase.findUnique({
        where: { id },
        include: { purchaseItems: true, payments: true, purchaseReturns: true }
      });

      if (!oldPurchase) {
        throw Object.assign(new Error('Purchase not found'), { status: 404 });
      }

      affectedProductIds = [
        ...oldPurchase.purchaseItems.map(i => ({ id: i.productId, quantity: -i.quantity })),
        ...validNewItems.map(i => ({ id: i.productId, quantity: i.quantity }))
      ];

      // 1. Reverse old items (Decrement)
      for (const item of oldPurchase.purchaseItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stockQuantity: { decrement: item.quantity } }
        });
        await tx.inventoryLog.create({
          data: {
            productId: item.productId,
            type: 'OUT',
            quantity: item.quantity,
            reason: `Edit Reverse: ${oldPurchase.invoiceNo}`
          }
        });
      }

      // 2. Apply new items (Increment)
      for (const item of validNewItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            stockQuantity: { increment: item.quantity },
            purchasePrice: item.price // Update master inventory price on edit
          }
        });
        await tx.inventoryLog.create({
          data: {
            productId: item.productId,
            type: 'IN',
            quantity: item.quantity,
            reason: `Edit Apply: ${oldPurchase.invoiceNo}`
          }
        });
      }

      // 3. Reconcile totals & payment status cleanly
      const calcSubtotal = subtotal !== undefined && Number.isFinite(Number(subtotal))
        ? Number(subtotal)
        : validNewItems.reduce((s, i) => s + i.quantity * i.price, 0);
      const calcTaxTotal = taxTotal !== undefined && Number.isFinite(Number(taxTotal))
        ? Number(taxTotal)
        : validNewItems.reduce((s, i) => s + i.taxAmount, 0);
      const calcDiscount = totalDiscount !== undefined && Number.isFinite(Number(totalDiscount))
        ? Number(totalDiscount)
        : 0;
      const calcGrandTotal = grandTotal !== undefined && Number.isFinite(Number(grandTotal))
        ? Number(grandTotal)
        : (calcSubtotal + calcTaxTotal - calcDiscount);

      const recordedPaid = oldPurchase.payments.reduce((sum, p) => sum + Number(p.amount), 0);
      const returnsTotal = oldPurchase.purchaseReturns.reduce((sum, r) => sum + Number(r.totalAmount), 0);
      const effectivePaid = amountPaid !== undefined && Number.isFinite(Number(amountPaid))
        ? Math.max(0, Number(amountPaid))
        : (recordedPaid > 0 ? recordedPaid : Number(oldPurchase.amountPaid));
      const effectiveBalanceDue = Math.max(0, calcGrandTotal - effectivePaid - returnsTotal);
      const effectivePaymentStatus = effectiveBalanceDue <= 0.01
        ? 'PAID'
        : (effectivePaid > 0 ? 'PARTIAL' : 'PENDING');

      // 4. Delete old items and record the update
      await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });

      return await tx.purchase.update({
        where: { id },
        data: {
          supplierId: supplierId !== undefined ? (supplierId || null) : undefined,
          supplierName: supplierName !== undefined ? (supplierName || null) : undefined,
          subtotal: calcSubtotal,
          taxTotal: calcTaxTotal,
          totalDiscount: calcDiscount,
          grandTotal: calcGrandTotal,
          amountPaid: effectivePaid,
          balanceDue: effectiveBalanceDue,
          paymentMode: paymentMode || oldPurchase.paymentMode || 'CASH',
          paymentStatus: effectivePaymentStatus,
          date: parsedDate,
          purchaseItems: {
            create: validNewItems
          }
        },
        include: { purchaseItems: { include: { product: true } } }
      });
    }, { timeout: 30000 });

    // Emit Socket.io AFTER transaction commits
    const io = req.app.get('io');
    if (io && affectedProductIds.length > 0) {
      io.emit('INVENTORY_UPDATE', { items: affectedProductIds });
    }

    res.json(updatedPurchase);
  } catch (error) {
    console.error('Update Purchase Error:', error);
    const status = error.status || (error.code === 'P2025' ? 404 : 500);
    res.status(status).json({ error: error.message });
  }
});

module.exports = router;
