const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');

function getOptionalUser(req) {
  if (typeof auth.getOptionalUser === 'function') {
    return auth.getOptionalUser(req);
  }
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.split(' ')[1];
  if (!token) return null;
  try {
    return jwt.verify(token, process.env.JWT_SECRET || 'freshnaad_pos_enterprise_secret_2026');
  } catch {
    return null;
  }
}

function stripSensitiveProductFields(product) {
  if (!product || typeof product !== 'object') return product;
  const { purchasePrice, supplier, supplierId, recipe, recipeMatrix, ...safeProduct } = product;
  return safeProduct;
}

function parseFiniteFloat(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFiniteInt(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function handlePrismaError(res, error) {
  if (error?.code === 'P2002') {
    return res.status(409).json({ error: 'A product with that barcode already exists.' });
  }
  if (error?.code === 'P2025') {
    return res.status(404).json({ error: 'Product not found' });
  }
  return res.status(500).json({ error: error.message });
}

// Get all products with search and category filter (public for QR Menu; sensitive fields stripped when unauthenticated)
router.get('/', async (req, res) => {
  try {
    const user = getOptionalUser(req);
    const isAuthenticated = Boolean(user);
    const { search, categoryId, activeOnly, lightweight } = req.query;
    const where = {
      AND: [
        search ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { barcode: { contains: search, mode: 'insensitive' } }
          ]
        } : {},
        categoryId ? { categoryId } : {},
        (!isAuthenticated || activeOnly === 'true') ? { is_active: true } : {}
      ]
    };

    // Stock procurement only needs these fields; omitting base64 images keeps
    // its production catalog response small and quick to load.
    if (lightweight === 'true') {
      const products = await prisma.product.findMany({
        where,
        select: {
          id: true,
          name: true,
          unit: true,
          stockQuantity: true,
          sellingPrice: true,
          recipe: isAuthenticated,
          is_active: true,
          availability: true,
          categoryId: true,
          recipeMatrix: isAuthenticated ? {
            select: {
              id: true,
              rawMaterialId: true,
              quantityRequired: true,
              unit: true
            }
          } : false
        },
        orderBy: { updatedAt: 'desc' }
      });
      return res.json(isAuthenticated ? products : products.map(stripSensitiveProductFields));
    }

    const products = await prisma.product.findMany({
      where,
      include: {
        category: true,
        ...(isAuthenticated ? {
          recipeMatrix: {
            include: {
              rawMaterial: true
            }
          }
        } : {})
      },
      orderBy: { updatedAt: 'desc' }
    });
    res.json(isAuthenticated ? products : products.map(stripSensitiveProductFields));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create product
router.post('/', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const {
      name, barcode, categoryId, brand, purchasePrice, 
      sellingPrice, mrp, gstRate, stockQuantity, unit, supplier, 
      image, is_active,
      foodType, availability, variants, addons, preparationTime, kitchenDept, recipe
    } = req.body;

    if (!name || typeof name !== 'string' || name.trim() === '') {
      return res.status(400).json({ error: 'Product name is required' });
    }

    let finalBarcode = barcode && String(barcode).trim() !== '' ? String(barcode).trim() : null;
    if (!finalBarcode) {
      finalBarcode = 'PRD-' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    }

    const normalizedCategoryId = categoryId && String(categoryId).trim() !== '' ? String(categoryId).trim() : null;

    const product = await prisma.product.create({
      data: {
        name: name.trim(),
        barcode: finalBarcode,
        brand: brand && String(brand).trim() !== '' ? String(brand).trim() : null,
        purchasePrice: parseFiniteFloat(purchasePrice, 0),
        sellingPrice: parseFiniteFloat(sellingPrice, 0),
        mrp: parseFiniteFloat(mrp, 0),
        gstRate: parseFiniteFloat(gstRate, 0),
        stockQuantity: parseFiniteFloat(stockQuantity, 0),
        unit: unit || 'pcs',
        supplier: supplier && String(supplier).trim() !== '' ? String(supplier).trim() : null,
        image: image || null,
        is_active: is_active !== undefined ? Boolean(is_active) : true,
        categoryId: normalizedCategoryId,
        foodType: foodType || 'VEG',
        availability: availability !== undefined ? Boolean(availability) : true,
        variants: variants || null,
        addons: addons || null,
        preparationTime: preparationTime !== undefined && preparationTime !== '' ? parseFiniteInt(preparationTime, 15) : 15,
        kitchenDept: kitchenDept || 'MAIN_KITCHEN',
        recipe: recipe || null
      }
    });
    res.json(product);
  } catch (error) {
    console.error('Prisma Error:', error);
    handlePrismaError(res, error);
  }
});

// Update product (only updates provided fields to avoid wiping omitted fields)
router.put('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name, barcode, categoryId, brand, purchasePrice, 
      sellingPrice, mrp, gstRate, stockQuantity, unit, supplier, 
      image, is_active,
      foodType, availability, variants, addons, preparationTime, kitchenDept, recipe
    } = req.body;

    const updateData = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim() === '') {
        return res.status(400).json({ error: 'Product name cannot be empty' });
      }
      updateData.name = name.trim();
    }
    if (barcode !== undefined) {
      updateData.barcode = (barcode === '' || barcode === null) ? null : String(barcode).trim();
    }
    if (categoryId !== undefined) {
      updateData.categoryId = (categoryId === '' || categoryId === null) ? null : String(categoryId).trim();
    }
    if (brand !== undefined) updateData.brand = brand === '' ? null : brand;
    if (purchasePrice !== undefined && purchasePrice !== '') {
      const val = Number(purchasePrice);
      if (!Number.isFinite(val)) return res.status(400).json({ error: 'purchasePrice must be a valid number' });
      updateData.purchasePrice = val;
    }
    if (sellingPrice !== undefined && sellingPrice !== '') {
      const val = Number(sellingPrice);
      if (!Number.isFinite(val)) return res.status(400).json({ error: 'sellingPrice must be a valid number' });
      updateData.sellingPrice = val;
    }
    if (mrp !== undefined && mrp !== '') {
      const val = Number(mrp);
      if (!Number.isFinite(val)) return res.status(400).json({ error: 'mrp must be a valid number' });
      updateData.mrp = val;
    }
    if (gstRate !== undefined && gstRate !== '') {
      const val = Number(gstRate);
      if (!Number.isFinite(val)) return res.status(400).json({ error: 'gstRate must be a valid number' });
      updateData.gstRate = val;
    }
    if (stockQuantity !== undefined && stockQuantity !== '') {
      const val = Number(stockQuantity);
      if (!Number.isFinite(val)) return res.status(400).json({ error: 'stockQuantity must be a valid number' });
      updateData.stockQuantity = val;
    }
    if (unit !== undefined) updateData.unit = unit;
    if (supplier !== undefined) updateData.supplier = supplier === '' ? null : supplier;
    if (image !== undefined) updateData.image = image;
    if (is_active !== undefined) updateData.is_active = Boolean(is_active);
    if (foodType !== undefined) updateData.foodType = foodType;
    if (availability !== undefined) updateData.availability = Boolean(availability);
    if (variants !== undefined) updateData.variants = variants;
    if (addons !== undefined) updateData.addons = addons;
    if (preparationTime !== undefined && preparationTime !== '') {
      updateData.preparationTime = parseFiniteInt(preparationTime, 15);
    }
    if (kitchenDept !== undefined) updateData.kitchenDept = kitchenDept;
    if (recipe !== undefined) updateData.recipe = recipe;

    const product = await prisma.product.update({
      where: { id },
      data: updateData
    });
    res.json(product);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Patch product (Partial update, e.g. for status toggle)
