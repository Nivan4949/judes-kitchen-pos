const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

// Simple in-memory lock (for production use Redis or DB-based lock)
const locks = new Map();

router.post('/lock/:productId', auth(['ADMIN', 'MANAGER', 'CASHIER']), (req, res) => {
    const { productId } = req.params;
    const { terminalId } = req.body || {};

    const existingLock = locks.get(productId);
    if (existingLock && existingLock.terminalId !== terminalId && Date.now() - existingLock.timestamp < 30000) {
        return res.status(423).json({ message: 'Product is being billed on another terminal' });
    }

    locks.set(productId, { terminalId, timestamp: Date.now() });
    res.json({ status: 'locked' });
});

router.post('/unlock/:productId', auth(['ADMIN', 'MANAGER', 'CASHIER']), (req, res) => {
    const { productId } = req.params;
    const { terminalId } = req.body || {};

    const existingLock = locks.get(productId);
    if (existingLock && existingLock.terminalId === terminalId) {
        locks.delete(productId);
    }
    res.json({ status: 'unlocked' });
});

// --- RAW MATERIALS ENDPOINTS ---

// Get all raw materials
router.get('/raw-materials', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const items = await prisma.$queryRaw`
      SELECT "id", "name", "unit", "stockQuantity", "lowStockThreshold", "createdAt", "updatedAt"
      FROM "RawMaterial"
      WHERE COALESCE("is_active", true) = true
      ORDER BY "name" ASC
    `;
    res.json(items);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create raw material
router.post('/raw-materials', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { name, unit, stockQuantity, lowStockThreshold } = req.body;
  if (!name || !unit) {
    return res.status(400).json({ error: 'Name and unit are required' });
  }

  const trimmedName = name.trim();

  try {
    // Check if raw material already exists (case-insensitive)
    const existing = await prisma.rawMaterial.findFirst({
      where: {
        name: {
          equals: trimmedName,
          mode: 'insensitive'
        }
      }
    });

    const existingStatus = existing
      ? await prisma.$queryRaw`SELECT "is_active" FROM "RawMaterial" WHERE "id" = ${existing.id}`
      : [];

    if (existing && existingStatus[0]?.is_active) {
      return res.json({
        ...existing,
        alreadyExists: true,
        message: `Raw material "${existing.name}" already exists in the catalog.`
      });
    }

    if (existing) {
      await prisma.$executeRaw`
        UPDATE "RawMaterial" SET "is_active" = true WHERE "id" = ${existing.id}
      `;
      const reactivated = await prisma.rawMaterial.update({
        where: { id: existing.id },
        data: {
          unit,
          stockQuantity: parseFloat(stockQuantity) || 0,
          lowStockThreshold: parseFloat(lowStockThreshold) || 0
        }
      });
      return res.json(reactivated);
    }

    const item = await prisma.rawMaterial.create({
      data: {
        name: trimmedName,
        unit,
        stockQuantity: parseFloat(stockQuantity) || 0,
        lowStockThreshold: parseFloat(lowStockThreshold) || 0
      }
    });
    res.json(item);
  } catch (error) {
    if (error.code === 'P2002') {
      const fallback = await prisma.rawMaterial.findFirst({
        where: { name: { equals: trimmedName, mode: 'insensitive' } }
      });
      if (fallback) {
        return res.json({
          ...fallback,
          alreadyExists: true,
          message: `Raw material "${fallback.name}" already exists in the catalog.`
        });
      }
      return res.status(409).json({ error: `A raw material named "${trimmedName}" already exists.` });
    }
    res.status(500).json({ error: error.message });
  }
});

