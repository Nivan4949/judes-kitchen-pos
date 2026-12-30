const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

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

// Bulk sync endpoints
router.post('/orders', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { orders } = req.body;
  if (!Array.isArray(orders)) {
    return res.status(400).json({ error: 'orders must be an array' });
  }

  const results = { synced: [], failed: [] };

  for (const orderData of orders) {
    try {
      if (!orderData || typeof orderData !== 'object') {
        throw new Error('Invalid order payload');
      }
      if (!Array.isArray(orderData.orderItems) || orderData.orderItems.length === 0) {
        throw new Error('Order items must be a non-empty array');
      }

      // Idempotency check using serverId (client-side UUID)
      if (orderData.id) {
        const existing = await prisma.order.findUnique({
          where: { serverId: orderData.id }
        });

        if (existing) {
          results.synced.push({ id: orderData.id, invoiceNo: existing.invoiceNo });
          continue;
        }
      }

      const syncOrder = await prisma.$transaction(async (tx) => {
        const grandTotal = Number(orderData.grandTotal) || 0;
        const amountPaid = Math.max(0, Number(orderData.amountPaid) || 0);
        const balance = Math.max(0, Number(orderData.balance) || 0);
        // Calculate loyalty points earned (1 point per ₹100 of grandTotal)
        const earnRate = 100;
        const loyaltyPointsEarned = Math.floor(grandTotal / earnRate);
        const loyaltyPointsRedeemed = Math.max(0, Math.floor(Number(orderData.loyaltyPointsRedeemed) || 0));

        // 1. Determine unique invoice number (Trust client first, then safe server fallback)
        let invoiceNo = orderData.invoiceNo;
        if (!invoiceNo || invoiceNo === 'undefined' || invoiceNo === 'null') {
          const rawMax = await tx.$queryRaw`
            SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
            FROM "Order" 
            WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
          `;
          const maxNum = Number(rawMax[0]?.maxNum) || 99;
          invoiceNo = (maxNum + 1).toString();
        } else {
          const existingNum = await tx.order.findUnique({ where: { invoiceNo: String(invoiceNo) } });
          if (existingNum) {
            const rawMax = await tx.$queryRaw`
              SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
              FROM "Order" 
              WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
            `;
            const maxNum = Number(rawMax[0]?.maxNum) || 99;
            invoiceNo = (maxNum + 1).toString();
          }
        }

        // 2. Validate customerId exists
        let customerId = orderData.customerId || null;
        if (customerId) {
          const customerExists = await tx.customer.findUnique({ where: { id: customerId } });
          if (!customerExists) {
            customerId = null;
          }
        }

        // 3. Validate creatorId exists
        let creatorId = orderData.creatorId || req.user.id;
        if (creatorId) {
          const userExists = await tx.user.findUnique({ where: { id: creatorId } });
          if (!userExists) {
            creatorId = req.user.id;
          }
        }

        // 4. Validate and construct order items
        const orderItemsToCreate = [];
        const validOrderItemsForInventory = [];

        for (const item of orderData.orderItems) {
          const qty = Number(item.quantity);
          if (!Number.isFinite(qty) || qty <= 0) {
            throw new Error(`Invalid item quantity: ${item.quantity}`);
          }
          const pid = item.productId || item.id;
          const productExists = pid ? await tx.product.findUnique({ where: { id: pid } }) : null;
          if (productExists) {
            const basePrice = Number(item.price ?? item.sellingPrice ?? productExists.sellingPrice) || 0;
            const modifiersPrice = Array.isArray(item.modifiers)
              ? item.modifiers.reduce((sum, m) => sum + (Number(m?.price) || 0), 0)
              : 0;
            const unitPrice = basePrice + modifiersPrice;
            const lineDiscount = Math.max(0, Number(item.discount) || 0);
            const gst = Number(item.gstRate ?? productExists.gstRate ?? 0) || 0;
            const taxableBase = Math.max(0, unitPrice * qty - lineDiscount);
            const taxAmount = taxableBase * (gst / 100);
            const total = taxableBase + taxAmount;

            orderItemsToCreate.push({
              productId: pid,
              quantity: qty,
              price: unitPrice,
              mrp: Number(item.mrp ?? productExists.mrp ?? unitPrice) || 0,
              discount: lineDiscount,
              taxAmount,
              total,
              notes: item.notes || null,
              variant: item.variant || null,
              modifiers: item.modifiers || null
            });
            validOrderItemsForInventory.push({ pid, quantity: qty });
          } else {
            console.warn(`Product ${pid} not found in DB during sync, skipping item.`);
          }
        }

        if (orderItemsToCreate.length === 0) {
          throw new Error('Sync Order failed: No valid products found in database for order items.');
        }

        const orderCreatedAt = new Date(orderData.createdAt || Date.now());
        const orderNo = await getNextOrderNo(tx, orderCreatedAt);

        const orderCreateData = {
          invoiceNo: String(invoiceNo),
          orderNo: orderNo,
          serverId: orderData.id || null,
          customerId: customerId,
          subtotal: Number(orderData.subtotal) || 0,
          discount: Number(orderData.discount) || 0,
          taxTotal: Number(orderData.taxTotal) || 0,
          grandTotal: grandTotal,
          roundedTotal: Number(orderData.roundedTotal) || Math.floor(grandTotal),
          amountPaid: amountPaid,
          balance: balance,
          paymentMode: orderData.paymentMode || 'CASH',
          orderType: orderData.orderType || 'Walk-in',
          tableId: orderData.tableId || null,
          tableName: orderData.tableName || null,
          waiterName: orderData.waiterName || null,
          notes: orderData.notes || null,
          parcelCharge: Number(orderData.parcelCharge) || 0,
          deliveryCharge: Number(orderData.deliveryCharge) || 0,
          shiftId: orderData.shiftId || null,
          loyaltyPointsEarned,
          loyaltyPointsRedeemed,
          status: balance > 0 ? 'PENDING' : 'COMPLETED',
          isSynced: true,
          creatorId: creatorId,
          createdAt: orderCreatedAt,
          orderItems: {
            create: orderItemsToCreate
          }
        };

        if (amountPaid > 0) {
          orderCreateData.payments = {
            create: {
              method: orderData.paymentMode || 'CASH',
              amount: amountPaid,
              status: 'SUCCESS'
            }
          };
        }

        const order = await tx.order.create({
          data: orderCreateData
        });

        // 5. Deduct inventory and log it for valid items
        for (const item of validOrderItemsForInventory) {
          await tx.product.update({
            where: { id: item.pid },
            data: { stockQuantity: { decrement: item.quantity } }
          });
          
          await tx.inventoryLog.create({
            data: {
              productId: item.pid,
              type: 'OUT',
              quantity: item.quantity,
              reason: `Offline Order ${invoiceNo}`
            }
          });
        }

        // 6. Update customer loyalty points and total spent
        if (customerId) {
          const netLoyaltyPoints = loyaltyPointsEarned - loyaltyPointsRedeemed;
          const customerUpdateData = {
            totalSpent: {
              increment: grandTotal
            },
            creditBalance: {
              increment: balance
            },
            lastPurchaseDate: orderCreatedAt
          };
          if (netLoyaltyPoints !== 0) {
            customerUpdateData.loyaltyPoints = {
              increment: netLoyaltyPoints
            };
          }
          await tx.customer.update({
            where: { id: customerId },
            data: customerUpdateData
          });
        }

        return order;
      });

      results.synced.push({ id: orderData.id, invoiceNo: syncOrder.invoiceNo });
      
      // Broadcast to other terminals
      const io = req.app.get('io');
      if (io) {
        io.emit('ORDER_SYNCED', { invoiceNo: syncOrder.invoiceNo });
      }

    } catch (error) {
      console.error('Sync Order Failed:', error);
      results.failed.push({ id: orderData.id, error: error.message });
    }
  }

  res.json(results);
});

module.exports = router;