router.patch('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = {};
    
    // Copy only defined fields from body
    const fields = [
      'name', 'barcode', 'categoryId', 'brand', 'purchasePrice', 
      'sellingPrice', 'mrp', 'gstRate', 'stockQuantity', 'unit', 
      'supplier', 'image', 'is_active', 'foodType', 'availability', 
      'variants', 'addons', 'preparationTime', 'kitchenDept', 'recipe'
    ];
    
    for (const field of fields) {
      if (req.body[field] !== undefined) {
        if (['purchasePrice', 'sellingPrice', 'mrp', 'gstRate', 'stockQuantity'].includes(field)) {
          if (req.body[field] === '') continue;
          const val = Number(req.body[field]);
          if (!Number.isFinite(val)) {
            return res.status(400).json({ error: `${field} must be a valid number` });
          }
          updateData[field] = val;
        } else if (field === 'preparationTime') {
          if (req.body[field] === '') continue;
          updateData[field] = parseFiniteInt(req.body[field], 0);
        } else if (field === 'availability' || field === 'is_active') {
          updateData[field] = Boolean(req.body[field]);
        } else if (field === 'barcode' || field === 'categoryId') {
          updateData[field] = (req.body[field] === '' || req.body[field] === null) ? null : String(req.body[field]).trim();
        } else {
          updateData[field] = req.body[field];
        }
      }
    }

    const product = await prisma.product.update({
      where: { id },
      data: updateData
    });
    res.json(product);
  } catch (error) {
    handlePrismaError(res, error);
  }
});