// Update raw material
router.put('/raw-materials/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  const { name, unit, stockQuantity, lowStockThreshold } = req.body;

  try {
    const item = await prisma.rawMaterial.update({
      where: { id },
      data: {
        name,
        unit,
        stockQuantity: stockQuantity !== undefined ? parseFloat(stockQuantity) : undefined,
        lowStockThreshold: lowStockThreshold !== undefined ? parseFloat(lowStockThreshold) : undefined
      }
    });
    res.json(item);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete raw material
router.delete('/raw-materials/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.$transaction(async (tx) => {
      // 1. Remove active recipe matrix entries for this ingredient
      await tx.recipeMatrix.deleteMany({ where: { rawMaterialId: id } });

      // 2. Remove from legacy Product.recipe JSON for all products
      const legacyRecipeLinks = await tx.$queryRaw`
        SELECT "id", "recipe" FROM "Product"
        WHERE "recipe" @> ${JSON.stringify([{ rawMaterialId: id }])}::jsonb
      `;
      for (const prod of legacyRecipeLinks) {
        if (Array.isArray(prod.recipe)) {
          await tx.product.update({
            where: { id: prod.id },
            data: {
              recipe: prod.recipe.filter((item) => item.rawMaterialId !== id)
            }
          });
        }
      }

      // 3. Check if this ingredient has any transaction history (purchases, wastage, production)
      const hasPurchases = await tx.rawMaterialPurchaseItem.findFirst({ where: { rawMaterialId: id }, select: { id: true } });
      const hasWastage = await tx.wastageEntry.findFirst({ where: { rawMaterialId: id }, select: { id: true } });
      const hasProduction = await tx.productionBatchItem.findFirst({ where: { rawMaterialId: id }, select: { id: true } });

      if (!hasPurchases && !hasWastage && !hasProduction) {
        // Completely safe to delete the record
        await tx.rawMaterial.delete({ where: { id } });
      } else {
        // Soft delete / archive to keep historical purchase and wastage ledgers valid
        const archived = await tx.$executeRaw`
          UPDATE "RawMaterial" SET "is_active" = false WHERE "id" = ${id}
        `;
        if (archived === 0) {
          throw Object.assign(new Error('Ingredient not found'), { status: 404 });
        }
      }
    });
    res.json({ message: 'Ingredient removed from the active matrix' });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// --- PURCHASE LOGS (Multi-Product Tax Invoice & Stock Movements) ---

function normalizeUnit(u) {
  if (!u) return 'kg';
  const s = u.toLowerCase().trim();
  if (s === 'gram' || s === 'grams' || s === 'g') return 'g';
  if (s === 'kilogram' || s === 'kilograms' || s === 'kg' || s === 'kgs') return 'kg';
  if (s === 'litre' || s === 'litres' || s === 'liter' || s === 'liters' || s === 'ltr' || s === 'l') return 'ltr';
  if (s === 'millilitre' || s === 'millilitres' || s === 'milliliter' || s === 'ml') return 'ml';
  if (s === 'piece' || s === 'pieces' || s === 'pcs' || s === 'pc') return 'pcs';
  return s;
}

function convertToStandardUnit(quantity, fromUnit, toUnit) {
  const q = parseFloat(quantity);
  if (!Number.isFinite(q)) {
    throw Object.assign(new Error(`Invalid quantity "${quantity}" for unit conversion`), { status: 400 });
  }
  const from = normalizeUnit(fromUnit);
  const to = normalizeUnit(toUnit);
  if (!from || !to || from === to) return q;

  // Weight
  if (from === 'g' && to === 'kg') return q / 1000;
  if (from === 'kg' && to === 'g') return q * 1000;

  // Volume
  if (from === 'ml' && to === 'ltr') return q / 1000;
  if (from === 'ltr' && to === 'ml') return q * 1000;

  throw Object.assign(
    new Error(`Incompatible unit conversion from "${fromUnit}" (${from}) to "${toUnit}" (${to})`),
    { status: 400 }
  );
}

// Get purchase history with search, supplier, status, and date filters
router.get('/purchases', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { search, supplier, startDate, endDate, status } = req.query;
    const where = {};
    const andConditions = [];

    if (search) {
      andConditions.push({
        OR: [
          { invoiceNo: { contains: search, mode: 'insensitive' } },
          { supplierName: { contains: search, mode: 'insensitive' } },
          { supplierGstin: { contains: search, mode: 'insensitive' } },
          { items: { some: { rawMaterialName: { contains: search, mode: 'insensitive' } } } }
        ]
      });
    }

    if (supplier) {
      andConditions.push({
        OR: [
          { supplierId: supplier },
          { supplierName: { contains: supplier, mode: 'insensitive' } }
        ]
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (startDate || endDate) {
      where.date = {};
      if (startDate) {
        where.date.gte = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        where.date.lte = end;
      }
    }

    const purchases = await prisma.rawMaterialPurchase.findMany({
      where,
      include: {
        items: {
          include: {
            rawMaterial: {
              select: { id: true, name: true, unit: true, stockQuantity: true }
            }
          }
        },
        supplier: true,
        stockMovements: {
          orderBy: { createdAt: 'asc' }
        }
      },
      orderBy: {
        date: 'desc'
      }
    });
    res.json(purchases);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate next reference invoice number
router.get('/purchases/next-invoice', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const [result] = await prisma.$queryRaw`
      SELECT COALESCE(
        MAX(NULLIF(SUBSTRING("invoiceNo" FROM '^PUR-([0-9]+)$'), '')::INTEGER),
        1000
      ) + 1 AS "nextNumber"
      FROM "RawMaterialPurchase"
    `;
    res.json({ invoiceNo: `PUR-${Number(result.nextNumber)}` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get single purchase details
router.get('/purchases/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const purchase = await prisma.rawMaterialPurchase.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            rawMaterial: {
              select: { id: true, name: true, unit: true, stockQuantity: true }
            }
          }
        },
        supplier: true,
        stockMovements: {
          orderBy: { createdAt: 'asc' }
        }
      }
    });

    if (!purchase) {
      return res.status(404).json({ error: 'Purchase record not found' });
    }

    res.json(purchase);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Log multi-product raw material purchase (increments stock with unit conversions & stock movements)
router.post('/purchases', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const {
    invoiceNo,
    supplierId,
    supplierName,
    supplierGstin,
    date,
    subtotal,
    taxTotal,
    cgst,
    sgst,
    igst,
    discount,
    totalAmount,
    paymentMode,
    paymentStatus,
    attachmentUrl,
    attachmentName,
    attachmentType,
    notes,
    items
  } = req.body || {};

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one purchase product is required' });
  }

  // Validate item entries
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const qty = parseFloat(item?.quantity);
    const price = parseFloat(item?.price);
    if (!item?.rawMaterialId && !item?.rawMaterialName?.trim()) {
      return res.status(400).json({ error: `Product at row #${i + 1} requires an ingredient name` });
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: `Valid positive quantity required for product #${i + 1}` });
    }
    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: `Valid rate per unit required for product #${i + 1}` });
    }
  }

  const purchaseDate = date ? new Date(date) : new Date();
  if (isNaN(purchaseDate.getTime())) {
    return res.status(400).json({ error: 'Invalid purchase date' });
  }

  const parseOptionalNum = (val) => (val !== undefined && val !== null && val !== '' ? parseFloat(val) : null);

  try {
    const requestedInvoiceNo = (invoiceNo || '').trim();

    // Determine supplier linkage
    let resolvedSupplierId = supplierId || null;
    let resolvedSupplierName = (supplierName || '').trim();
    let resolvedSupplierGst = (supplierGstin || '').trim();

    if (resolvedSupplierId) {
      const s = await prisma.supplier.findUnique({ where: { id: resolvedSupplierId } });
      if (!s) {
        return res.status(400).json({ error: `Supplier "${resolvedSupplierId}" not found` });
      }
      resolvedSupplierName = s.name;
      if (!resolvedSupplierGst && s.gstNo) resolvedSupplierGst = s.gstNo;
    } else if (resolvedSupplierName) {
      const existingSupplier = await prisma.supplier.findFirst({
        where: { name: { equals: resolvedSupplierName, mode: 'insensitive' } }
      });
      if (existingSupplier) {
        resolvedSupplierId = existingSupplier.id;
        if (!resolvedSupplierGst && existingSupplier.gstNo) resolvedSupplierGst = existingSupplier.gstNo;
      }
    }

    let result = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await prisma.$transaction(async (tx) => {
          // 0. Resolve / generate invoice number inside transaction
          let finalInvoiceNo = requestedInvoiceNo;
          let invoiceExists = false;
          if (finalInvoiceNo) {
            const existing = await tx.rawMaterialPurchase.findUnique({
              where: { invoiceNo: finalInvoiceNo },
              select: { id: true }
            });
            invoiceExists = !!existing;
          }

          if (!finalInvoiceNo || (invoiceExists && /^PUR-\d+$/i.test(finalInvoiceNo))) {
            const [nextRow] = await tx.$queryRaw`
              SELECT COALESCE(
                MAX(NULLIF(SUBSTRING("invoiceNo" FROM '^PUR-([0-9]+)$'), '')::INTEGER),
                1000
              ) + 1 AS "nextNumber"
              FROM "RawMaterialPurchase"
            `;
            finalInvoiceNo = `PUR-${Number(nextRow.nextNumber)}`;
          } else if (invoiceExists) {
            throw Object.assign(
              new Error(`Invoice number "${finalInvoiceNo}" is already in use. Please enter a different invoice number.`),
              { status: 409 }
            );
          }

          // 1. Process items and resolve ingredients with running stock map for duplicate rawMaterialIds
          const processedItems = [];
          const stockUpdates = [];
          const runningStockMap = new Map();

          for (const item of items) {
            let rawMaterial = null;

            if (item.rawMaterialId) {
              rawMaterial = await tx.rawMaterial.findUnique({
                where: { id: item.rawMaterialId }
              });
            }

            if (!rawMaterial && item.rawMaterialName?.trim()) {
              rawMaterial = await tx.rawMaterial.findFirst({
                where: { name: { equals: item.rawMaterialName.trim(), mode: 'insensitive' } }
              });
            }

            // Create new ingredient if not found
            if (!rawMaterial && item.rawMaterialName?.trim()) {
              const standardUnit = normalizeUnit(item.unit || 'kg');
              rawMaterial = await tx.rawMaterial.create({
                data: {
                  name: item.rawMaterialName.trim(),
                  unit: standardUnit,
                  stockQuantity: 0,
                  lowStockThreshold: 0
                }
              });
            }

            if (!rawMaterial) {
              throw Object.assign(
                new Error(`Unable to resolve ingredient "${item.rawMaterialName || item.rawMaterialId}"`),
                { status: 400 }
              );
            }

            const purchaseUnit = normalizeUnit(item.unit || rawMaterial.unit);
            const standardUnit = normalizeUnit(rawMaterial.unit);
            const qty = parseFloat(item.quantity);
            const price = parseFloat(item.price);
            const standardQty = convertToStandardUnit(qty, purchaseUnit, standardUnit);

            const parsedItemSubtotal = parseOptionalNum(item.subtotal);
            const parsedItemTaxPercent = parseOptionalNum(item.taxPercent);
            const parsedItemTaxAmount = parseOptionalNum(item.taxAmount);
            const parsedItemTotal = parseOptionalNum(item.total);

            const itemSubtotal = Number.isFinite(parsedItemSubtotal) ? parsedItemSubtotal : (qty * price);
            const itemTaxPercent = Number.isFinite(parsedItemTaxPercent) ? parsedItemTaxPercent : 0;
            const itemTaxAmount = Number.isFinite(parsedItemTaxAmount) ? parsedItemTaxAmount : (itemSubtotal * itemTaxPercent / 100);
            const itemTotal = Number.isFinite(parsedItemTotal) ? parsedItemTotal : (itemSubtotal + itemTaxAmount);

            const prevStock = runningStockMap.has(rawMaterial.id)
              ? runningStockMap.get(rawMaterial.id)
              : rawMaterial.stockQuantity;
            const nextStock = prevStock + standardQty;
            runningStockMap.set(rawMaterial.id, nextStock);

            processedItems.push({
              rawMaterialId: rawMaterial.id,
              rawMaterialName: rawMaterial.name,
              quantity: qty,
              unit: purchaseUnit,
              price: price,
              subtotal: itemSubtotal,
              taxPercent: itemTaxPercent,
              taxAmount: itemTaxAmount,
              total: itemTotal,
              standardQuantity: standardQty
            });

            stockUpdates.push({
              rawMaterialId: rawMaterial.id,
              standardQty,
              unit: standardUnit,
              previousStock: prevStock,
              newStock: nextStock,
              notes: `Procured ${qty} ${purchaseUnit} @ ₹${price}/${purchaseUnit} (${standardQty} ${standardUnit})`
            });
          }

          // Calculate totals preserving explicit 0 values via nullish checks
          const calcSubtotal = processedItems.reduce((acc, it) => acc + it.subtotal, 0);
          const calcTaxTotal = processedItems.reduce((acc, it) => acc + it.taxAmount, 0);
          const parsedDiscount = parseOptionalNum(discount);
          const finalDiscount = Number.isFinite(parsedDiscount) ? parsedDiscount : 0;
          const parsedSubtotal = parseOptionalNum(subtotal);
          const finalSubtotal = Number.isFinite(parsedSubtotal) ? parsedSubtotal : calcSubtotal;
          const parsedTaxTotal = parseOptionalNum(taxTotal);
          const finalTaxTotal = Number.isFinite(parsedTaxTotal) ? parsedTaxTotal : calcTaxTotal;
          const parsedIgst = parseOptionalNum(igst);
          const finalIgst = Number.isFinite(parsedIgst) ? parsedIgst : 0;
          const parsedCgst = parseOptionalNum(cgst);
          const parsedSgst = parseOptionalNum(sgst);
          const finalCgst = Number.isFinite(parsedCgst) ? parsedCgst : (finalIgst > 0 ? 0 : finalTaxTotal / 2);
          const finalSgst = Number.isFinite(parsedSgst) ? parsedSgst : (finalIgst > 0 ? 0 : finalTaxTotal / 2);
          const parsedTotalAmount = parseOptionalNum(totalAmount);
          const finalTotalAmount = Number.isFinite(parsedTotalAmount)
            ? parsedTotalAmount
            : (finalSubtotal + finalTaxTotal - finalDiscount);

          // 2. Create Purchase Record
          const purchase = await tx.rawMaterialPurchase.create({
            data: {
              invoiceNo: finalInvoiceNo,
              supplierId: resolvedSupplierId,
              supplierName: resolvedSupplierName || 'General',
              supplierGstin: resolvedSupplierGst || null,
              date: purchaseDate,
              subtotal: finalSubtotal,
              taxTotal: finalTaxTotal,
              cgst: finalCgst,
              sgst: finalSgst,
              igst: finalIgst,
              discount: finalDiscount,
              totalAmount: finalTotalAmount,
              paymentMode: paymentMode || 'CASH',
              paymentStatus: paymentStatus || 'PAID',
              status: 'COMPLETED',
              attachmentUrl: attachmentUrl || null,
              attachmentName: attachmentName || null,
              attachmentType: attachmentType || null,
              notes: notes || null,
              items: {
                create: processedItems
              }
            },
            include: {
              items: true
            }
          });

          // 3. Atomically update stock (aggregated per rawMaterialId) & log stock movements
          const totalDeltaByMaterial = new Map();
          for (const update of stockUpdates) {
            totalDeltaByMaterial.set(
              update.rawMaterialId,
              (totalDeltaByMaterial.get(update.rawMaterialId) || 0) + update.standardQty
            );
          }

          const stockMovementRows = stockUpdates.map((update) => ({
            rawMaterialId: update.rawMaterialId,
            purchaseId: purchase.id,
            type: 'PURCHASE',
            quantity: update.standardQty,
            unit: update.unit,
            previousStock: update.previousStock,
            newStock: update.newStock,
            reference: finalInvoiceNo,
            notes: update.notes,
            date: purchaseDate
          }));

          await Promise.all([
            ...Array.from(totalDeltaByMaterial.entries()).map(([rawMaterialId, delta]) =>
              tx.$executeRaw`
                UPDATE "RawMaterial"
                SET "stockQuantity" = "stockQuantity" + ${delta}, "is_active" = true
                WHERE id = ${rawMaterialId}
              `
            ),
            stockMovementRows.length > 0
              ? tx.stockMovement.createMany({ data: stockMovementRows })
              : Promise.resolve()
          ]);

          return purchase;
        }, { timeout: 20000 });
        break;
      } catch (err) {
        const shouldRetry = err.code === 'P2002' && (!requestedInvoiceNo || /^PUR-\d+$/i.test(requestedInvoiceNo)) && attempt < 2;
        if (shouldRetry) {
          continue;
        }
        throw err;
      }
    }

    res.json(result);
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error.code === 'P2002') {
      return res.status(409).json({ error: `Invoice number is already in use. Please refresh and try again.` });
    }
    console.error('Error recording purchase:', error);
    res.status(500).json({ error: error.message });
  }
});

