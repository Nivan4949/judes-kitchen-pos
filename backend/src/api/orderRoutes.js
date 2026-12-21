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
    
    // Explicit headers for binary delivery
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Invoice-${order.invoiceNo}.pdf`);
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

    return res.json({ success: true, message: 'WhatsApp message sent', whatsappStatus: waResult });
  } catch (error) {
    console.error('WhatsApp Share Error:', error);
    return res.status(500).json({ error: error.message });
  }
});
// --- END CUSTOMER WHATSAPP ROUTES ---

// Fetch all pending QR approvals
router.get('/pending-approvals', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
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
router.get('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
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

    if (!orderItems || orderItems.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    const orderCreatedAt = new Date();
    let inventoryLogs = [];

    let order;
    try {
      order = await prisma.$transaction(async (tx) => {
      // 1. PRE-FETCH PRODUCTS (without heavy base64 images), INVOICE SEQ/CHECK, AND DAILY ORDER NO IN PARALLEL
      const productIds = [...new Set(orderItems.map(item => item.productId || item.id))];
      const [productsFromDb, invoiceLookup, orderNo] = await Promise.all([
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
        clientInvoiceNo
          ? tx.order.findUnique({ where: { invoiceNo: String(clientInvoiceNo) }, select: { id: true } })
          : tx.$queryRaw`
              SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
              FROM "Order" 
              WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
            `,
        getNextOrderNo(tx, orderCreatedAt)
      ]);
      const productMap = new Map(productsFromDb.map(p => [p.id, p]));

      // 2. Determine Invoice Number (Trust Client first, Fallback to Server Seq)
      let invoiceNo = clientInvoiceNo;
      if (!clientInvoiceNo) {
        const maxNum = Number(invoiceLookup[0]?.maxNum) || 99;
        invoiceNo = (maxNum + 1).toString();
      } else if (invoiceLookup) {
        const rawMax = await tx.$queryRaw`
          SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
          FROM "Order" 
          WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
        `;
        const maxNum = Number(rawMax[0]?.maxNum) || 99;
        invoiceNo = (maxNum + 1).toString();
      }

      // 3. Validation
      for (const item of orderItems) {
        const pid = item.productId || item.id;
        const p = productMap.get(pid);
        if (!p) throw new Error(`Product ID ${pid} not found in database.`);
      }

      // 4. Create Order + Items + Payment in ONE nested call
      const earnRate = 100;
      const loyaltyPointsEarned = Math.floor(grandTotal / earnRate);
      const isPaid = (status === 'COMPLETED' || amountPaid >= grandTotal || balance <= 0);

      const orderBaseData = {
        id: id || undefined, // Respect the Client's Optimistic ID
        invoiceNo,
        orderNo,
        createdAt: orderCreatedAt,
        customerId,
        subtotal,
        discount,
        taxTotal,
        grandTotal,
        roundedTotal: roundedTotal || Math.floor(grandTotal),
        savings: savings || 0,
        amountPaid: Number(amountPaid) || 0,
        balance: Number(balance) || 0,
        paymentMode,
        orderType: orderType || 'Walk-in',
        loyaltyPointsEarned,
        loyaltyPointsRedeemed,
        status: status || (isPaid ? 'COMPLETED' : 'PENDING'),
        creatorId: req.user?.id || null,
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
            const price = item.price || item.sellingPrice || p.sellingPrice;
            const mrp = item.mrp || p.mrp || price;
            const gst = parseFloat(item.gstRate ?? p.gstRate ?? 18);
            
            return {
              productId: pid,
              quantity: item.quantity,
              price: price,
              mrp: mrp,
              discount: item.discount || 0,
              taxAmount: (price * (gst / 100)) * item.quantity,
              total: (price * item.quantity) + ((price * (gst / 100)) * item.quantity),
              notes: item.notes || null,
              variant: item.variant || null,
              modifiers: item.modifiers || null
            };
          })
        }
      };

      // Create payment record if payment was actually made
      if (amountPaid > 0) {
        orderBaseData.payments = {
          create: {
            method: paymentMode,
            amount: Number(amountPaid) || 0,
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
        const quantities = rawIds.map(id => recipeDeductMap[id]);
        postCreateTasks.push(
          tx.$executeRaw`
            UPDATE "RawMaterial" AS material
            SET "stockQuantity" = material."stockQuantity" - deduction.qty,
                "updatedAt" = CURRENT_TIMESTAMP
            FROM unnest(${rawIds}::text[], ${quantities}::double precision[]) AS deduction(id, qty)
            WHERE material.id = deduction.id
          `.then(updated => {
            if (updated !== rawIds.length) throw new Error('A recipe ingredient no longer exists.');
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
                  runningOrderAmount: grandTotal,
                  occupiedAt: new Date()
                }
          })
        );
      }

      // 7. Update Customer Loyalty & Credit Balances
      if (customerId) {
        postCreateTasks.push(
          tx.customer.update({
            where: { id: customerId },
            data: {
              loyaltyPoints: { increment: loyaltyPointsEarned - (loyaltyPointsRedeemed || 0) },
              totalSpent: { increment: Number(grandTotal) },
              creditBalance: { increment: Number(balance) || 0 },
              lastPurchaseDate: new Date()
            }
          })
        );
      }

      // 8. Auto-log Manual Discount as Expense
      if (manualDiscount && manualDiscount > 0) {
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
                description: `Checkout discount for Invoice ${invoiceNo}`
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
    } catch (txErr) {
      // Idempotency fallback: if client retried with same UUID, return existing order without error
      if (id && txErr.code === 'P2002') {
        const existing = await prisma.order.findUnique({
          where: { id },
          include: { orderItems: { include: { product: true } }, payments: true }
        });
        if (existing) {
          console.log(`[Order API] Idempotency P2002 Hit: Returning existing order ${id}.`);
          return res.json(existing);
        }
      }
      throw txErr;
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

    if (req.user?.id) {
      prisma.userActivity.create({
        data: {
          userId: req.user.id,
          type: 'SALE'
        }
      }).catch((err) => console.error('[Order API] Non-blocking activity log failed:', err.message));
    }
  } catch (error) {
    const elapsed = Date.now() - startTime;
    console.error(`[Order API] FAILED after ${elapsed}ms:`, error);
    res.status(500).json({ 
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
      waiterName, tableName, tableId, notes, 
      parcelCharge = 0, deliveryCharge = 0, shiftId, kotCount = 0
    } = req.body;

    const updatedOrder = await prisma.$transaction(async (tx) => {
      // 1. Fetch old order with items
      const oldOrder = await tx.order.findUnique({
        where: { id },
        include: { orderItems: true, customer: true }
      });
      if (!oldOrder) throw new Error('Order not found');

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
        await tx.customer.update({
          where: { id: oldOrder.customerId },
          data: {
            loyaltyPoints: { decrement: oldOrder.loyaltyPointsEarned - (oldOrder.loyaltyPointsRedeemed || 0) },
            totalSpent: { decrement: oldOrder.grandTotal },
            creditBalance: { decrement: oldOrder.balance || 0 }
          }
        });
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

      // 5. APPLY: Delete old mapping and prepare new
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      await tx.payment.deleteMany({ where: { orderId: id } });

      const earnRate = 100;
      const newLoyaltyPointsEarned = Math.floor(grandTotal / earnRate);
      const isPaid = (status === 'COMPLETED' || amountPaid >= grandTotal || balance <= 0);

      // Re-apply new items with parallel batching
      const applyStockPromises = [];
      const applyLogs = [];
      const applyRecipeMap = {};

      for (const item of newItems) {
        const pid = item.productId || item.id;
        if (!pid) continue;
        const p = productMap.get(pid);
        if (!p) throw new Error(`Product ${pid} not found`);

        applyStockPromises.push(
          tx.product.update({
            where: { id: pid },
            data: { stockQuantity: { decrement: item.quantity } }
          })
        );
        applyLogs.push({
          productId: pid,
          type: 'OUT',
          quantity: item.quantity,
          reason: `Edit Apply: ${oldOrder.invoiceNo}`
        });

        if (p.recipe && Array.isArray(p.recipe)) {
          for (const ingredient of p.recipe) {
            const rawId = ingredient.rawMaterialId;
            const ingredientQty = Number(ingredient.quantity) || 0;
            const totalDeduct = ingredientQty * item.quantity;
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
          customerId,
          subtotal,
          discount,
          taxTotal,
          grandTotal,
          amountPaid: Number(amountPaid) || 0,
          balance: Number(balance) || 0,
          paymentMode,
          loyaltyPointsEarned: newLoyaltyPointsEarned,
          status: status || (isPaid ? 'COMPLETED' : 'PENDING'),
          waiterName: waiterName || null,
          tableName: tableName || null,
          tableId: tableId || null,
          notes: notes || null,
          parcelCharge: Number(parcelCharge) || 0,
          deliveryCharge: Number(deliveryCharge) || 0,
          shiftId: shiftId || null,
          kotCount: Number(kotCount) || 0,
          orderItems: {
            create: newItems.map((item) => {
              const pid = item.productId || item.id;
              const p = productMap.get(pid);
              const price = item.price || item.sellingPrice || p.sellingPrice;
              const gst = parseFloat(item.gstRate ?? p.gstRate ?? 18);
              return {
                productId: pid,
                quantity: item.quantity,
                price: price,
                discount: item.discount || 0,
                taxAmount: (price * (gst / 100)) * item.quantity,
                total: (price * item.quantity) + ((price * (gst / 100)) * item.quantity),
                notes: item.notes || null,
                variant: item.variant || null,
                modifiers: item.modifiers || null
              };
            })
          },
          payments: {
            create: {
              method: paymentMode,
              amount: Number(amountPaid) || 0,
              status: 'SUCCESS'
            }
          }
        },
        include: { orderItems: { include: { product: true } }, payments: true }
      });

      // 7. Manage Dining Table Status
      if (tableId && oldOrder.orderType === 'Dine-in') {
        if (isPaid) {
          // Free table since it is paid
          await tx.table.update({
            where: { id: tableId },
            data: {
              status: 'FREE',
              currentOrderId: null,
              runningOrderAmount: 0,
              occupiedAt: null
            }
          });
        } else {
          // Table remains occupied, update active bill amount
          await tx.table.update({
            where: { id: tableId },
            data: {
              runningOrderAmount: grandTotal
            }
          });
        }
      }

      // 7. Update new customer loyalty
      if (customerId) {
        await tx.customer.update({
          where: { id: customerId },
          data: {
            loyaltyPoints: { increment: newLoyaltyPointsEarned },
            totalSpent: { increment: Number(grandTotal) },
            creditBalance: { increment: Number(balance) || 0 }
          }
        });
      }

      // 8. Auto-close KOTs if the order is settled/completed
      if (finalOrder.status === 'COMPLETED') {
        await tx.kOT.updateMany({
          where: { orderId: finalOrder.id },
          data: { status: 'SERVED' }
        });
        await tx.kOTItem.updateMany({
          where: { kot: { orderId: finalOrder.id } },
          data: { status: 'SERVED' }
        });
      }

      // 9. Emit events
      const io = req.app.get('io');
      if (io) {
          io.emit('INVENTORY_UPDATE', { items: newItems });
          io.emit('ORDER_UPDATED', finalOrder);
          if (finalOrder.status === 'COMPLETED') {
            io.emit('KOT_STATUS_UPDATED', { orderId: finalOrder.id });
          }
      }

      return finalOrder;
    }, { timeout: 30000 });

    console.log(`[Order API] Edit Success in ${Date.now() - startTime}ms`);
    res.json(updatedOrder);
  } catch (error) {
    console.error('[Order API] Edit FAILED:', error);
    res.status(500).json({ error: error.message });
  }
});

// Settle Credit Payment for an order
router.patch('/:id/settle-credit', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  const { settleAmount, method } = req.body;

  if (!settleAmount || settleAmount <= 0) {
    return res.status(400).json({ error: 'Valid settlement amount is required.' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Get the order and lock it
      const order = await tx.order.findUnique({
        where: { id },
        include: { customer: true }
      });

      if (!order) throw new Error('Order not found.');
      if (order.balance <= 0) throw new Error('Order is already fully paid.');
      
      const paymentAmount = Math.min(Number(settleAmount), order.balance);

      // 2. Update Order
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          amountPaid: { increment: paymentAmount },
          balance: { decrement: paymentAmount }
        }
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
    res.status(500).json({ error: error.message });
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

      // Free dining table if dine-in
      if (oldOrder.tableId && oldOrder.orderType === 'Dine-in') {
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

      // 5. CLEANUP: Expenses
      console.log(`[Order API] Step 5: Cleaning Expenses`);
      await tx.expense.deleteMany({
        where: {
          description: { contains: `Invoice ${invoiceNo}` },
          type: 'Discount'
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
      }
    } catch (ioErr) {
      console.error('[Order API] Socket Error:', ioErr);
    }

    console.log(`[Order API] Delete Success for ${id}`);
    res.json({ success: true, message: 'Order and associated data deleted successfully' });
  } catch (error) {
    console.error(`[Order API] Delete FAILED for ${id}:`, error);
    res.status(500).json({ 
      error: error.message || 'Failed to delete order',
      code: error.code || 'UNKNOWN_ERROR',
      details: error.stack
    });
  }
});

// Place customer order request from QR Menu (Public)
router.post('/qr-request', async (req, res) => {
  try {
    const { 
      orderItems, subtotal, discount = 0, taxTotal = 0, grandTotal = 0, 
      roundedTotal = 0, orderType, tableName, tableId, notes, 
      customerName, customerPhone
    } = req.body;

    if (!orderItems || orderItems.length === 0) {
      return res.status(400).json({ error: 'Order must contain at least one item.' });
    }

    const uniqueInvoiceNo = `QR-${Math.floor(100000 + Math.random() * 900000)}`;

    const order = await prisma.order.create({
      data: {
        invoiceNo: uniqueInvoiceNo,
        subtotal,
        discount,
        taxTotal,
        grandTotal,
        roundedTotal,
        amountPaid: 0,
        balance: roundedTotal,
        paymentMode: 'PENDING',
        orderType: orderType || 'Dine-in',
        status: 'PENDING_APPROVAL',
        tableName: tableName || null,
        tableId: tableId || null,
        notes: notes || null,
        customerName: customerName || 'QR Guest',
        customerPhone: customerPhone || null,
        orderItems: {
          create: orderItems.map(item => ({
            productId: item.productId || item.id,
            quantity: item.quantity,
            price: item.price || item.sellingPrice,
            mrp: item.mrp || item.price || item.sellingPrice || 0,
            taxAmount: item.taxAmount || 0,
            total: item.total || (item.quantity * (item.price || item.sellingPrice)),
            notes: item.notes || null,
            variant: item.variant || null,
            modifiers: item.modifiers || null
          }))
        }
      },
      include: {
        orderItems: {
          include: { product: true }
        }
      }
    });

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
    res.status(500).json({ error: error.message });
  }
});



// Approve order request
router.post('/:id/approve', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    
    // Find the pending order
    const pendingOrder = await prisma.order.findUnique({
      where: { id },
      include: { orderItems: true }
    });

    if (!pendingOrder) {
      return res.status(404).json({ error: 'Order request not found' });
    }

    if (pendingOrder.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ error: 'Order is already approved or processed' });
    }

    // Generate a fresh sequential invoice number
    let finalInvoiceNo;
    const rawMax = await prisma.$queryRaw`
      SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
      FROM "Order" 
      WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
    `;
    const maxNum = Number(rawMax[0]?.maxNum) || 99;
    finalInvoiceNo = String(maxNum + 1);

    // Update order status to PENDING (running order) and give it the safe sequential invoiceNo
    const order = await prisma.$transaction(async (tx) => {
      const updatedOrder = await tx.order.update({
        where: { id },
        data: {
          status: 'PENDING',
          invoiceNo: finalInvoiceNo
        },
        include: {
          orderItems: { include: { product: true } }
        }
      });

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

      // Generate a KOT automatically for this order (Robust sequential generator)
      const latestKots = await tx.kOT.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { kotNo: true }
      });
      let maxNum = 0;
      latestKots.forEach(k => {
        const match = k.kotNo.match(/^KOT-(\d+)/);
        if (match) {
          const num = parseInt(match[1], 10);
          if (num > maxNum) {
            maxNum = num;
          }
        }
      });
      const kotNo = `KOT-${(maxNum + 1).toString().padStart(3, '0')}`;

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
              name: item.product?.name || item.name || 'Item',
              quantity: item.quantity,
              notes: item.notes || null,
              variant: item.variant || null,
              modifiers: item.modifiers || null
            }))
          }
        }
      });

      return updatedOrder;
    });

    // Emit event to update KDS and POS screens
    try {
      const io = req.app.get('io');
      if (io) {
        io.emit('QR_ORDER_PROCESSED', { id });
        io.emit('ORDER_CREATED', order);
        io.emit('KOT_CREATED', { orderId: order.id });
      }
    } catch (err) {
      console.error(err);
    }

    res.json({ success: true, order });
  } catch (error) {
    console.error('Approve Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Reject order request
router.post('/:id/reject', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { id } = req.params;
    
    const order = await prisma.order.findUnique({
      where: { id }
    });

    if (!order) {
      return res.status(404).json({ error: 'Order request not found' });
    }

    await prisma.orderItem.deleteMany({
      where: { orderId: id }
    });

    await prisma.order.delete({
      where: { id }
    });

    try {
      const io = req.app.get('io');
      if (io) {
        io.emit('QR_ORDER_PROCESSED', { id });
      }
    } catch (err) {}

    res.json({ success: true, message: 'Order request rejected' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
