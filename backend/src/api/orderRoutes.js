const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');
const whatsappUtil = require('../utils/whatsappUtil');
const pdfUtil = require('../utils/pdfUtil');

// Local Error Capture for Black Box
const logError = (context, err) => {
  console.error(`[Order API Debug] ${context}:`, err);
};

// Calculate next daily order number resetting at 5:00 AM local time
async function getNextOrderNo(tx, createdAt) {
  const dt = new Date(createdAt);
  
  // Create a copy to calculate today's 5:00 AM local time boundary
  const today5AM = new Date(dt);
  today5AM.setHours(5, 0, 0, 0);
  
  let workingDayStart = new Date(today5AM);
  if (dt < today5AM) {
    workingDayStart.setDate(workingDayStart.getDate() - 1);
  }
  
  const maxOrder = await tx.order.findFirst({
    where: {
      createdAt: {
        gte: workingDayStart
      },
      orderNo: {
        not: null
      }
    },
    orderBy: {
      orderNo: 'desc'
    },
    select: {
      orderNo: true
    }
  });
  
  return (maxOrder?.orderNo || 0) + 1;
}

// Helper to construct HTTP-status-bearing errors inside transactions
function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Sanitize filename value for Content-Disposition headers
function sanitizeFilenamePart(value) {
  return String(value || 'invoice').replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Generate next sequential invoice number inside a transaction
async function getNextInvoiceNo(tx) {
  const rawMax = await tx.$queryRaw`
    SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
    FROM "Order" 
    WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
  `;
  const maxNum = Number(rawMax[0]?.maxNum) || 99;
  return (maxNum + 1).toString();
}

// Calculate authoritative line price/tax/total accounting for modifiers, gstRate ?? 0, and discount
function computeOrderItemFields(item, product) {
  const qty = Number(item.quantity);
  const rawBasePrice = item.price !== undefined && item.price !== null && item.price !== ''
    ? Number(item.price)
    : (item.sellingPrice !== undefined && item.sellingPrice !== null && item.sellingPrice !== ''
      ? Number(item.sellingPrice)
      : Number(product.sellingPrice));
  const basePrice = Number.isFinite(rawBasePrice) && rawBasePrice >= 0 ? rawBasePrice : (Number(product.sellingPrice) || 0);
  const modifiersPrice = Array.isArray(item.modifiers)
    ? item.modifiers.reduce((sum, m) => sum + (Number(m?.price) || 0), 0)
    : 0;
  const unitPrice = basePrice + modifiersPrice;
  const rawMrp = item.mrp !== undefined && item.mrp !== null && item.mrp !== '' ? Number(item.mrp) : NaN;
  const mrp = Number.isFinite(rawMrp) && rawMrp > 0 ? rawMrp : (Number(product.mrp) || unitPrice);
  const lineDiscount = Math.max(0, Number(item.discount) || 0);
  const rawGst = item.gstRate ?? product.gstRate ?? 0;
  const gst = Number.isFinite(Number(rawGst)) && Number(rawGst) >= 0 ? Number(rawGst) : 0;
  const taxableBase = Math.max(0, unitPrice * qty - lineDiscount);
  const taxAmount = taxableBase * (gst / 100);
  const total = taxableBase + taxAmount;

  return {
    productId: product.id,
    quantity: qty,
    price: unitPrice,
    mrp,
    discount: lineDiscount,
    taxAmount,
    total,
    notes: item.notes || null,
    variant: item.variant || null,
    modifiers: item.modifiers || null
  };
}

// GET order as PDF (Public for WhatsApp API - ABSOLUTE TOP PRIORITY)
router.get('/:id/pdf', async (req, res) => {
  try {
    const { id } = req.params;
    const order = await prisma.order.findFirst({
      where: { 
        OR: [
          { id: id },
          { invoiceNo: id }
        ]
      },
      include: { 
        orderItems: { include: { product: true } }, 
        customer: true,
        payments: true
      }
    });
    
    if (!order) return res.status(404).send('Invoice not found');
    
    const safeInvoiceNo = sanitizeFilenamePart(order.invoiceNo);
    // Explicit headers for binary delivery
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice-${safeInvoiceNo}.pdf"`);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    
    pdfUtil.generateInvoicePDF(order, res);
  } catch (error) {
    console.error('PDF Error:', error);
    res.status(500).send('Error generating PDF');
  }
});

// --- START CUSTOMER WHATSAPP ROUTES ---
router.get('/test-conn', (req, res) => res.json({ status: 'ok', msg: 'Order API is reachable' }));

// Share order via WhatsApp (Manual trigger from UI)
router.post('/share-whatsapp', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { orderId, phone } = req.body;
    if (!orderId || typeof orderId !== 'string' || !orderId.trim()) {
      return res.status(400).json({ error: 'Valid orderId is required' });
    }
    if (!phone || typeof phone !== 'string' || !phone.replace(/\D/g, '').length) {
      return res.status(400).json({ error: 'Valid phone number is required' });
    }

    console.log(`[WhatsApp Share Request] Order: ${orderId}, Phone: ${phone}`);
    
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        orderItems: {
          include: { product: true }
        }
      }
    });

    if (!order) return res.status(404).json({ error: 'Order not found' });
    
    // We MUST await this on Vercel to prevent process termination
    const waResult = await whatsappUtil.sendReceipt(order, phone, req.headers.host);
    if (!waResult || waResult.success === false) {
      return res.status(502).json({
        success: false,
        error: waResult?.error || 'Failed to send WhatsApp message',
        whatsappStatus: waResult
      });
    }

    return res.json({ success: true, message: 'WhatsApp message sent', whatsappStatus: waResult });
  } catch (error) {
    console.error('WhatsApp Share Error:', error);
    return res.status(500).json({ error: error.message });
  }
});
// --- END CUSTOMER WHATSAPP ROUTES ---