// Safe cancellation / reversal of purchase
router.post('/purchases/:id/cancel', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body || {};

  try {
    const cancelledPurchase = await prisma.$transaction(async (tx) => {
      const purchase = await tx.rawMaterialPurchase.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!purchase) {
        throw Object.assign(new Error('Purchase record not found'), { status: 404 });
      }

      if (purchase.status === 'CANCELLED') {
        throw Object.assign(new Error('Purchase is already cancelled'), { status: 400 });
      }

      // 1. Mark status cancelled atomically
      const updated = await tx.rawMaterialPurchase.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          notes: (purchase.notes ? purchase.notes + ' | ' : '') + `Cancelled: ${reason || 'User cancelled'}`
        }
      });

      // 2. Safely decrement stock and record reversal movements
      for (const item of purchase.items) {
        const qtyToRevert = item.standardQuantity ?? item.quantity;
        const raw = await tx.rawMaterial.findUnique({ where: { id: item.rawMaterialId } });
        if (raw) {
          const prev = raw.stockQuantity;
          const next = prev - qtyToRevert;
          await tx.rawMaterial.update({
            where: { id: item.rawMaterialId },
            data: { stockQuantity: { decrement: qtyToRevert } }
          });

          await tx.stockMovement.create({
            data: {
              rawMaterialId: item.rawMaterialId,
              purchaseId: purchase.id,
              type: 'REVERSAL',
              quantity: -qtyToRevert,
              unit: raw.unit,
              previousStock: prev,
              newStock: next,
              reference: purchase.invoiceNo,
              notes: `Purchase cancellation reversal: ${reason || 'Manual reversal'}`,
              date: new Date()
            }
          });
        }
      }

      return updated;
    }, { timeout: 20000 });

    res.json(cancelledPurchase);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Delete a procurement purchase record (reverts stock if not already cancelled)
