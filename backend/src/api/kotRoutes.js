const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Get active KOTs for Kitchen Display Screen (KDS)
router.get('/active', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER', 'KITCHEN']), async (req, res) => {
  try {
    const kots = await prisma.kOT.findMany({
      where: {
        status: { in: ['PENDING', 'PREPARING', 'READY'] }
      },
      include: {
        items: true
      },
      orderBy: {
        createdAt: 'asc'
      }
    });
    res.json(kots);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all KOTs
router.get('/', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER', 'KITCHEN']), async (req, res) => {
  try {
    const kots = await prisma.kOT.findMany({
      include: {
        items: true
      },
      orderBy: {
        createdAt: 'desc'
      }
    });
    res.json(kots);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const VALID_KOT_STATUSES = ['PENDING', 'PREPARING', 'READY', 'SERVED', 'CANCELLED'];

const makeKotKey = (productId, variant) => `${productId}::${variant || ''}`;

const parseKotKey = (key) => {
  const sepIdx = key.indexOf('::');
  if (sepIdx === -1) return { productId: key, variant: '' };
  return { productId: key.slice(0, sepIdx), variant: key.slice(sepIdx + 2) };
};

// Create KOT (Generates KOT for new or modified items)
router.post('/', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  const { orderId, tableId, tableName, waiterName, orderType, items, cancellationReasons } = req.body;
  // items: Array of { productId, name, quantity, notes, variant, modifiers }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'KOT must contain items' });
  }

  for (const item of items) {
    const qty = Number(item?.quantity);
    if (!item?.productId || !Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Each KOT item must have a valid productId and positive quantity' });
    }
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Calculate KOT Number (Robust sequential generator)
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

      // Aggregate duplicate request lines sharing the same composite key before diffing
      const aggregatedReqMap = new Map();
      items.forEach(item => {
        const key = makeKotKey(item.productId, item.variant);
        const qty = Number(item.quantity);
        if (aggregatedReqMap.has(key)) {
          const existing = aggregatedReqMap.get(key);
          existing.quantity += qty;
          if (item.notes && (!existing.notes || !existing.notes.includes(item.notes))) {
            existing.notes = existing.notes ? `${existing.notes}; ${item.notes}` : item.notes;
          }
        } else {
          aggregatedReqMap.set(key, {
            productId: item.productId,
            name: item.name || 'Item',
            quantity: qty,
            notes: item.notes || null,
            variant: item.variant || null,
            modifiers: item.modifiers || null
          });
        }
      });

      // 2. Repeat Order Logic: Find previous KOT items for this orderId (if it exists)
      let itemsToSubmit = [];
      let cancelledItems = [];

      if (orderId) {
        const existingKots = await tx.kOT.findMany({
          where: { orderId },
          include: { items: true }
        });

        // Net sent quantities and original names per composite key (productId::variant)
        const sentQtyMap = {};
        const sentNameMap = {};
        existingKots.forEach(kot => {
          kot.items.forEach(item => {
            const key = makeKotKey(item.productId, item.variant);
            if (!sentNameMap[key] && item.name) {
              sentNameMap[key] = item.name;
            }
            if (item.status !== 'CANCELLED') {
              sentQtyMap[key] = (sentQtyMap[key] || 0) + Number(item.quantity);
            } else if (kot.status === 'CANCELLED') {
              sentQtyMap[key] = (sentQtyMap[key] || 0) - Number(item.quantity);
            }
          });
        });

        const getReason = (key, productId, variant) =>
          (cancellationReasons && (
            cancellationReasons[key] ||
            cancellationReasons[`${productId}-${variant}`] ||
            cancellationReasons[productId]
          )) || 'ITEM CANCELLED';

        // Compare aggregated request items against previously sent quantities
        for (const [key, reqItem] of aggregatedReqMap.entries()) {
          const sentQty = Math.max(0, sentQtyMap[key] || 0);
          const diff = reqItem.quantity - sentQty;

          if (diff > 0) {
            itemsToSubmit.push({
              productId: reqItem.productId,
              name: reqItem.name,
              quantity: diff,
              notes: reqItem.notes,
              variant: reqItem.variant,
              modifiers: reqItem.modifiers
            });
          } else if (diff < 0) {
            const { productId: pId, variant } = parseKotKey(key);
            cancelledItems.push({
              productId: pId,
              name: reqItem.name || sentNameMap[key] || 'Item Removed',
              quantity: Math.abs(diff),
              notes: getReason(key, pId, variant),
              variant: variant || null
            });
          }
        }

        // Any previously sent items completely absent from the request are cancelled
        Object.entries(sentQtyMap).forEach(([key, rawSentQty]) => {
          const sentQty = Math.max(0, rawSentQty || 0);
          if (sentQty > 0 && !aggregatedReqMap.has(key)) {
            const { productId: pId, variant } = parseKotKey(key);
            cancelledItems.push({
              productId: pId,
              name: sentNameMap[key] || 'Item Removed',
              quantity: sentQty,
              notes: getReason(key, pId, variant),
              variant: variant || null
            });
          }
        });
      } else {
        // First KOT for this order - send everything
        itemsToSubmit = Array.from(aggregatedReqMap.values());
      }

      // If nothing changed, do not create KOT
      if (itemsToSubmit.length === 0 && cancelledItems.length === 0) {
        return { message: 'No new changes to send to kitchen', empty: true };
      }

      // Create KOT records
      let kotRecord = null;
      let createdKotCount = 0;
      if (itemsToSubmit.length > 0) {
        kotRecord = await tx.kOT.create({
          data: {
            kotNo,
            orderId: orderId || null,
            tableId: tableId || null,
            tableName: tableName || null,
            waiterName: waiterName || null,
            orderType: orderType || 'Takeaway',
            status: 'PENDING',
            items: {
              create: itemsToSubmit
            }
          },
          include: {
            items: true
          }
        });
        createdKotCount += 1;
      }

      let cancelKotRecord = null;
      if (cancelledItems.length > 0) {
        const cancelKotNo = `${kotNo}-CAN`;
        cancelKotRecord = await tx.kOT.create({
          data: {
            kotNo: cancelKotNo,
            orderId: orderId || null,
            tableId: tableId || null,
            tableName: tableName || null,
            waiterName: waiterName || null,
            orderType: orderType || 'Takeaway',
            status: 'CANCELLED',
            items: {
              create: cancelledItems.map(item => ({
                ...item,
                status: 'CANCELLED'
              }))
            }
          },
          include: {
            items: true
          }
        });
        createdKotCount += 1;
      }

      // Increment Order.kotCount when linked to an existing order
      if (orderId && createdKotCount > 0) {
        const linkedOrder = await tx.order.findUnique({ where: { id: orderId }, select: { id: true } });
        if (linkedOrder) {
          await tx.order.update({
            where: { id: orderId },
            data: { kotCount: { increment: createdKotCount } }
          });
        }
      }

      return { kot: kotRecord, cancelKot: cancelKotRecord };
    });

    // Trigger Socket events AFTER transaction resolves
    const io = req.app.get('io');
    if (io && !result.empty) {
      if (result.kot) io.emit('NEW_KOT', result.kot);
      if (result.cancelKot) io.emit('CANCELLED_KOT', result.cancelKot);
    }

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update KOT status (Pending -> Preparing -> Ready -> Served)
router.patch('/:id/status', auth(['ADMIN', 'MANAGER', 'CASHIER', 'KITCHEN']), async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!status || !VALID_KOT_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Invalid KOT status. Allowed: ${VALID_KOT_STATUSES.join(', ')}` });
  }

  try {
    const kot = await prisma.$transaction(async (tx) => {
      const updatedKot = await tx.kOT.update({
        where: { id },
        data: { status }
      });

      // Also update non-cancelled KOT Items status (or all if cancelling the KOT)
      await tx.kOTItem.updateMany({
        where: status === 'CANCELLED' ? { kotId: id } : { kotId: id, status: { not: 'CANCELLED' } },
        data: { status }
      });

      return tx.kOT.findUnique({
        where: { id: updatedKot.id },
        include: { items: true }
      });
    });

    // Trigger KDS Socket update after commit
    const io = req.app.get('io');
    if (io) {
      io.emit('KOT_STATUS_UPDATED', kot);
    }

    res.json(kot);
  } catch (error) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ error: 'KOT not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Update single item status in a KOT
router.patch('/:kotId/items/:itemId/status', auth(['ADMIN', 'MANAGER', 'KITCHEN']), async (req, res) => {
  const { kotId, itemId } = req.params;
  const { status } = req.body;

  if (!status || !VALID_KOT_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Invalid KOT item status. Allowed: ${VALID_KOT_STATUSES.join(', ')}` });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const existingItem = await tx.kOTItem.findUnique({
        where: { id: itemId }
      });

      if (!existingItem || existingItem.kotId !== kotId) {
        return { notFound: true };
      }

      const item = await tx.kOTItem.update({
        where: { id: itemId },
        data: { status }
      });

      // Check active (non-CANCELLED) items to compute parent KOT status
      const siblingItems = await tx.kOTItem.findMany({
        where: { kotId }
      });

      const activeStatuses = siblingItems
        .map(i => i.status)
        .filter(s => s !== 'CANCELLED');

      let newKotStatus = 'PENDING';
      if (activeStatuses.length === 0) newKotStatus = 'CANCELLED';
      else if (activeStatuses.every(s => s === 'SERVED')) newKotStatus = 'SERVED';
      else if (activeStatuses.every(s => s === 'READY' || s === 'SERVED')) newKotStatus = 'READY';
      else if (activeStatuses.some(s => s === 'PREPARING' || s === 'READY' || s === 'SERVED')) newKotStatus = 'PREPARING';

      const updatedKot = await tx.kOT.update({
        where: { id: kotId },
        data: { status: newKotStatus },
        include: { items: true }
      });

      return { item, updatedKot };
    });

    if (result.notFound) {
      return res.status(404).json({ error: 'KOT item not found for this KOT' });
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('KOT_STATUS_UPDATED', result.updatedKot);
    }

    res.json(result.item);
  } catch (error) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ error: 'KOT or item not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Reprint KOT
router.post('/:id/reprint', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  const { id } = req.params;
  try {
    const kot = await prisma.kOT.update({
      where: { id },
      data: {
        reprintCount: { increment: 1 }
      },
      include: {
        items: true
      }
    });
    res.json(kot);
  } catch (error) {
    if (error?.code === 'P2025') {
      return res.status(404).json({ error: 'KOT not found' });
    }
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
