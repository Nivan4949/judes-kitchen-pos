const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

const VALID_TABLE_STATUSES = ['FREE', 'OCCUPIED', 'RESERVED', 'CLEANING', 'BILLING'];

function handlePrismaError(res, error, defaultStatus = 500) {
  if (error?.code === 'P2025') {
    return res.status(404).json({ error: 'Record not found' });
  }
  if (error?.code === 'P2002') {
    return res.status(409).json({ error: 'A record with that unique value already exists' });
  }
  return res.status(error?.status || defaultStatus).json({ error: error.message });
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function getOrderLevelDiscount(order, items) {
  const itemDiscounts = items.reduce((sum, i) => sum + (Number(i.discount) || 0), 0);
  return Math.max(0, (Number(order.discount) || 0) - itemDiscounts);
}

function modifiersSignature(modifiers) {
  if (!modifiers) return '';
  try {
    return JSON.stringify(modifiers);
  } catch {
    return String(modifiers);
  }
}

// Get all tables (with section and active running order, if occupied)
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER', 'KITCHEN']), async (req, res) => {
  try {
    const tables = await prisma.table.findMany({
      include: {
        section: true
      },
      orderBy: {
        number: 'asc'
      }
    });
    res.json(tables);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all table sections
router.get('/sections', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const sections = await prisma.tableSection.findMany({
      orderBy: {
        name: 'asc'
      }
    });
    res.json(sections);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create a table section
router.post('/sections', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Section name is required' });

  try {
    const section = await prisma.tableSection.create({
      data: { name }
    });
    res.json(section);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Delete a table section
router.delete('/sections/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  try {
    // Delete section (Prisma will set sectionId to null in tables, or we can handle it)
    await prisma.tableSection.delete({
      where: { id }
    });
    res.json({ message: 'Section deleted successfully' });
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Create a new table
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { number, capacity, sectionId } = req.body;
  if (!number || !capacity) {
    return res.status(400).json({ error: 'Table number and capacity are required' });
  }

  try {
    const table = await prisma.table.create({
      data: {
        number,
        capacity: Number(capacity),
        sectionId: sectionId || null,
        status: 'FREE'
      }
    });
    res.json(table);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Update a table (CASHIER/WAITER may update status/active order fields only)
router.put('/:id', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  const { id } = req.params;
  const { number, capacity, sectionId, status, currentOrderId, runningOrderAmount } = req.body;

  const isManagerOrAdmin = ['ADMIN', 'MANAGER'].includes(req.user?.role);
  if (!isManagerOrAdmin && (number !== undefined || capacity !== undefined || sectionId !== undefined)) {
    return res.status(403).json({ error: 'Only ADMIN or MANAGER can edit table number, capacity, or section.' });
  }

  if (status !== undefined && !VALID_TABLE_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Invalid table status. Allowed: ${VALID_TABLE_STATUSES.join(', ')}` });
  }

  try {
    const updateData = {};
    if (isManagerOrAdmin) {
      if (number !== undefined) updateData.number = number;
      if (capacity !== undefined) {
        const parsedCap = Number(capacity);
        if (!Number.isFinite(parsedCap) || parsedCap <= 0) {
          return res.status(400).json({ error: 'Capacity must be a positive number' });
        }
        updateData.capacity = Math.trunc(parsedCap);
      }
      if (sectionId !== undefined) updateData.sectionId = sectionId || null;
    }
    if (status !== undefined) {
      updateData.status = status;
      if (status === 'FREE') {
        updateData.currentOrderId = null;
        updateData.runningOrderAmount = 0;
        updateData.occupiedAt = null;
      } else if (status === 'OCCUPIED') {
        updateData.occupiedAt = new Date();
      }
    }
    if (currentOrderId !== undefined && status !== 'FREE') {
      updateData.currentOrderId = currentOrderId;
    }
    if (runningOrderAmount !== undefined && status !== 'FREE') {
      const parsedAmt = Number(runningOrderAmount);
      if (Number.isFinite(parsedAmt)) {
        updateData.runningOrderAmount = parsedAmt;
      }
    }

    const table = await prisma.table.update({
      where: { id },
      data: updateData
    });
    res.json(table);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Delete a table
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  try {
    const table = await prisma.table.findUnique({ where: { id } });
    if (!table) {
      return res.status(404).json({ error: 'Table not found' });
    }
    if (table.status === 'OCCUPIED') {
      return res.status(400).json({ error: 'Cannot delete an occupied table' });
    }

    await prisma.table.delete({ where: { id } });
    res.json({ message: 'Table deleted successfully' });
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Transfer Table Order
router.post('/transfer', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  const { sourceTableId, targetTableId } = req.body;
  if (!sourceTableId || !targetTableId) {
    return res.status(400).json({ error: 'Source and target tables are required' });
  }
  if (sourceTableId === targetTableId) {
    return res.status(400).json({ error: 'Source and target tables must be different' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const sourceTable = await tx.table.findUnique({ where: { id: sourceTableId } });
      const targetTable = await tx.table.findUnique({ where: { id: targetTableId } });

      if (!sourceTable || sourceTable.status !== 'OCCUPIED' || !sourceTable.currentOrderId) {
        throw makeHttpError(400, 'Source table must be occupied and have a running order');
      }

      if (!targetTable || targetTable.status !== 'FREE') {
        throw makeHttpError(400, 'Target table must be free to transfer order');
      }

      const sourceOrder = await tx.order.findUnique({ where: { id: sourceTable.currentOrderId } });
      if (!sourceOrder) {
        throw makeHttpError(404, 'Running order linked to source table was not found');
      }

      // Transfer order details to target table
      await tx.table.update({
        where: { id: targetTableId },
        data: {
          status: 'OCCUPIED',
          currentOrderId: sourceTable.currentOrderId,
          runningOrderAmount: sourceTable.runningOrderAmount,
          occupiedAt: sourceTable.occupiedAt
        }
      });

      // Update Order record itself with the target table details
      await tx.order.update({
        where: { id: sourceTable.currentOrderId },
        data: {
          tableId: targetTableId,
          tableName: targetTable.number
        }
      });

      // Update linked KOT records with target table details
      await tx.kOT.updateMany({
        where: { orderId: sourceTable.currentOrderId },
        data: {
          tableId: targetTableId,
          tableName: targetTable.number
        }
      });

      // Free source table
      await tx.table.update({
        where: { id: sourceTableId },
        data: {
          status: 'FREE',
          currentOrderId: null,
          runningOrderAmount: 0,
          occupiedAt: null
        }
      });

      return {
        success: true,
        orderId: sourceOrder.id,
        sourceTableId,
        targetTableId,
        message: `Order transferred from Table ${sourceTable.number} to Table ${targetTable.number}`
      };
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('TABLE_UPDATED', { sourceTableId, targetTableId });
      io.emit('ORDER_UPDATED', { id: result.orderId });
    }

    res.json(result);
  } catch (error) {
    handlePrismaError(res, error, 400);
  }
});

// Merge Tables (Combines source running order into target table's running order)
router.post('/merge', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { sourceTableId, targetTableId } = req.body;
  if (!sourceTableId || !targetTableId) {
    return res.status(400).json({ error: 'Source and target tables are required' });
  }
  if (sourceTableId === targetTableId) {
    return res.status(400).json({ error: 'Cannot merge a table into itself' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const sourceTable = await tx.table.findUnique({ where: { id: sourceTableId } });
      const targetTable = await tx.table.findUnique({ where: { id: targetTableId } });

      if (!sourceTable || sourceTable.status !== 'OCCUPIED' || !sourceTable.currentOrderId) {
        throw makeHttpError(400, 'Source table must be occupied with a running order');
      }
      if (!targetTable || targetTable.status !== 'OCCUPIED' || !targetTable.currentOrderId) {
        throw makeHttpError(400, 'Target table must be occupied with a running order to merge');
      }
      if (sourceTable.currentOrderId === targetTable.currentOrderId) {
        throw makeHttpError(400, 'Both tables point to the same order');
      }

      const [sourceOrder, targetOrder] = await Promise.all([
        tx.order.findUnique({
          where: { id: sourceTable.currentOrderId },
          include: { orderItems: true }
        }),
        tx.order.findUnique({
          where: { id: targetTable.currentOrderId },
          include: { orderItems: true }
        })
      ]);

      if (!sourceOrder) throw makeHttpError(404, 'Source running order not found');
      if (!targetOrder) throw makeHttpError(404, 'Target running order not found');

      const sourceOrderLevelDiscount = getOrderLevelDiscount(sourceOrder, sourceOrder.orderItems);
      const targetOrderLevelDiscount = getOrderLevelDiscount(targetOrder, targetOrder.orderItems);
      const combinedOrderLevelDiscount = targetOrderLevelDiscount + sourceOrderLevelDiscount;
      const combinedParcelCharge = (Number(targetOrder.parcelCharge) || 0) + (Number(sourceOrder.parcelCharge) || 0);
      const combinedDeliveryCharge = (Number(targetOrder.deliveryCharge) || 0) + (Number(sourceOrder.deliveryCharge) || 0);
      const preservedAmountPaid = Number(targetOrder.amountPaid) || 0;

      // Move source order items to target order (matching productId, variant, notes, and modifiers)
      for (const item of sourceOrder.orderItems) {
        const candidates = await tx.orderItem.findMany({
          where: {
            orderId: targetTable.currentOrderId,
            productId: item.productId,
            variant: item.variant,
            notes: item.notes
          }
        });
        const itemModSig = modifiersSignature(item.modifiers);
        const existing = candidates.find(c => modifiersSignature(c.modifiers) === itemModSig);

        if (existing) {
          await tx.orderItem.update({
            where: { id: existing.id },
            data: {
              quantity: existing.quantity + item.quantity,
              discount: (Number(existing.discount) || 0) + (Number(item.discount) || 0),
              taxAmount: existing.taxAmount + item.taxAmount,
              total: existing.total + item.total
            }
          });
        } else {
          await tx.orderItem.create({
            data: {
              orderId: targetTable.currentOrderId,
              productId: item.productId,
              quantity: item.quantity,
              price: item.price,
              mrp: item.mrp,
              discount: item.discount,
              taxAmount: item.taxAmount,
              total: item.total,
              notes: item.notes,
              variant: item.variant,
              modifiers: item.modifiers
            }
          });
        }
      }

      // Delete source order items & payments before deleting source order
      await tx.orderItem.deleteMany({
        where: { orderId: sourceTable.currentOrderId }
      });
      await tx.payment.deleteMany({
        where: { orderId: sourceTable.currentOrderId }
      });

      // Update KOT records linked to the source order to point to target order
      await tx.kOT.updateMany({
        where: { orderId: sourceTable.currentOrderId },
        data: {
          orderId: targetTable.currentOrderId,
          tableId: targetTableId,
          tableName: targetTable.number
        }
      });

      // Fetch target order totals and update (preserving order-level discount/charges/amountPaid)
      const allTargetItems = await tx.orderItem.findMany({
        where: { orderId: targetTable.currentOrderId }
      });

      const subtotal = allTargetItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      const taxTotal = allTargetItems.reduce((sum, item) => sum + item.taxAmount, 0);
      const itemDiscounts = allTargetItems.reduce((sum, item) => sum + (Number(item.discount) || 0), 0);
      const totalDiscount = itemDiscounts + combinedOrderLevelDiscount;
      const grandTotal = Math.max(0, subtotal + taxTotal - totalDiscount + combinedParcelCharge + combinedDeliveryCharge);
      const roundedTotal = Math.floor(grandTotal);
      const balance = Math.max(0, roundedTotal - preservedAmountPaid);

      await tx.order.update({
        where: { id: targetTable.currentOrderId },
        data: {
          subtotal,
          discount: totalDiscount,
          taxTotal,
          parcelCharge: combinedParcelCharge,
          deliveryCharge: combinedDeliveryCharge,
          grandTotal,
          roundedTotal,
          amountPaid: preservedAmountPaid,
          balance
        }
      });

      // Update target table amount
      await tx.table.update({
        where: { id: targetTableId },
        data: {
          runningOrderAmount: grandTotal
        }
      });

      // Delete source order
      await tx.order.delete({
        where: { id: sourceTable.currentOrderId }
      });

      // Free source table
      await tx.table.update({
        where: { id: sourceTableId },
        data: {
          status: 'FREE',
          currentOrderId: null,
          runningOrderAmount: 0,
          occupiedAt: null
        }
      });

      return {
        success: true,
        targetOrderId: targetTable.currentOrderId,
        sourceTableId,
        targetTableId,
        message: 'Tables merged successfully'
      };
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('TABLE_UPDATED', { sourceTableId, targetTableId });
      io.emit('ORDER_UPDATED', { id: result.targetOrderId });
    }

    res.json(result);
  } catch (error) {
    handlePrismaError(res, error, 400);
  }
});

// Split Order / Table (Splits selected items to a new table or takeaway order)
router.post('/split', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { sourceTableId, targetTableId, itemsToSplit } = req.body;
  // itemsToSplit: Array of { orderItemId: string, quantity: number }

  if (!sourceTableId || !Array.isArray(itemsToSplit) || itemsToSplit.length === 0) {
    return res.status(400).json({ error: 'Source table and items to split are required' });
  }
  if (targetTableId && sourceTableId === targetTableId) {
    return res.status(400).json({ error: 'Target table must be different from source table' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const sourceTable = await tx.table.findUnique({ where: { id: sourceTableId } });
      if (!sourceTable || sourceTable.status !== 'OCCUPIED' || !sourceTable.currentOrderId) {
        throw makeHttpError(400, 'Source table must be occupied with a running order');
      }

      // Fetch running order for source table
      const sourceOrder = await tx.order.findUnique({
        where: { id: sourceTable.currentOrderId },
        include: { orderItems: true }
      });
      if (!sourceOrder) {
        throw makeHttpError(404, 'Running order linked to source table was not found');
      }

      const sourceOrderLevelDiscount = getOrderLevelDiscount(sourceOrder, sourceOrder.orderItems);
      const sourceParcelCharge = Number(sourceOrder.parcelCharge) || 0;
      const sourceDeliveryCharge = Number(sourceOrder.deliveryCharge) || 0;
      const sourceAmountPaid = Number(sourceOrder.amountPaid) || 0;

      let targetTable = null;
      if (targetTableId) {
        targetTable = await tx.table.findUnique({ where: { id: targetTableId } });
        if (!targetTable || targetTable.status !== 'FREE') {
          throw makeHttpError(400, 'Target table must be free');
        }
      }

      // Generate invoice number for the split order
      const rawMax = await tx.$queryRaw`
        SELECT MAX(CAST("invoiceNo" AS INTEGER)) as "maxNum" 
        FROM "Order" 
        WHERE "invoiceNo" ~ '^[0-9]+$' AND "invoiceNo" NOT LIKE '9%'
      `;
      const maxNum = Number(rawMax[0]?.maxNum) || 99;
      const invoiceNo = (maxNum + 1).toString();

      // Create new order
      const newOrder = await tx.order.create({
        data: {
          invoiceNo,
          orderType: targetTable ? 'Dine-in' : 'Takeaway',
          paymentMode: 'CASH',
          status: 'PENDING',
          tableId: targetTableId || null,
          tableName: targetTable ? targetTable.number : null,
          subtotal: 0,
          discount: 0,
          taxTotal: 0,
          grandTotal: 0,
          roundedTotal: 0,
          amountPaid: 0,
          balance: 0,
          creatorId: req.user?.id || null
        }
      });
      const targetOrderId = newOrder.id;

      // Track remaining quantities per source item in case of duplicate entries in itemsToSplit
      const itemStateMap = new Map(
        sourceOrder.orderItems.map(i => [i.id, { ...i }])
      );

      // Transfer split items
      for (const splitInfo of itemsToSplit) {
        const splitQty = Number(splitInfo?.quantity);
        if (!splitInfo?.orderItemId || !Number.isFinite(splitQty) || splitQty <= 0) {
          throw makeHttpError(400, 'Each split item must have a valid orderItemId and positive quantity');
        }

        const sourceItem = itemStateMap.get(splitInfo.orderItemId);
        if (!sourceItem) {
          throw makeHttpError(404, `Item ${splitInfo.orderItemId} not found in order`);
        }

        if (splitQty > sourceItem.quantity) {
          throw makeHttpError(400, `Cannot split more quantity than ordered for ${sourceItem.productId}`);
        }

        const ratio = splitQty / sourceItem.quantity;
        const splitDiscount = (Number(sourceItem.discount) || 0) * ratio;
        const splitTax = sourceItem.taxAmount * ratio;
        const splitTotal = sourceItem.total * ratio;

        // Add to new order
        await tx.orderItem.create({
          data: {
            orderId: targetOrderId,
            productId: sourceItem.productId,
            quantity: splitQty,
            price: sourceItem.price,
            mrp: sourceItem.mrp,
            discount: splitDiscount,
            taxAmount: splitTax,
            total: splitTotal,
            notes: sourceItem.notes,
            variant: sourceItem.variant,
            modifiers: sourceItem.modifiers
          }
        });

        // Deduct from old order
        const remainingQty = sourceItem.quantity - splitQty;
        if (remainingQty <= 0) {
          await tx.orderItem.delete({ where: { id: sourceItem.id } });
          itemStateMap.delete(sourceItem.id);
        } else {
          const updatedItem = {
            ...sourceItem,
            quantity: remainingQty,
            discount: (Number(sourceItem.discount) || 0) - splitDiscount,
            taxAmount: sourceItem.taxAmount - splitTax,
            total: sourceItem.total - splitTotal
          };
          await tx.orderItem.update({
            where: { id: sourceItem.id },
            data: {
              quantity: updatedItem.quantity,
              discount: updatedItem.discount,
              taxAmount: updatedItem.taxAmount,
              total: updatedItem.total
            }
          });
          itemStateMap.set(sourceItem.id, updatedItem);
        }
      }

      // Re-calculate totals for source order (preserving order-level discount, charges, amountPaid)
      const remainingSourceItems = await tx.orderItem.findMany({
        where: { orderId: sourceTable.currentOrderId }
      });

      const srcSub = remainingSourceItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      const srcTax = remainingSourceItems.reduce((sum, item) => sum + item.taxAmount, 0);
      const srcItemDiscount = remainingSourceItems.reduce((sum, item) => sum + (Number(item.discount) || 0), 0);
      const srcTotalDiscount = remainingSourceItems.length > 0 ? srcItemDiscount + sourceOrderLevelDiscount : 0;
      const srcCharges = remainingSourceItems.length > 0 ? sourceParcelCharge + sourceDeliveryCharge : 0;
      const srcGrand = Math.max(0, srcSub + srcTax - srcTotalDiscount + srcCharges);
      const srcRounded = Math.floor(srcGrand);
      const srcBalance = Math.max(0, srcRounded - sourceAmountPaid);

      await tx.order.update({
        where: { id: sourceTable.currentOrderId },
        data: {
          subtotal: srcSub,
          discount: srcTotalDiscount,
          taxTotal: srcTax,
          grandTotal: srcGrand,
          roundedTotal: srcRounded,
          balance: srcBalance,
          status: remainingSourceItems.length === 0 && srcBalance <= 0 ? 'CANCELLED' : sourceOrder.status
        }
      });

      // Free source table if all items moved, otherwise update running amount
      if (remainingSourceItems.length === 0) {
        await tx.table.update({
          where: { id: sourceTableId },
          data: {
            status: 'FREE',
            currentOrderId: null,
            runningOrderAmount: 0,
            occupiedAt: null
          }
        });
      } else {
        await tx.table.update({
          where: { id: sourceTableId },
          data: {
            runningOrderAmount: srcGrand
          }
        });
      }

      // Re-calculate totals for target order
      const targetItems = await tx.orderItem.findMany({
        where: { orderId: targetOrderId }
      });

      const tgtSub = targetItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
      const tgtTax = targetItems.reduce((sum, item) => sum + item.taxAmount, 0);
      const tgtDiscount = targetItems.reduce((sum, item) => sum + (Number(item.discount) || 0), 0);
      const tgtGrand = Math.max(0, tgtSub + tgtTax - tgtDiscount);
      const tgtRounded = Math.floor(tgtGrand);

      await tx.order.update({
        where: { id: targetOrderId },
        data: {
          subtotal: tgtSub,
          discount: tgtDiscount,
          taxTotal: tgtTax,
          grandTotal: tgtGrand,
          roundedTotal: tgtRounded,
          balance: tgtRounded
        }
      });

      // Link target table if dine-in
      if (targetTable) {
        await tx.table.update({
          where: { id: targetTableId },
          data: {
            status: 'OCCUPIED',
            currentOrderId: targetOrderId,
            runningOrderAmount: tgtGrand,
            occupiedAt: new Date()
          }
        });
      }

      return {
        success: true,
        message: 'Order split successfully',
        newOrderId: targetOrderId,
        sourceOrderId: sourceTable.currentOrderId
      };
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('TABLE_UPDATED', { sourceTableId, targetTableId: targetTableId || null });
      io.emit('ORDER_UPDATED', { id: result.sourceOrderId });
      io.emit('ORDER_CREATED', { id: result.newOrderId });
    }

    res.json(result);
  } catch (error) {
    handlePrismaError(res, error, 400);
  }
});

module.exports = router;