router.delete('/purchases/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { id } = req.params;
  try {
    const deletedInvoiceNo = await prisma.$transaction(async (tx) => {
      const purchase = await tx.rawMaterialPurchase.findUnique({
        where: { id },
        include: { items: true }
      });

      if (!purchase) {
        throw Object.assign(new Error('Purchase record not found'), { status: 404 });
      }

      if (purchase.status !== 'CANCELLED') {
        for (const item of purchase.items) {
          const qtyToRevert = item.standardQuantity ?? item.quantity ?? 0;
          if (qtyToRevert > 0) {
            await tx.$executeRaw`
              UPDATE "RawMaterial"
              SET "stockQuantity" = GREATEST(0, "stockQuantity" - ${qtyToRevert})
              WHERE id = ${item.rawMaterialId}
            `;
          }
        }
      }

      await tx.stockMovement.deleteMany({ where: { purchaseId: id } });
      await tx.rawMaterialPurchase.delete({ where: { id } });
      return purchase.invoiceNo;
    }, { timeout: 20000 });

    res.json({ message: `Purchase ${deletedInvoiceNo} deleted successfully.` });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// --- WASTAGE LOGS ---

// Get wastage history
router.get('/wastage', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const logs = await prisma.wastageEntry.findMany({
      orderBy: {
        date: 'desc'
      }
    });
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Log wastage (decrements stock)
router.post('/wastage', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { rawMaterialId, rawMaterialName, quantity, reason } = req.body || {};
  const qty = Number(quantity);

  if (!rawMaterialId || !Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: 'Raw material and valid positive quantity are required' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const raw = await tx.rawMaterial.findUnique({ where: { id: rawMaterialId } });
      if (!raw) {
        throw Object.assign(new Error('Raw material not found'), { status: 404 });
      }
      if (raw.stockQuantity < qty) {
        throw Object.assign(
          new Error(`Insufficient stock for "${raw.name}": available ${raw.stockQuantity} ${raw.unit}, wastage ${qty} ${raw.unit}`),
          { status: 400 }
        );
      }

      const resolvedName = (rawMaterialName && String(rawMaterialName).trim()) || raw.name;
      const prevStock = raw.stockQuantity;
      const nextStock = prevStock - qty;

      const log = await tx.wastageEntry.create({
        data: {
          rawMaterialId,
          rawMaterialName: resolvedName,
          quantity: qty,
          reason: reason || null
        }
      });

      await tx.rawMaterial.update({
        where: { id: rawMaterialId },
        data: {
          stockQuantity: { decrement: qty }
        }
      });

      await tx.stockMovement.create({
        data: {
          rawMaterialId,
          type: 'WASTAGE',
          quantity: -qty,
          unit: raw.unit,
          previousStock: prevStock,
          newStock: nextStock,
          reference: log.id,
          notes: reason || 'Raw material wastage',
          date: log.date
        }
      });

      return log;
    });

    res.json(result);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// --- RECIPE MATRIX ENDPOINTS ---

// Get all recipe matrix items
router.get('/recipe-matrix', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const recipes = await prisma.recipeMatrix.findMany({
      include: {
        finishedProduct: true,
        rawMaterial: true
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(recipes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get products eligible for production (products that have a recipe mapped)
router.get('/recipe-matrix/eligible-products', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      where: {
        is_active: true,
        recipeMatrix: { some: {} }
      },
      include: {
        recipeMatrix: {
          include: { rawMaterial: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    res.json(products);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Save / Update recipe matrix for a finished product
router.post('/recipe-matrix', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { finishedProductId, items } = req.body || {};
  // items: Array of { rawMaterialId, quantityRequired, unit }

  if (!finishedProductId) {
    return res.status(400).json({ error: 'Finished product ID is required' });
  }

  const validItems = (Array.isArray(items) ? items : []).filter(i => i?.rawMaterialId && parseFloat(i.quantityRequired) > 0);
  const seenIds = new Set();
  for (const i of validItems) {
    if (seenIds.has(i.rawMaterialId)) {
      return res.status(409).json({ error: 'Duplicate raw material entry in recipe matrix for this product' });
    }
    seenIds.add(i.rawMaterialId);
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Delete existing recipe matrix entries for this product
      await tx.recipeMatrix.deleteMany({
        where: { finishedProductId }
      });

      // 2. Create new recipe matrix entries if valid items provided
      if (validItems.length > 0) {
        await tx.recipeMatrix.createMany({
          data: validItems.map(i => ({
            finishedProductId,
            rawMaterialId: i.rawMaterialId,
            quantityRequired: parseFloat(i.quantityRequired),
            unit: i.unit || 'kg'
          }))
        });
      }

      // 3. Keep Product.recipe JSON field synchronized for backward compatibility
      const jsonRecipe = validItems.map(i => ({
        rawMaterialId: i.rawMaterialId,
        quantity: parseFloat(i.quantityRequired),
        unit: i.unit || 'kg'
      }));
      await tx.product.update({
        where: { id: finishedProductId },
        data: { recipe: jsonRecipe }
      });

      return tx.recipeMatrix.findMany({
        where: { finishedProductId },
        include: { rawMaterial: true, finishedProduct: true }
      });
    });

    res.json(result);
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'Duplicate raw material entry in recipe matrix for this product' });
    }
    res.status(500).json({ error: error.message });
  }
});

// Remove single ingredient from a product recipe
router.delete('/recipe-matrix/:productId/:rawMaterialId', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { productId, rawMaterialId } = req.params;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.recipeMatrix.deleteMany({
        where: { finishedProductId: productId, rawMaterialId }
      });
      const prod = await tx.product.findUnique({
        where: { id: productId },
        select: { recipe: true }
      });
      if (Array.isArray(prod?.recipe)) {
        await tx.product.update({
          where: { id: productId },
          data: {
            recipe: prod.recipe.filter(r => r.rawMaterialId !== rawMaterialId)
          }
        });
      }
    });
    res.json({ message: 'Ingredient removed from recipe successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Clear all ingredients from a product recipe
router.delete('/recipe-matrix/:productId', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const { productId } = req.params;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.recipeMatrix.deleteMany({
        where: { finishedProductId: productId }
      });
      await tx.product.update({
        where: { id: productId },
        data: { recipe: [] }
      });
    });
    res.json({ message: 'Recipe cleared successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- FINISHED PRODUCTS PRODUCTION ENDPOINTS ---

// Get production batch history
router.get('/production-history', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const history = await prisma.productionBatch.findMany({
      include: {
        finishedProduct: true,
        items: {
          include: { rawMaterial: true }
        }
      },
      orderBy: { producedAt: 'desc' }
    });
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Produce Finished Product (Consumes raw materials, increases product stock)
router.post('/produce', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const { finishedProductId, quantity, customItems } = req.body || {};
  const qtyToProduce = Number(quantity);

  if (!finishedProductId || !Number.isFinite(qtyToProduce) || qtyToProduce <= 0) {
    return res.status(400).json({ error: 'Valid finished product and production quantity (>0) are required' });
  }

  try {
    // Execute Production Transaction (recipe lookup, unit conversion, aggregation, stock check, deduction all inside tx)
    const result = await prisma.$transaction(async (tx) => {
      const finishedProduct = await tx.product.findUnique({ where: { id: finishedProductId } });
      if (!finishedProduct) {
        throw Object.assign(new Error('Finished product not found'), { status: 404 });
      }

      let recipeEntries = [];

      // 1. If customItems provided (Custom / On-the-fly Production), use custom ingredient entries
      if (Array.isArray(customItems) && customItems.length > 0) {
        const customRawIds = [...new Set(customItems.map(c => c.rawMaterialId).filter(Boolean))];
        const customRaws = await tx.rawMaterial.findMany({ where: { id: { in: customRawIds } } });
        const customRawsMap = new Map(customRaws.map(rm => [rm.id, rm]));

        recipeEntries = customItems.map(c => {
          const rm = customRawsMap.get(c.rawMaterialId);
          const totalConsumed = c.quantityConsumed !== undefined
            ? Number(c.quantityConsumed)
            : (Number(c.quantityRequired || 0) * qtyToProduce);
          const reqPerUnit = qtyToProduce > 0 ? (totalConsumed / qtyToProduce) : 0;
          return {
            rawMaterialId: c.rawMaterialId,
            rawMaterial: rm,
            quantityRequired: reqPerUnit,
            unit: c.unit || rm?.unit || 'kg'
          };
        }).filter(r => r.rawMaterial && Number.isFinite(r.quantityRequired) && r.quantityRequired > 0);
      } else {
        // Fallback 1a: Fetch recipe from RecipeMatrix
        recipeEntries = await tx.recipeMatrix.findMany({
          where: { finishedProductId },
          include: { rawMaterial: true }
        });

        // Fallback 1b: Check Product.recipe JSON if RecipeMatrix has no entries yet
        if (recipeEntries.length === 0 && Array.isArray(finishedProduct.recipe) && finishedProduct.recipe.length > 0) {
          const rawIds = [...new Set(finishedProduct.recipe.map(r => r.rawMaterialId).filter(Boolean))];
          const raws = await tx.rawMaterial.findMany({ where: { id: { in: rawIds } } });
          const rawMaterialsMap = new Map(raws.map(rm => [rm.id, rm]));

          recipeEntries = finishedProduct.recipe.map(r => ({
            rawMaterialId: r.rawMaterialId,
            rawMaterial: rawMaterialsMap.get(r.rawMaterialId),
            quantityRequired: Number(r.quantity),
            unit: r.unit || rawMaterialsMap.get(r.rawMaterialId)?.unit || 'kg'
          })).filter(r => r.rawMaterial && Number.isFinite(r.quantityRequired) && r.quantityRequired > 0);
        }
      }

      if (recipeEntries.length === 0) {
        throw Object.assign(
          new Error('Finished products cannot be produced without valid ingredients/recipes'),
          { status: 400 }
        );
      }

      // 2. Convert recipe units to each RawMaterial's standard unit & aggregate duplicates
      const aggregatedPlan = new Map();
      for (const entry of recipeEntries) {
        const rm = entry.rawMaterial;
        const entryUnit = entry.unit || rm.unit;
        const standardUnit = normalizeUnit(rm.unit);
        const rawRequiredInEntryUnit = entry.quantityRequired * qtyToProduce;
        const convertedRequired = convertToStandardUnit(rawRequiredInEntryUnit, entryUnit, standardUnit);

        if (aggregatedPlan.has(rm.id)) {
          aggregatedPlan.get(rm.id).quantityConsumed += convertedRequired;
        } else {
          aggregatedPlan.set(rm.id, {
            rawMaterialId: rm.id,
            rawMaterialName: rm.name,
            unit: rm.unit,
            available: rm.stockQuantity,
            quantityConsumed: convertedRequired
          });
        }
      }

      // 3. Validate stock availability INSIDE transaction
      const insufficient = [];
      for (const plan of aggregatedPlan.values()) {
        if (plan.available < plan.quantityConsumed) {
          insufficient.push({
            ingredient: plan.rawMaterialName,
            available: plan.available,
            required: plan.quantityConsumed,
            unit: plan.unit
          });
        }
      }

      if (insufficient.length > 0) {
        throw Object.assign(new Error('Insufficient stock for production'), { status: 400, insufficient });
      }

      const consumptionPlan = Array.from(aggregatedPlan.values());
      const batchNo = `BATCH-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      // 4. Deduct raw materials stock and log in StockMovement
      for (const item of consumptionPlan) {
        const prevStock = item.available;
        const nextStock = prevStock - item.quantityConsumed;

        await tx.rawMaterial.update({
          where: { id: item.rawMaterialId },
          data: { stockQuantity: { decrement: item.quantityConsumed } }
        });

        await tx.stockMovement.create({
          data: {
            rawMaterialId: item.rawMaterialId,
            type: 'PRODUCTION',
            quantity: -item.quantityConsumed,
            unit: item.unit,
            previousStock: prevStock,
            newStock: nextStock,
            reference: batchNo,
            notes: `Consumed in production batch ${batchNo} for ${finishedProduct.name}`,
            date: new Date()
          }
        });
      }

      // 5. Increase finished product stock and log in InventoryLog
      const updatedProduct = await tx.product.update({
        where: { id: finishedProductId },
        data: { stockQuantity: { increment: qtyToProduce } }
      });

      await tx.inventoryLog.create({
        data: {
          productId: finishedProductId,
          type: 'PRODUCTION_OUTPUT',
          quantity: qtyToProduce,
          reason: `Produced ${qtyToProduce} ${finishedProduct.unit || 'pcs'} in batch ${batchNo}`
        }
      });

      // 6. Create Production Batch record
      const batch = await tx.productionBatch.create({
        data: {
          batchNo,
          finishedProductId,
          quantityProduced: qtyToProduce,
          createdBy: req.user?.name || 'Staff',
          items: {
            create: consumptionPlan.map(cp => ({
              rawMaterialId: cp.rawMaterialId,
              quantityConsumed: cp.quantityConsumed
            }))
          }
        },
        include: {
          finishedProduct: true,
          items: { include: { rawMaterial: true } }
        }
      });

      return { batch, updatedProduct };
    }, { timeout: 20000 });

    res.json({
      message: 'Production completed successfully',
      batch: result.batch,
      updatedProduct: result.updatedProduct
    });
  } catch (error) {
    if (error.insufficient) {
      return res.status(error.status || 400).json({
        error: error.message,
        insufficient: error.insufficient
      });
    }
    res.status(error.status || 500).json({ error: error.message });
  }
});

// --- SHOP CLOSE & WASTED STOCK EXPENSE ENDPOINTS ---

// Preview Shop Close clearance (Finished products to clear & expected wasted expense)
router.get('/shop-close/preview', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const productsToClear = await prisma.product.findMany({
      where: { stockQuantity: { gt: 0 } },
      select: {
        id: true,
        name: true,
        stockQuantity: true,
        purchasePrice: true,
        sellingPrice: true,
        unit: true
      }
    });

    let totalStockValue = 0;
    const items = productsToClear.map(p => {
      const cost = p.purchasePrice || p.sellingPrice || 0;
      const itemValue = p.stockQuantity * cost;
      totalStockValue += itemValue;
      return {
        ...p,
        cost,
        itemValue
      };
    });

    res.json({
      productsToClear: items,
      totalCount: items.length,
      totalStockValue
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Execute Shop Close clearance
router.post('/shop-close', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Fetch all finished products with positive stock (only needed fields)
      const productsToClear = await tx.product.findMany({
        where: { stockQuantity: { gt: 0 } },
        select: {
          id: true,
          name: true,
          stockQuantity: true,
          unit: true,
          purchasePrice: true,
          sellingPrice: true
        }
      });

      if (productsToClear.length === 0) {
        return {
          clearedCount: 0,
          totalWastedStockExpense: 0,
          expense: null,
          message: 'No finished product stock available to clear.'
        };
      }

      // 2. Calculate wasted stock expense details & prepare bulk inventory logs
      let totalWastedStockExpense = 0;
      const descriptionLines = [];
      const inventoryLogs = [];

      for (const prod of productsToClear) {
        const cost = prod.purchasePrice || prod.sellingPrice || 0;
        const lineTotal = prod.stockQuantity * cost;
        totalWastedStockExpense += lineTotal;
        descriptionLines.push(`${prod.name} (${prod.stockQuantity} ${prod.unit || 'pcs'} @ ₹${cost.toFixed(2)}) = ₹${lineTotal.toFixed(2)}`);

        inventoryLogs.push({
          productId: prod.id,
          type: 'SHOP_CLOSE_CLEARANCE',
          quantity: -prod.stockQuantity,
          reason: `Shop Close stock clearance: ${prod.stockQuantity} ${prod.unit || 'pcs'} wasted`
        });
      }

      // 3. Execute bulk inventory logs, product stock reset, and wasted stock expense in parallel
      const tasks = [
        tx.inventoryLog.createMany({ data: inventoryLogs }),
        tx.product.updateMany({
          where: { stockQuantity: { gt: 0 } },
          data: { stockQuantity: 0 }
        })
      ];

      if (totalWastedStockExpense > 0) {
        const fullDesc = `Shop Close Stock Clearance:\n` + descriptionLines.join('\n');
        tasks.push(
          tx.expense.create({
            data: {
              type: 'Wasted Stock',
              amount: totalWastedStockExpense,
              description: fullDesc,
              date: new Date()
            }
          })
        );
      }

      const results = await Promise.all(tasks);
      const expenseRecord = totalWastedStockExpense > 0 ? results[2] : null;

      return {
        clearedCount: productsToClear.length,
        totalWastedStockExpense,
        expense: expenseRecord,
        clearedProducts: productsToClear.map(p => ({ id: p.id, name: p.name, clearedQty: p.stockQuantity }))
      };
    }, { timeout: 20000 });

    res.json({
      message: 'Shop Close completed successfully. Unsold finished products cleared to Wasted Stock.',
      ...result
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