// Delete product (Smart Delete: Soft-delete if history exists)
router.delete('/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    
    try {
      // Try Hard Delete
      await prisma.product.delete({ where: { id } });
      res.json({ message: 'Product fully deleted from system.' });
    } catch (dbError) {
      // If error P2003 (Foreign Key Constraint), then Archive
      if (dbError.code === 'P2003') {
        await prisma.product.update({ 
          where: { id }, 
          data: { is_active: false } 
        });
        res.json({ message: 'Product archived (set to inactive) instead of deleted, because it has transaction history.' });
      } else {
        throw dbError;
      }
    }
  } catch (error) {
    console.error('Delete Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Toggle product active status
router.put('/inactive/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const { is_active } = req.body;
    if (is_active === undefined) return res.status(400).json({ message: 'is_active is required' });
    
    const product = await prisma.product.update({
      where: { id },
      data: { is_active }
    });
    res.json(product);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate Barcode
router.post('/generate-barcode', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const uniqueBarcode = 'PRD-' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    res.json({ barcode: uniqueBarcode });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Scan Barcode
router.post('/scan-barcode', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const { barcode } = req.body;
    if (!barcode) return res.status(400).json({ message: 'Barcode is required' });
    
    const product = await prisma.product.findUnique({
      where: { barcode },
      include: { category: true }
    });
    
    if (!product) return res.status(404).json({ message: 'Product not found' });
    if (!product.is_active) return res.status(400).json({ message: 'Product is inactive' });
    
    res.json(product);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get product by barcode
router.get('/barcode/:barcode', auth(['ADMIN', 'MANAGER', 'CASHIER', 'WAITER']), async (req, res) => {
  try {
    const { barcode } = req.params;
    const product = await prisma.product.findUnique({
      where: { barcode },
      include: { category: true }
    });
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json(product);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get low stock products
router.get('/low-stock', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const rawThreshold = req.query.threshold;
    const parsedThreshold = rawThreshold !== undefined && rawThreshold !== '' ? Number(rawThreshold) : NaN;
    const threshold = Number.isFinite(parsedThreshold) && parsedThreshold >= 0 ? parsedThreshold : 10;
    const products = await prisma.product.findMany({
      where: {
        stockQuantity: { lt: threshold },
        is_active: true
      },
      include: { category: true },
      orderBy: { stockQuantity: 'asc' }
    });
    res.json(products);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get last purchase price for a product
router.get('/last-purchase-price/:productId', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { productId } = req.params;
    const latest = await prisma.purchaseItem.findFirst({
      where: { productId },
      include: { 
        purchase: { 
          select: { date: true, supplierName: true } 
        } 
      },
      orderBy: [
        { purchase: { date: 'desc' } },
        { id: 'desc' }
      ]
    });
    
    res.json(latest || { price: 0 });
  } catch (error) {
    console.error('Last Price Error:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