// Fetch all pending QR approvals
router.get('/pending-approvals', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      where: { status: 'PENDING_APPROVAL' },
      include: {
        orderItems: {
          include: { product: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get order by ID or InvoiceNo (Dual-Lookup Safety)
router.get('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const { id } = req.params;
    let order = await prisma.order.findFirst({
      where: { 
        OR: [
          { id: id },
          { invoiceNo: id }
        ]
      },
      include: { 
        orderItems: { include: { product: true } }, 
        customer: true, 
        payments: true 
      }
    });

    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json(order);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create new order
router.post('/', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  console.log(`[Order API] Starting creation with ${req.body.orderItems?.length} items`);
  const startTime = Date.now();

  try {
    const { 
      id, invoiceNo: clientInvoiceNo, customerId, orderItems, subtotal, 
      discount, manualDiscount, taxTotal, grandTotal, roundedTotal, savings, 
      amountPaid, balance, paymentMode, orderType, loyaltyPointsRedeemed = 0,
      waiterName, tableName, tableId, notes, parcelCharge = 0, 
      deliveryCharge = 0, shiftId, kotCount = 0, status
    } = req.body;

    if (!Array.isArray(orderItems) || orderItems.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    for (const item of orderItems) {
      const pid = item?.productId || item?.id;
      const qty = Number(item?.quantity);
      if (!pid || !Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ error: 'Each order item must have a valid productId and positive quantity.' });
      }
    }

    const parsedLoyaltyRedeemed = Number(loyaltyPointsRedeemed ?? 0);
    if (!Number.isFinite(parsedLoyaltyRedeemed) || parsedLoyaltyRedeemed < 0) {
      return res.status(400).json({ error: 'loyaltyPointsRedeemed must be a non-negative number.' });
    }
    const safeLoyaltyRedeemed = Math.floor(parsedLoyaltyRedeemed);
    if (safeLoyaltyRedeemed > 0 && !customerId) {
      return res.status(400).json({ error: 'Customer is required to redeem loyalty points.' });
    }

    const orderCreatedAt = new Date();
    let inventoryLogs = [];

    let order;
    const MAX_INVOICE_RETRIES = 3;
    for (let attempt = 0; attempt < MAX_INVOICE_RETRIES; attempt++) {
      try {
        order = await prisma.$transaction(async (tx) => {
          // 1. PRE-FETCH PRODUCTS, INVOICE SEQ/CHECK, DAILY ORDER NO, AND CREATOR USER
          const productIds = [...new Set(orderItems.map(item => item.productId || item.id))];
          const [productsFromDb, invoiceLookup, orderNo, creatorUser, customerRecord] = await Promise.all([
            tx.product.findMany({
              where: { id: { in: productIds } },
              select: {
                id: true,
                name: true,
                barcode: true,
                sellingPrice: true,
                mrp: true,
                gstRate: true,
                unit: true,
                recipe: true,
                foodType: true
              }
            }),
            attempt === 0 && clientInvoiceNo
              ? tx.order.findUnique({ where: { invoiceNo: String(clientInvoiceNo) }, select: { id: true } })
              : getNextInvoiceNo(tx),
            getNextOrderNo(tx, orderCreatedAt),
            req.user?.id
              ? tx.user.findUnique({ where: { id: req.user.id }, select: { id: true } })
              : Promise.resolve(null),
            customerId
              ? tx.customer.findUnique({ where: { id: customerId }, select: { id: true, loyaltyPoints: true } })
              : Promise.resolve(null)
          ]);
          const productMap = new Map(productsFromDb.map(p => [p.id, p]));

          if (customerId && !customerRecord) {
            throw makeHttpError(404, 'Customer not found.');
          }
          if (safeLoyaltyRedeemed > 0 && (!customerRecord || customerRecord.loyaltyPoints < safeLoyaltyRedeemed)) {
            throw makeHttpError(400, 'Insufficient loyalty points for redemption.');
          }

          // 2. Determine Invoice Number (Trust Client first on attempt 0, Fallback to Server Seq)
          let invoiceNo;
          if (attempt === 0 && clientInvoiceNo && !invoiceLookup) {
            invoiceNo = String(clientInvoiceNo);
          } else if (typeof invoiceLookup === 'string') {
            invoiceNo = invoiceLookup;
          } else {
            invoiceNo = await getNextInvoiceNo(tx);
          }

          // 3. Validation
          for (const item of orderItems) {
            const pid = item.productId || item.id;
            const p = productMap.get(pid);
            if (!p) throw makeHttpError(400, `Product ID ${pid} not found in database.`);
          }

          // 4. Create Order + Items + Payment in ONE nested call
          const safeGrandTotal = Number(grandTotal) || 0;
          const safeAmountPaid = Number(amountPaid) || 0;
          const safeBalance = Number(balance) || 0;
          const earnRate = 100;
          const loyaltyPointsEarned = Math.floor(safeGrandTotal / earnRate);
          const isPaid = (status === 'COMPLETED' || safeAmountPaid >= safeGrandTotal || safeBalance <= 0);

          const orderBaseData = {
            id: id || undefined, // Respect the Client's Optimistic ID
            invoiceNo,
            orderNo,
            createdAt: orderCreatedAt,
            customerId: customerId || null,
            subtotal: Number(subtotal) || 0,
            discount: Number(discount) || 0,
            taxTotal: Number(taxTotal) || 0,
            grandTotal: safeGrandTotal,
            roundedTotal: roundedTotal !== undefined ? (Number(roundedTotal) || 0) : Math.floor(safeGrandTotal),
            savings: Number(savings) || 0,
            amountPaid: safeAmountPaid,
            balance: safeBalance,
            paymentMode,
            orderType: orderType || 'Walk-in',
            loyaltyPointsEarned,
            loyaltyPointsRedeemed: safeLoyaltyRedeemed,
            status: status || (isPaid ? 'COMPLETED' : 'PENDING'),
            creatorId: creatorUser?.id || null,
            waiterName: waiterName || null,
            tableName: tableName || null,
            tableId: tableId || null,
            notes: notes || null,
            parcelCharge: Number(parcelCharge) || 0,
            deliveryCharge: Number(deliveryCharge) || 0,
            shiftId: shiftId || null,
            kotCount: Number(kotCount) || 0,
            orderItems: {
              create: orderItems.map((item) => {
                const pid = item.productId || item.id;
                const p = productMap.get(pid);
                return computeOrderItemFields(item, p);
              })
            }
          };

          // Create payment record if payment was actually made
          if (safeAmountPaid > 0) {
            orderBaseData.payments = {
              create: {
                method: paymentMode,
                amount: safeAmountPaid,
                status: 'SUCCESS'
              }
            };
          }

          const newOrder = await tx.order.create({
            data: orderBaseData,
            include: { orderItems: true, payments: true }
          });

          // Attach pre-fetched product objects in memory to avoid an extra DB join
          newOrder.orderItems = newOrder.orderItems.map((oi) => ({
            ...oi,
            product: productMap.get(oi.productId) || null
          }));

          // 5. Stock Updates (single bulk query), Recipe deductions, Table, Customer, Expense & KOT updates
          inventoryLogs = [];
          const postCreateTasks = [];
          const recipeDeductMap = {};
          const productDeductMap = {};

          for (const item of orderItems) {
            const pid = item.productId || item.id;
            const qty = Number(item.quantity) || 0;
            const p = productMap.get(pid);

            productDeductMap[pid] = (productDeductMap[pid] || 0) + qty;

            inventoryLogs.push({
              productId: pid,
              type: 'OUT',
              quantity: qty,
              reason: `Order ${invoiceNo}`
            });

            if (p && p.recipe && Array.isArray(p.recipe)) {
              for (const ingredient of p.recipe) {
                const rawId = ingredient.rawMaterialId;
                const ingredientQty = Number(ingredient.quantity) || 0;
                const totalDeduct = ingredientQty * qty;
                if (rawId && totalDeduct > 0) {
                  recipeDeductMap[rawId] = (recipeDeductMap[rawId] || 0) + totalDeduct;
                }
              }
            }
          }

          const deductIds = Object.keys(productDeductMap);
          const deductQtys = deductIds.map(pid => productDeductMap[pid]);
          if (deductIds.length > 0) {
            postCreateTasks.push(
              tx.$executeRaw`
                UPDATE "Product" AS p
                SET "stockQuantity" = p."stockQuantity" - v.qty
                FROM (SELECT unnest(${deductIds}::text[]) AS id, unnest(${deductQtys}::double precision[]) AS qty) AS v
                WHERE p.id = v.id
              `
            );
          }

          const rawIds = Object.keys(recipeDeductMap);
          if (rawIds.length) {
            const quantities = rawIds.map(rawId => recipeDeductMap[rawId]);
            postCreateTasks.push(
              tx.$executeRaw`
                UPDATE "RawMaterial" AS material
                SET "stockQuantity" = material."stockQuantity" - deduction.qty,
                    "updatedAt" = CURRENT_TIMESTAMP
                FROM unnest(${rawIds}::text[], ${quantities}::double precision[]) AS deduction(id, qty)
                WHERE material.id = deduction.id
              `.then(updated => {
                if (updated !== rawIds.length) throw makeHttpError(400, 'A recipe ingredient no longer exists.');
              })
            );
          }

          // 6. Manage Dining Table Status
          if (tableId && orderType === 'Dine-in') {
            postCreateTasks.push(
              tx.table.update({
                where: { id: tableId },
                data: isPaid
                  ? {
                      status: 'FREE',
                      currentOrderId: null,
                      runningOrderAmount: 0,
                      occupiedAt: null
                    }
                  : {
                      status: 'OCCUPIED',
                      currentOrderId: newOrder.id,
                      runningOrderAmount: safeGrandTotal,
                      occupiedAt: new Date()
                    }
              })
            );
          }

          // 7. Update Customer Loyalty & Credit Balances
          if (customerId) {
            const netPoints = loyaltyPointsEarned - safeLoyaltyRedeemed;
            const customerUpdate = {
              totalSpent: { increment: safeGrandTotal },
              creditBalance: { increment: safeBalance },
              lastPurchaseDate: new Date()
            };
            if (netPoints !== 0) {
              customerUpdate.loyaltyPoints = { increment: netPoints };
            }
            postCreateTasks.push(
              tx.customer.update({
                where: { id: customerId },
                data: customerUpdate
              })
            );
          }

          // 8. Auto-log Manual Discount as Expense with exact matchable marker
          if (Number(manualDiscount) > 0) {
            postCreateTasks.push(
              (async () => {
                await tx.expenseCategory.upsert({
                  where: { name: 'Discount' },
                  update: {},
                  create: { name: 'Discount' }
                });
                await tx.expense.create({
                  data: {
                    type: 'Discount',
                    amount: Number(manualDiscount),
                    description: `Checkout discount (Invoice #${invoiceNo})`
                  }
                });
              })()
            );
          }

          // 9. Auto-close KOTs if the order is settled/completed and actually had KOTs
          if (newOrder.status === 'COMPLETED' && Number(kotCount) > 0) {
            postCreateTasks.push(
              tx.kOT.updateMany({
                where: { orderId: newOrder.id },
                data: { status: 'SERVED' }
              }),
              tx.kOTItem.updateMany({
                where: { kot: { orderId: newOrder.id } },
                data: { status: 'SERVED' }
              })
            );
          }

          await Promise.all(postCreateTasks);

          return newOrder;
        }, { timeout: 15000 });
        break;
      } catch (txErr) {
        if (txErr.code === 'P2002') {
          // Idempotency fallback: if client retried with same UUID, return existing order without error
          if (id) {
            const existing = await prisma.order.findUnique({
              where: { id },
              include: { orderItems: { include: { product: true } }, payments: true }
            });
            if (existing) {
              console.log(`[Order API] Idempotency P2002 Hit: Returning existing order ${id}.`);
              return res.json(existing);
            }
          }
          // Retry on invoiceNo unique collision
          if (attempt < MAX_INVOICE_RETRIES - 1) {
            continue;
          }
        }
        throw txErr;
      }
    }

    console.log(`[Order API] Success! Processed in ${Date.now() - startTime}ms`);
    res.json(order);

    // Non-blocking post-commit side effects (Socket events, Inventory audit log & Staff Activity log)
    const io = req.app.get('io');
    if (io) {
      io.emit('INVENTORY_UPDATE', { items: orderItems });
      io.emit('ORDER_CREATED', order);
      if (order.status === 'COMPLETED') {
        io.emit('KOT_STATUS_UPDATED', { orderId: order.id });
      }
    }

    if (inventoryLogs.length > 0) {
      prisma.inventoryLog.createMany({ data: inventoryLogs })
        .catch((err) => console.error('[Order API] Non-blocking inventory log failed:', err.message));
    }

    if (req.user?.id && order.creatorId) {
      prisma.userActivity.create({
        data: {
          userId: order.creatorId,
          type: 'SALE'
        }
      }).catch((err) => console.error('[Order API] Non-blocking activity log failed:', err.message));
    }
  } catch (error) {
    const elapsed = Date.now() - startTime;
    console.error(`[Order API] FAILED after ${elapsed}ms:`, error);
    res.status(error.status || 500).json({ 
      error: error.message || 'Internal Server Error',
      details: error.code || 'TRANSACTION_FAILED'
    });
  }
});

// Update existing order (Full edit with inventory reversal)
router.put('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const startTime = Date.now();
  try {
    const { id } = req.params;
    const { 
      orderItems: newItems, subtotal, discount, taxTotal, grandTotal, 
      amountPaid, balance, paymentMode, customerId, status,
      waiterName, tableName, tableId, notes, loyaltyPointsRedeemed,
      parcelCharge = 0, deliveryCharge = 0, shiftId, kotCount, payments
    } = req.body;

    if (!Array.isArray(newItems) || newItems.length === 0) {
      return res.status(400).json({ error: 'orderItems must be a non-empty array.' });
    }
    for (const item of newItems) {
      const pid = item?.productId || item?.id;
      const qty = Number(item?.quantity);
      if (!pid || !Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ error: 'Each order item must have a valid productId and positive quantity.' });
      }
    }

    const updatedOrder = await prisma.$transaction(async (tx) => {
      // 1. Fetch old order with items & payments
      const oldOrder = await tx.order.findUnique({
        where: { id },
        include: { orderItems: true, customer: true, payments: true }
      });
      if (!oldOrder) throw makeHttpError(404, 'Order not found');

      // Validate loyalty redemption
      const nextLoyaltyRedeemed = loyaltyPointsRedeemed !== undefined
        ? Math.floor(Number(loyaltyPointsRedeemed))
        : (oldOrder.loyaltyPointsRedeemed || 0);
      if (!Number.isFinite(nextLoyaltyRedeemed) || nextLoyaltyRedeemed < 0) {
        throw makeHttpError(400, 'loyaltyPointsRedeemed must be a non-negative number.');
      }

      // 2. Pre-fetch ALL products involved (Old and New)
      const allProductIds = [...new Set([
        ...oldOrder.orderItems.map(i => i.productId),
        ...newItems.map(i => i.productId || i.id)
      ])];
      const productsFromDb = await tx.product.findMany({
        where: { id: { in: allProductIds } }
      });
      const productMap = new Map(productsFromDb.map(p => [p.id, p]));

      // 3. REVERSE: Old Loyalty and Spending
      if (oldOrder.customerId) {
        const oldNetPoints = (oldOrder.loyaltyPointsEarned || 0) - (oldOrder.loyaltyPointsRedeemed || 0);
        const reverseCustData = {
          totalSpent: { decrement: oldOrder.grandTotal },
          creditBalance: { decrement: oldOrder.balance || 0 }
        };
        if (oldNetPoints !== 0) {
          reverseCustData.loyaltyPoints = { decrement: oldNetPoints };
        }
        await tx.customer.update({
          where: { id: oldOrder.customerId },
          data: reverseCustData
        });
      }

      // Validate new customer loyalty balance after reversing old order points
      const effectiveCustomerId = customerId !== undefined ? customerId : oldOrder.customerId;
      if (nextLoyaltyRedeemed > 0) {
        if (!effectiveCustomerId) {
          throw makeHttpError(400, 'Customer is required to redeem loyalty points.');
        }
        const cust = await tx.customer.findUnique({ where: { id: effectiveCustomerId }, select: { loyaltyPoints: true } });
        if (!cust) throw makeHttpError(404, 'Customer not found.');
        if (cust.loyaltyPoints < nextLoyaltyRedeemed) {
          throw makeHttpError(400, 'Insufficient loyalty points for redemption.');
        }
      }

      // 4. Perform Inventory Updates with parallel batching
      const reverseStockPromises = [];
      const reverseLogs = [];
      const reverseRecipeMap = {};

      for (const item of oldOrder.orderItems) {
        reverseStockPromises.push(
          tx.product.update({
            where: { id: item.productId },
            data: { stockQuantity: { increment: item.quantity } }
          })
        );
        reverseLogs.push({
          productId: item.productId,
          type: 'IN',
          quantity: item.quantity,
          reason: `Edit Reverse: ${oldOrder.invoiceNo}`
        });

        const p = productMap.get(item.productId);
        if (p && p.recipe && Array.isArray(p.recipe)) {
          for (const ingredient of p.recipe) {
            const rawId = ingredient.rawMaterialId;
            const ingredientQty = Number(ingredient.quantity) || 0;
            const totalReverse = ingredientQty * item.quantity;
            if (rawId && totalReverse > 0) {
              reverseRecipeMap[rawId] = (reverseRecipeMap[rawId] || 0) + totalReverse;
            }
          }
        }
      }

      const reverseRecipePromises = Object.entries(reverseRecipeMap).map(([rawId, totalReverse]) =>
        tx.rawMaterial.update({
          where: { id: rawId },
          data: { stockQuantity: { increment: totalReverse } }
        })
      );

      await Promise.all([
        ...reverseStockPromises,
        reverseLogs.length > 0 ? tx.inventoryLog.createMany({ data: reverseLogs }) : Promise.resolve(),
        ...reverseRecipePromises
      ]);

      // 5. Replace order items (only touch payments when explicitly changed!)
      await tx.orderItem.deleteMany({ where: { orderId: id } });

      const safeGrandTotal = Number(grandTotal) || 0;
      const safeAmountPaid = amountPaid !== undefined ? (Number(amountPaid) || 0) : (Number(oldOrder.amountPaid) || 0);
      const safeBalance = balance !== undefined ? (Number(balance) || 0) : Math.max(0, safeGrandTotal - safeAmountPaid);
      const earnRate = 100;
      const newLoyaltyPointsEarned = Math.floor(safeGrandTotal / earnRate);
      const isPaid = (status === 'COMPLETED' || safeAmountPaid >= safeGrandTotal || safeBalance <= 0);

      // Update Payment rows carefully without wiping credit settlements blindly
      if (Array.isArray(payments)) {
        await tx.payment.deleteMany({ where: { orderId: id } });
        const validPayments = payments
          .map(p => ({
            orderId: id,
            method: p.method || paymentMode || oldOrder.paymentMode || 'CASH',
            amount: Number(p.amount) || 0,
            status: p.status || 'SUCCESS'
          }))
          .filter(p => p.amount > 0);
        if (validPayments.length > 0) {
          await tx.payment.createMany({ data: validPayments });
        }
      } else if (amountPaid !== undefined) {
        const diff = safeAmountPaid - (Number(oldOrder.amountPaid) || 0);
        if (safeAmountPaid <= 0 && oldOrder.payments.length > 0) {
          await tx.payment.deleteMany({ where: { orderId: id } });
        } else if (diff > 0.009) {
          await tx.payment.create({
            data: {
              orderId: id,
              method: paymentMode || oldOrder.paymentMode || 'CASH',
              amount: Number(diff.toFixed(2)),
              status: 'SUCCESS'
            }
          });
        } else if (diff < -0.009) {
          await tx.payment.deleteMany({ where: { orderId: id } });
          if (safeAmountPaid > 0) {
            await tx.payment.create({
              data: {
                orderId: id,
                method: paymentMode || oldOrder.paymentMode || 'CASH',
                amount: safeAmountPaid,
                status: 'SUCCESS'
              }
            });
          }
        }
      }

      // Re-apply new items with parallel batching
      const applyStockPromises = [];
      const applyLogs = [];
      const applyRecipeMap = {};

      for (const item of newItems) {
        const pid = item.productId || item.id;
        const qty = Number(item.quantity);
        const p = productMap.get(pid);
        if (!p) throw makeHttpError(400, `Product ${pid} not found`);

        applyStockPromises.push(
          tx.product.update({
            where: { id: pid },
            data: { stockQuantity: { decrement: qty } }
          })
        );
        applyLogs.push({
          productId: pid,
          type: 'OUT',
          quantity: qty,
          reason: `Edit Apply: ${oldOrder.invoiceNo}`
        });

        if (p.recipe && Array.isArray(p.recipe)) {
          for (const ingredient of p.recipe) {
            const rawId = ingredient.rawMaterialId;
            const ingredientQty = Number(ingredient.quantity) || 0;
            const totalDeduct = ingredientQty * qty;
            if (rawId && totalDeduct > 0) {
              applyRecipeMap[rawId] = (applyRecipeMap[rawId] || 0) + totalDeduct;
            }
          }
        }
      }

      const applyRecipePromises = Object.entries(applyRecipeMap).map(([rawId, totalDeduct]) =>
        tx.rawMaterial.update({
          where: { id: rawId },
          data: { stockQuantity: { decrement: totalDeduct } }
        })
      );

      await Promise.all([
        ...applyStockPromises,
        applyLogs.length > 0 ? tx.inventoryLog.createMany({ data: applyLogs }) : Promise.resolve(),
        ...applyRecipePromises
      ]);

      // 6. Final Record Update
      const finalOrder = await tx.order.update({
        where: { id },
        data: {
          customerId: effectiveCustomerId || null,
          subtotal: Number(subtotal) || 0,
          discount: Number(discount) || 0,
          taxTotal: Number(taxTotal) || 0,
          grandTotal: safeGrandTotal,
          amountPaid: safeAmountPaid,
          balance: safeBalance,
          paymentMode: paymentMode || oldOrder.paymentMode,
          loyaltyPointsEarned: newLoyaltyPointsEarned,
          loyaltyPointsRedeemed: nextLoyaltyRedeemed,
          status: status || (isPaid ? 'COMPLETED' : 'PENDING'),
          waiterName: waiterName !== undefined ? (waiterName || null) : oldOrder.waiterName,
          tableName: tableName !== undefined ? (tableName || null) : oldOrder.tableName,
          tableId: tableId !== undefined ? (tableId || null) : oldOrder.tableId,
          notes: notes !== undefined ? (notes || null) : oldOrder.notes,
          parcelCharge: Number(parcelCharge) || 0,
          deliveryCharge: Number(deliveryCharge) || 0,
          shiftId: shiftId !== undefined ? (shiftId || null) : oldOrder.shiftId,
          kotCount: kotCount !== undefined ? (Number(kotCount) || 0) : oldOrder.kotCount,
          orderItems: {
            create: newItems.map((item) => {
              const pid = item.productId || item.id;
              const p = productMap.get(pid);
              return computeOrderItemFields(item, p);
            })
          }
        },
        include: { orderItems: { include: { product: true } }, payments: true }
      });

      // 7. Manage Dining Table Status
      const effectiveTableId = tableId !== undefined ? tableId : oldOrder.tableId;
      if (effectiveTableId && oldOrder.orderType === 'Dine-in') {
        if (isPaid) {
          const tableRecord = await tx.table.findUnique({ where: { id: effectiveTableId }, select: { currentOrderId: true } });
          if (tableRecord && tableRecord.currentOrderId === id) {
            await tx.table.update({
              where: { id: effectiveTableId },
              data: {
                status: 'FREE',
                currentOrderId: null,
                runningOrderAmount: 0,
                occupiedAt: null
              }
            });
          }
        } else {
          await tx.table.update({
            where: { id: effectiveTableId },
            data: {
              runningOrderAmount: safeGrandTotal
            }
          });
        }
      }

      // 8. Update new customer loyalty
      if (effectiveCustomerId) {
        const netPoints = newLoyaltyPointsEarned - nextLoyaltyRedeemed;
        const applyCustData = {
          totalSpent: { increment: safeGrandTotal },
          creditBalance: { increment: safeBalance }
        };
        if (netPoints !== 0) {
          applyCustData.loyaltyPoints = { increment: netPoints };
        }
        await tx.customer.update({
          where: { id: effectiveCustomerId },
          data: applyCustData
        });
      }

      // 9. Auto-close KOTs if the order is settled/completed
      if (finalOrder.status === 'COMPLETED') {
        await tx.kOT.updateMany({
          where: { orderId: finalOrder.id },
          data: { status: 'SERVED' }
        });
        await tx.kOTItem.updateMany({
          where: { kot: { orderId: finalOrder.id }, status: { not: 'CANCELLED' } },
          data: { status: 'SERVED' }
        });
      }

      return finalOrder;
    }, { timeout: 30000 });

    // Emit Socket.io events AFTER transaction resolves
    const io = req.app.get('io');
    if (io) {
      io.emit('INVENTORY_UPDATE', { items: newItems });
      io.emit('ORDER_UPDATED', updatedOrder);
      if (updatedOrder.status === 'COMPLETED') {
        io.emit('KOT_STATUS_UPDATED', { orderId: updatedOrder.id });
      }
    }

    console.log(`[Order API] Edit Success in ${Date.now() - startTime}ms`);
    res.json(updatedOrder);
  } catch (error) {
    console.error('[Order API] Edit FAILED:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Settle Credit Payment for an order
router.patch('/:id/settle-credit', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  const { settleAmount, method } = req.body;
  const numericAmount = Number(settleAmount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: 'Valid positive settlement amount is required.' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Get the order
      const order = await tx.order.findUnique({
        where: { id },
        include: { customer: true }
      });

      if (!order) throw makeHttpError(404, 'Order not found.');
      if (order.balance <= 0) throw makeHttpError(400, 'Order is already fully paid.');
      
      const paymentAmount = Math.min(numericAmount, order.balance);
      const newBalance = Math.max(0, Number((order.balance - paymentAmount).toFixed(2)));

      // 2. Update Order (mark COMPLETED when fully settled)
      const orderUpdateData = {
        amountPaid: { increment: paymentAmount },
        balance: newBalance
      };
      if (newBalance <= 0) {
        orderUpdateData.status = 'COMPLETED';
      }

      const updatedOrder = await tx.order.update({
        where: { id },
        data: orderUpdateData
      });

      // 3. Create Payment Record
      await tx.payment.create({
        data: {
          orderId: id,
          method: method || 'CASH',
          amount: paymentAmount,
          status: 'SUCCESS'
        }
      });

      // 4. Update Customer Credit Balance
      if (order.customerId) {
        await tx.customer.update({
          where: { id: order.customerId },
          data: {
            creditBalance: { decrement: paymentAmount }
          }
        });
      }

      return updatedOrder;
    });

    res.json(result);
  } catch (error) {
    console.error('Settlement Error:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Delete existing order completely (with inventory reversal)
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const startTime = Date.now();
  try {
    const { id } = req.params;
    console.log(`[Order API] Starting deletion for: ${id}`);

    const result = await prisma.$transaction(async (tx) => {
      // 1. Fetch old order
      const oldOrder = await tx.order.findFirst({
        where: { 
          OR: [
            { id: id },
            { invoiceNo: id }
          ]
        },
        include: { 
          orderItems: true, 
          customer: true,
          salesReturns: {
            include: { returnItems: true }
          }
        }
      });

      if (!oldOrder) return { status: 404, error: 'Order not found' };

      const orderId = oldOrder.id;
      const invoiceNo = oldOrder.invoiceNo;
      console.log(`[Order API] Step 1: Found Order ${invoiceNo}`);

      // 2. REVERSE: Sales Returns
      if (oldOrder.salesReturns && oldOrder.salesReturns.length > 0) {
        console.log(`[Order API] Step 2: Reversing ${oldOrder.salesReturns.length} returns`);
        const returnOps = [];
        for (const ret of oldOrder.salesReturns) {
          for (const rItem of ret.returnItems) {
            returnOps.push(tx.product.update({
              where: { id: rItem.productId },
              data: { stockQuantity: { decrement: rItem.quantity } }
            }));
          }
          if (oldOrder.customerId) {
            returnOps.push(tx.customer.update({
              where: { id: oldOrder.customerId },
              data: { creditBalance: { decrement: ret.totalAmount } }
            }));
          }
          returnOps.push(tx.salesReturnItem.deleteMany({ where: { salesReturnId: ret.id } }));
          returnOps.push(tx.salesReturn.delete({ where: { id: ret.id } }));
        }
        await Promise.all(returnOps);
      }

      // 3. REVERSE: Customer Loyalty
      if (oldOrder.customerId && oldOrder.customer) {
        console.log(`[Order API] Step 3: Reversing Loyalty`);
        const pointsToReverse = (oldOrder.loyaltyPointsEarned || 0) - (oldOrder.loyaltyPointsRedeemed || 0);
        const customerUpdateData = {
          totalSpent: { decrement: oldOrder.grandTotal },
          creditBalance: { decrement: oldOrder.balance || 0 }
        };
        if (pointsToReverse > 0) {
          customerUpdateData.loyaltyPoints = { decrement: Math.min(oldOrder.customer.loyaltyPoints, pointsToReverse) };
        } else if (pointsToReverse < 0) {
          customerUpdateData.loyaltyPoints = { increment: Math.abs(pointsToReverse) };
        }
        await tx.customer.update({ where: { id: oldOrder.customerId }, data: customerUpdateData });
      }

      // 4. REVERSE: Order Items Stock & Recipes
      console.log(`[Order API] Step 4: Reversing Stock & Recipes`);
      
      const productIds = oldOrder.orderItems.map(i => i.productId);
      const productsFromDb = await tx.product.findMany({
        where: { id: { in: productIds } }
      });
      const productMap = new Map(productsFromDb.map(p => [p.id, p]));

      const itemOps = oldOrder.orderItems.map(item => {
        if (!item.productId) return null;
        return [
          tx.product.update({
            where: { id: item.productId },
            data: { stockQuantity: { increment: item.quantity } }
          }),
          tx.inventoryLog.create({
            data: {
              productId: item.productId,
              type: 'IN',
              quantity: item.quantity,
              reason: `Delete Reverse: ${invoiceNo}`
            }
          })
        ];
      }).flat().filter(Boolean);
      await Promise.all(itemOps);

      // Reverse raw material recipe stocks
      for (const item of oldOrder.orderItems) {
        const p = productMap.get(item.productId);
        if (p && p.recipe && Array.isArray(p.recipe)) {
          for (const ingredient of p.recipe) {
            const rawId = ingredient.rawMaterialId;
            const ingredientQty = Number(ingredient.quantity) || 0;
            const totalReverse = ingredientQty * item.quantity;
            if (rawId && totalReverse > 0) {
              await tx.rawMaterial.update({
                where: { id: rawId },
                data: { stockQuantity: { increment: totalReverse } }
              });
            }
          }
        }
      }

      // Free dining table only if it still points to this order
      if (oldOrder.tableId && oldOrder.orderType === 'Dine-in') {
        const tableRecord = await tx.table.findUnique({
          where: { id: oldOrder.tableId },
          select: { currentOrderId: true }
        });
        if (tableRecord && tableRecord.currentOrderId === orderId) {
          await tx.table.update({
            where: { id: oldOrder.tableId },
            data: {
              status: 'FREE',
              currentOrderId: null,
              runningOrderAmount: 0,
              occupiedAt: null
            }
          });
        }
      }

      // Close/cancel linked KOTs
      await tx.kOTItem.updateMany({
        where: { kot: { orderId } },
        data: { status: 'CANCELLED' }
      });
      await tx.kOT.updateMany({
        where: { orderId },
        data: { status: 'CANCELLED' }
      });

      // 5. CLEANUP: Expenses (exact invoice marker to avoid Invoice 10 matching Invoice 100)
      console.log(`[Order API] Step 5: Cleaning Expenses`);
      await tx.expense.deleteMany({
        where: {
          type: 'Discount',
          OR: [
            { description: { contains: `(Invoice #${invoiceNo})` } },
            { description: `Checkout discount for Invoice ${invoiceNo}` }
          ]
        }
      });

      // 6. DELETE: Final
      console.log(`[Order API] Step 6: Final Deletion`);
      await tx.orderItem.deleteMany({ where: { orderId: orderId } });
      await tx.payment.deleteMany({ where: { orderId: orderId } });
      await tx.order.delete({ where: { id: orderId } });

      return { status: 200, orderItems: oldOrder.orderItems, orderId, invoiceNo };
    }, { timeout: 30000 });

    if (result.status !== 200) {
      return res.status(result.status).json({ error: result.error });
    }

    // 7. Emit events
    try {
      const io = req.app.get('io');
      if (io) {
          io.emit('INVENTORY_UPDATE', { items: result.orderItems });
          io.emit('ORDER_DELETED', { id: result.orderId, invoiceNo: result.invoiceNo });
          io.emit('KOT_STATUS_UPDATED', { orderId: result.orderId });
      }
    } catch (ioErr) {
      console.error('[Order API] Socket Error:', ioErr);
    }

    console.log(`[Order API] Delete Success for ${id}`);
    res.json({ success: true, message: 'Order and associated data deleted successfully' });
  } catch (error) {
    console.error(`[Order API] Delete FAILED for ${req.params.id}:`, error);
    res.status(error.status || 500).json({ 
      error: error.message || 'Failed to delete order',
      code: error.code || 'UNKNOWN_ERROR'
    });
  }
});

// Place customer order request from QR Menu (Public)
router.post('/qr-request', async (req, res) => {
  try {
    const { 
      orderItems, discount = 0,
      orderType, tableName, tableId, notes, 
      customerName, customerPhone
    } = req.body;

    if (!Array.isArray(orderItems) || orderItems.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    for (const item of orderItems) {
      const pid = item?.productId || item?.id;
      const qty = Number(item?.quantity);
      if (!pid || !Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ error: 'Each order item must have a valid productId and positive quantity.' });
      }
    }

    const safeCustomerName = (customerName && String(customerName).trim()) ? String(customerName).trim() : 'QR Guest';
    const safeCustomerPhone = (customerPhone && String(customerPhone).trim()) ? String(customerPhone).trim() : null;
    const customerHeader = safeCustomerPhone
      ? `Guest: ${safeCustomerName} | Phone: ${safeCustomerPhone}`
      : `Guest: ${safeCustomerName}`;
    const combinedNotes = notes && String(notes).trim()
      ? `${customerHeader}\n${String(notes).trim()}`
      : customerHeader;

    let order;
    const MAX_RETRIES = 5;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        order = await prisma.$transaction(async (tx) => {
          const productIds = [...new Set(orderItems.map(i => i.productId || i.id))];
          const products = await tx.product.findMany({
            where: { id: { in: productIds }, is_active: true },
            select: {
              id: true,
              sellingPrice: true,
              mrp: true,
              gstRate: true,
              variants: true,
              addons: true
            }
          });
          const productMap = new Map(products.map(p => [p.id, p]));

          let computedSubtotal = 0;
          let computedTaxTotal = 0;
          const itemsData = orderItems.map(item => {
            const pid = item.productId || item.id;
            const product = productMap.get(pid);
            if (!product) {
              throw makeHttpError(400, `Product ${pid} not found or unavailable.`);
            }
            const qty = Number(item.quantity);

            // Authoritative base/variant price from DB
            let authBasePrice = Number(product.sellingPrice) || 0;
            if (item.variant && Array.isArray(product.variants)) {
              const matchedVariant = product.variants.find(
                v => v && v.name && String(v.name) === String(item.variant)
              );
              if (matchedVariant && Number.isFinite(Number(matchedVariant.price))) {
                authBasePrice = Number(matchedVariant.price);
              }
            }

            // Authoritative modifiers/addon prices from DB
            let authModifiersPrice = 0;
            if (Array.isArray(item.modifiers)) {
              const dbAddons = Array.isArray(product.addons) ? product.addons : [];
              for (const m of item.modifiers) {
                if (!m) continue;
                const matchedAddon = m.name
                  ? dbAddons.find(a => a && a.name && String(a.name) === String(m.name))
                  : null;
                if (matchedAddon && Number.isFinite(Number(matchedAddon.price))) {
                  authModifiersPrice += Number(matchedAddon.price);
                } else if (dbAddons.length === 0 && Number.isFinite(Number(m.price)) && Number(m.price) >= 0) {
                  authModifiersPrice += Number(m.price);
                }
              }
            }

            const authUnitPrice = authBasePrice + authModifiersPrice;
            const gst = Number.isFinite(Number(product.gstRate)) && Number(product.gstRate) >= 0 ? Number(product.gstRate) : 0;
            const lineSub = authUnitPrice * qty;
            const taxAmount = lineSub * (gst / 100);
            const total = lineSub + taxAmount;

            computedSubtotal += lineSub;
            computedTaxTotal += taxAmount;

            return {
              productId: pid,
              quantity: qty,
              price: authUnitPrice,
              mrp: Number(product.mrp) || authUnitPrice,
              discount: 0,
              taxAmount,
              total,
              notes: item.notes || null,
              variant: item.variant || null,
              modifiers: item.modifiers || null
            };
          });

          const safeDiscount = Math.max(0, Math.min(Number(discount) || 0, computedSubtotal));
          const computedGrandTotal = Math.max(0, computedSubtotal + computedTaxTotal - safeDiscount);
          const computedRoundedTotal = Math.round(computedGrandTotal);
          const uniqueInvoiceNo = attempt < MAX_RETRIES - 1
            ? `QR-${Math.floor(100000 + Math.random() * 900000)}`
            : `QR-${Date.now().toString().slice(-8)}`;

          return tx.order.create({
            data: {
              invoiceNo: uniqueInvoiceNo,
              subtotal: computedSubtotal,
              discount: safeDiscount,
              taxTotal: computedTaxTotal,
              grandTotal: computedGrandTotal,
              roundedTotal: computedRoundedTotal,
              amountPaid: 0,
              balance: computedRoundedTotal,
              paymentMode: 'PENDING',
              orderType: orderType || 'Dine-in',
              status: 'PENDING_APPROVAL',
              tableName: tableName || null,
              tableId: tableId || null,
              notes: combinedNotes,
              orderItems: {
                create: itemsData
              }
            },
            include: {
              orderItems: {
                include: { product: true }
              }
            }
          });
        });
        break;
      } catch (txErr) {
        if (txErr.code === 'P2002' && attempt < MAX_RETRIES - 1) {
          continue;
        }
        throw txErr;
      }
    }

    // Notify staff via Socket.io
    try {
      const io = req.app.get('io');
      if (io) {
        io.emit('QR_ORDER_REQUESTED', order);
      }
    } catch (err) {
      console.error('Socket notification failed for QR request:', err);
    }

    res.json({ success: true, order });
  } catch (error) {
    console.error('QR Request Error:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Approve order request
router.post('/:id/approve', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    const MAX_RETRIES = 3;
    let order;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        order = await prisma.$transaction(async (tx) => {
          const pendingOrder = await tx.order.findUnique({
            where: { id },
            include: { orderItems: { include: { product: true } } }
          });

          if (!pendingOrder) {
            throw makeHttpError(404, 'Order request not found');
          }

          if (pendingOrder.status !== 'PENDING_APPROVAL') {
            throw makeHttpError(400, 'Order is already approved or processed');
          }

          // Generate invoiceNo inside transaction
          const finalInvoiceNo = await getNextInvoiceNo(tx);

          // Update order status to PENDING (running order), set invoiceNo and kotCount: 1
          const updatedOrder = await tx.order.update({
            where: { id },
            data: {
              status: 'PENDING',
              invoiceNo: finalInvoiceNo,
              kotCount: 1
            },
            include: {
              orderItems: { include: { product: true } }
            }
          });

          // Deduct product & recipe stock and create InventoryLog entries
          const productDeductMap = {};
          const recipeDeductMap = {};
          const invLogs = [];

          for (const item of updatedOrder.orderItems) {
            const pid = item.productId;
            const qty = Number(item.quantity) || 0;
            if (!pid || qty <= 0) continue;

            productDeductMap[pid] = (productDeductMap[pid] || 0) + qty;
            invLogs.push({
              productId: pid,
              type: 'OUT',
              quantity: qty,
              reason: `QR Order Approved ${finalInvoiceNo}`
            });

            const p = item.product;
            if (p && p.recipe && Array.isArray(p.recipe)) {
              for (const ingredient of p.recipe) {
                const rawId = ingredient.rawMaterialId;
                const ingredientQty = Number(ingredient.quantity) || 0;
                const totalDeduct = ingredientQty * qty;
                if (rawId && totalDeduct > 0) {
                  recipeDeductMap[rawId] = (recipeDeductMap[rawId] || 0) + totalDeduct;
                }
              }
            }
          }

          const deductOps = [];
          for (const [pid, qty] of Object.entries(productDeductMap)) {
            deductOps.push(
              tx.product.update({
                where: { id: pid },
                data: { stockQuantity: { decrement: qty } }
              })
            );
          }
          for (const [rawId, totalDeduct] of Object.entries(recipeDeductMap)) {
            deductOps.push(
              tx.rawMaterial.update({
                where: { id: rawId },
                data: { stockQuantity: { decrement: totalDeduct } }
              })
            );
          }
          if (invLogs.length > 0) {
            deductOps.push(tx.inventoryLog.createMany({ data: invLogs }));
          }
          await Promise.all(deductOps);

          // If it's a Dine-in order, lock the table
          if (updatedOrder.orderType === 'Dine-in' && updatedOrder.tableId) {
            await tx.table.update({
              where: { id: updatedOrder.tableId },
              data: {
                status: 'OCCUPIED',
                currentOrderId: updatedOrder.id,
                occupiedAt: new Date(),
                runningOrderAmount: updatedOrder.roundedTotal
              }
            });
          }

          // Generate a KOT automatically for this order inside transaction
          const latestKots = await tx.kOT.findMany({
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: { kotNo: true }
          });
          let maxKotNum = 0;
          latestKots.forEach(k => {
            const match = k.kotNo.match(/^KOT-(\d+)/);
            if (match) {
              const num = parseInt(match[1], 10);
              if (num > maxKotNum) {
                maxKotNum = num;
              }
            }
          });
          const kotNo = `KOT-${(maxKotNum + 1).toString().padStart(3, '0')}`;

          await tx.kOT.create({
            data: {
              kotNo,
              orderId: updatedOrder.id,
              tableId: updatedOrder.tableId || null,
              tableName: updatedOrder.tableName || null,
              waiterName: updatedOrder.waiterName || 'QR Order',
              orderType: updatedOrder.orderType,
              status: 'PENDING',
              items: {
                create: updatedOrder.orderItems.map(item => ({
                  productId: item.productId,
                  name: item.product?.name || 'Item',
                  quantity: item.quantity,
                  notes: item.notes || null,
                  variant: item.variant || null,
                  modifiers: item.modifiers || null
                }))
              }
            }
          });

          return updatedOrder;
        }, { timeout: 15000 });
        break;
      } catch (txErr) {
        if (txErr.code === 'P2002' && attempt < MAX_RETRIES - 1) {
          continue;
        }
        throw txErr;
      }
    }

    // Emit event to update KDS and POS screens after transaction resolves
    try {
      const io = req.app.get('io');
      if (io) {
        io.emit('QR_ORDER_PROCESSED', { id });
        io.emit('ORDER_CREATED', order);
        io.emit('KOT_CREATED', { orderId: order.id });
        io.emit('INVENTORY_UPDATE', { items: order.orderItems });
      }
    } catch (err) {
      console.error(err);
    }

    res.json({ success: true, order });
  } catch (error) {
    console.error('Approve Error:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Reject order request (strictly only for PENDING_APPROVAL orders)
router.post('/:id/reject', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;

    await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id }
      });

      if (!order) {
        throw makeHttpError(404, 'Order request not found');
      }

      if (order.status !== 'PENDING_APPROVAL') {
        throw makeHttpError(400, 'Only pending QR approval requests can be rejected.');
      }

      await tx.orderItem.deleteMany({
        where: { orderId: id }
      });

      await tx.order.delete({
        where: { id }
      });
    });

    try {
      const io = req.app.get('io');
      if (io) {
        io.emit('QR_ORDER_PROCESSED', { id });
      }
    } catch (err) {
      console.error(err);
    }

    res.json({ success: true, message: 'Order request rejected' });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

module.exports = router;
