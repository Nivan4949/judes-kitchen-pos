const express = require('express');
const router = express.Router();
const prisma = require('../config/prisma');
const auth = require('../middleware/auth');
const whatsappUtil = require('../utils/whatsappUtil');

// Global error registry for remote debugging (BLACK BOX)
let errorLog = [];
function logError(context, err) {
  errorLog.unshift({ time: new Date().toISOString(), context, message: err?.message || 'Unknown', stack: err?.stack });
  if (errorLog.length > 50) errorLog.pop();
  console.error(`[BLACK BOX] ${context}:`, err);
}
module.exports.logError = logError; // Export for orderRoutes.js

const { getDateRange } = require('../utils/dateUtil');

// Outstanding credit bills are sales even when payment is still pending.
const billedOrderFilter = createdAt => ({
  createdAt,
  OR: [
    { status: 'COMPLETED' },
    { status: 'PENDING', paymentMode: 'CREDIT' }
  ]
});

// 0. Dashboard Summary for Admin
router.get('/summary', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { timezoneOffset } = req.query;
    const dateRange = getDateRange('Today', null, null, parseInt(timezoneOffset || 0, 10) || 0);

    // Today's Sales
    const todaySalesData = await prisma.order.aggregate({
      where: {
        createdAt: dateRange,
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
      },
      _sum: { roundedTotal: true }
    });
    const todaySales = Number(todaySalesData._sum?.roundedTotal || 0);

    // Running Orders Count (unpaid orders)
    const runningOrdersCount = await prisma.order.count({
      where: {
        createdAt: dateRange,
        status: 'PENDING'
      }
    });

    // Occupied Tables Count
    const occupiedTablesCount = await prisma.table.count({
      where: {
        status: { in: ['OCCUPIED', 'BILLING'] }
      }
    });

    // Pending KOTs Count
    const pendingKotsCount = await prisma.kOT.count({
      where: {
        status: { in: ['PENDING', 'PREPARING'] }
      }
    });

    // Total Revenue (all time, excluding cancelled/pending approval)
    const totalRevenue = await prisma.order.aggregate({
      where: { status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } },
      _sum: { grandTotal: true }
    });

    // Total Orders (all time, excluding cancelled/pending approval)
    const totalOrders = await prisma.order.count({
      where: { status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } }
    });

    // Low stock
    const lowStockAlerts = await prisma.product.count({
      where: { stockQuantity: { lt: 10 } }
    });

    // Terminals / Active users
    const activeTerminals = await prisma.device.count({
      where: { authorized: true }
    });

    // Recent orders
    const recentOrders = await prisma.order.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: { 
        orderItems: { include: { product: true } },
        payments: true 
      }
    });

    const sold = await prisma.orderItem.groupBy({
      by: ['productId'],
      where: { order: billedOrderFilter(dateRange) },
      _sum: { quantity: true },
      orderBy: [{ _sum: { quantity: 'desc' } }, { productId: 'asc' }],
      take: 5
    });
    const dishes = await prisma.product.findMany({
      where: { id: { in: sold.map(row => row.productId) } },
      select: { id: true, name: true }
    });
    const dishNames = new Map(dishes.map(dish => [dish.id, dish.name]));
    const topSellingItems = sold.map(row => ({
      name: dishNames.get(row.productId),
      qty: row._sum.quantity
    }));

    // Payment Summary Today
    const todayPayments = await prisma.payment.findMany({
      where: {
        createdAt: dateRange
      }
    });

    const paymentSummary = { CASH: 0, UPI: 0, CARD: 0 };
    todayPayments.forEach(p => {
      const method = p.method?.toUpperCase() || 'CASH';
      if (paymentSummary[method] !== undefined) {
        paymentSummary[method] += p.amount;
      } else {
        paymentSummary[method] = (paymentSummary[method] || 0) + p.amount;
      }
    });

    // Distribution (Category Sales)
    const categorySales = await prisma.orderItem.findMany({
      where: { order: { status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } } },
      include: { product: { include: { category: true } } }
    });

    const distributionMap = {};
    categorySales.forEach(item => {
      const catName = item.product?.category?.name || 'Uncategorized';
      distributionMap[catName] = (distributionMap[catName] || 0) + item.total;
    });

    const distribution = Object.entries(distributionMap)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);

    // --- MANUFACTURING & INVENTORY DASHBOARD KPIS ---
    // 1. Raw Material Stock (total stock quantity)
    const rawMaterialsList = await prisma.rawMaterial.findMany({ select: { stockQuantity: true } }).catch(() => []);
    const rawMaterialStock = rawMaterialsList.reduce((sum, rm) => sum + (rm.stockQuantity || 0), 0);

    // 2. Finished Product Stock (total stock quantity)
    const productsList = await prisma.product.findMany({ select: { stockQuantity: true, purchasePrice: true, sellingPrice: true } }).catch(() => []);
    const finishedProductStock = productsList.reduce((sum, p) => sum + (p.stockQuantity || 0), 0);

    // 3. Total Inventory Value
    const inventoryValue = productsList.reduce((sum, p) => sum + ((p.stockQuantity || 0) * (p.purchasePrice || p.sellingPrice || 0)), 0);

    // 4. Today's Production
    const todayBatches = await prisma.productionBatch.findMany({
      where: { createdAt: dateRange },
      select: { quantityProduced: true }
    }).catch(() => []);
    const todaysProduction = todayBatches.reduce((sum, b) => sum + (b.quantityProduced || 0), 0);

    // 5. Today's Waste Expense
    const todayWasteExpenses = await prisma.expense.findMany({
      where: {
        createdAt: dateRange,
        type: 'Wasted Stock'
      },
      select: { amount: true }
    }).catch(() => []);
    const todaysWaste = todayWasteExpenses.reduce((sum, e) => sum + (e.amount || 0), 0);

    // 6. Today's Operating Expenses
    const todayOpExpenses = await prisma.expense.findMany({
      where: {
        createdAt: dateRange,
        NOT: { type: 'Wasted Stock' }
      },
      select: { amount: true }
    }).catch(() => []);
    const todaysOperatingExpenses = todayOpExpenses.reduce((sum, e) => sum + (e.amount || 0), 0);

    // 7. Today's Procurement
    const todayProcurements = await prisma.rawMaterialPurchase.findMany({
      where: { createdAt: dateRange },
      select: { totalAmount: true }
    }).catch(() => []);
    const todaysProcurement = todayProcurements.reduce((sum, p) => sum + (p.totalAmount || 0), 0);

    // 8. Today's Profit & Loss
    const todayOrderItems = await prisma.orderItem.findMany({
      where: { order: { createdAt: dateRange, status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } } },
      include: { product: true }
    }).catch(() => []);
    const todayCogs = todayOrderItems.reduce((sum, item) => sum + (Number(item.product?.purchasePrice || item.purchasePrice || 0) * item.quantity), 0);
    const todaysGrossProfit = todaySales - todayCogs;
    const todaysProfit = todaysGrossProfit - todaysOperatingExpenses - todaysWaste;
    const todaysLoss = todaysOperatingExpenses + todaysWaste;

    res.json({
      todaySales,
      runningOrdersCount,
      occupiedTablesCount,
      pendingKotsCount,
      topSellingItems,
      paymentSummary,
      totalRevenue: Number(totalRevenue._sum?.grandTotal || 0),
      totalOrders,
      lowStockAlerts,
      activeTerminals,
      recentOrders,
      distribution,
      rawMaterialStock,
      finishedProductStock,
      inventoryValue,
      todaysProduction,
      todaysWaste,
      todaysProcurement,
      todaysProfit,
      todaysLoss,
      lastSync: recentOrders[0]?.createdAt || new Date()
    });
  } catch (error) {
    console.warn('Dashboard summary fallback triggered:', error.message);
    try {
      const rawRev = await prisma.$queryRaw`SELECT SUM("grandTotal") as total FROM "Order" WHERE status NOT IN ('CANCELLED', 'PENDING_APPROVAL')`;
      const rawCount = await prisma.$queryRaw`SELECT COUNT(*) as count FROM "Order" WHERE status NOT IN ('CANCELLED', 'PENDING_APPROVAL')`;
      const rawLow = await prisma.$queryRaw`SELECT COUNT(*) as count FROM "Product" WHERE "stockQuantity" < 10`;
      const rawRecent = await prisma.$queryRaw`
        SELECT CAST(o.id AS TEXT) as id, o."invoiceNo", o."grandTotal", o."createdAt", c.name as "customerName"
        FROM "Order" o
        LEFT JOIN "Customer" c ON o."customerId" = c.id
        ORDER BY o."createdAt" DESC LIMIT 10
      `;
      
      res.json({
        todaySales: 0,
        runningOrdersCount: 0,
        occupiedTablesCount: 0,
        pendingKotsCount: 0,
        topSellingItems: [],
        paymentSummary: { CASH: 0, UPI: 0, CARD: 0 },
        totalRevenue: Number(rawRev[0]?.total || 0),
        totalOrders: Number(rawCount[0]?.count || 0),
        lowStockAlerts: Number(rawLow[0]?.count || 0),
        recentOrders: rawRecent.map(r => ({
           id: r.id, invoiceNo: r.invoiceNo, grandTotal: r.grandTotal, createdAt: r.createdAt,
           customer: { name: r.customerName || 'Walk-in' }
        })),
        distribution: [],
        lastSync: new Date()
      });
    } catch (err) {
      res.status(500).json({ error: 'Critical dashboard failure' });
    }
  }
});

// 1. Sale Report
router.get('/sales', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0, 10) || 0);
    
    let sales = [];
    try {
      sales = await prisma.order.findMany({
        where: {
          createdAt: dateRange,
          status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
        },
        include: { customer: true, payments: true },
        orderBy: { createdAt: 'desc' }
      });
    } catch (err) {
      console.warn('Prisma sales query failed, falling back to raw SQL:', err.message);
      // Fallback to basic columns that existed prior to creatorId update
      sales = await prisma.$queryRaw`
        SELECT 
          CAST(o.id AS TEXT) as id, CAST(o."serverId" AS TEXT) as "serverId", o."invoiceNo", CAST(o."customerId" AS TEXT) as "customerId", o."grandTotal", o."taxTotal", o."paymentMode", o."createdAt",
          c.name as "customerName"
        FROM "Order" o
        LEFT JOIN "Customer" c ON o."customerId" = c.id
        WHERE o."createdAt" >= ${dateRange.gte} AND o."createdAt" <= ${dateRange.lte}
          AND o.status NOT IN ('CANCELLED', 'PENDING_APPROVAL')
        ORDER BY o."createdAt" DESC
      `;
      // Normalize raw results to match Prisma object structure for frontend
      sales = sales.map(s => ({
        ...s,
        customer: s.customerName ? { id: s.customerId, name: s.customerName } : null
      }));
    }
    
    const summary = {
      totalSales: sales.reduce((sum, order) => sum + (Number(order.grandTotal) || 0), 0),
      totalTax: sales.reduce((sum, order) => sum + (Number(order.taxTotal) || 0), 0),
      billCount: sales.length,
      cashReceived: sales.filter(o => o.paymentMode === 'CASH').reduce((sum, o) => sum + (Number(o.grandTotal) || 0), 0),
      upiReceived: sales.filter(o => o.paymentMode === 'UPI').reduce((sum, o) => sum + (Number(o.grandTotal) || 0), 0),
      cardReceived: sales.filter(o => o.paymentMode === 'CARD').reduce((sum, o) => sum + (Number(o.grandTotal) || 0), 0)
    };
    res.json({ summary, details: sales });
  } catch (error) { 
    console.error('Final Sales Report Error:', error);
    res.status(500).json({ error: error.message }); 
  }
});

// 1.05 Credit Sales Report (Outstanding Payments)
router.get('/credit-sales', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate);
    
    let credits = [];
    try {
      credits = await prisma.order.findMany({
        where: { 
          createdAt: dateRange,
          balance: { gt: 0 },
          status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
        },
        include: { customer: true, payments: true }
      });
    } catch (err) {
      console.warn('Credit sales fallback:', err.message);
      credits = await prisma.$queryRaw`
        SELECT 
          CAST(o.id AS TEXT) as id, o."invoiceNo", CAST(o."customerId" AS TEXT) as "customerId", 
          o."grandTotal", o."amountPaid", o.balance, o."createdAt",
          c.name as "customerName"
        FROM "Order" o
        LEFT JOIN "Customer" c ON o."customerId" = c.id
        WHERE o.balance > 0 AND o.status NOT IN ('CANCELLED', 'PENDING_APPROVAL')
          AND o."createdAt" >= ${dateRange.gte} AND o."createdAt" <= ${dateRange.lte}
      `;
      credits = credits.map(c => ({
        ...c,
        customer: c.customerName ? { id: c.customerId, name: c.customerName } : null
      }));
    }
    
    const summary = {
      totalOutstanding: credits.reduce((sum, order) => sum + (Number(order.balance) || 0), 0),
      totalBilled: credits.reduce((sum, order) => sum + (Number(order.grandTotal) || 0), 0),
      totalPaid: credits.reduce((sum, order) => sum + (Number(order.amountPaid) || 0), 0),
      billCount: credits.length
    };
    
    res.json({ summary, details: credits });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 1.1 Payment Mode Summary
router.get('/payment-summary', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate);
    
    const orders = await prisma.order.findMany({
      where: {
        createdAt: dateRange,
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
      },
      select: { paymentMode: true, grandTotal: true }
    });

    const summary = orders.reduce((acc, order) => {
      const mode = order.paymentMode || 'OTHER';
      acc[mode] = (acc[mode] || 0) + order.grandTotal;
      return acc;
    }, {});

    res.json(summary);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 2. Purchase Report
router.get('/purchase', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));
    
    let purchases = [];
    try {
      purchases = await prisma.purchase.findMany({
        where: { createdAt: dateRange }
      });
    } catch (err) {
      console.warn('Purchase report fallback:', err.message);
      purchases = await prisma.$queryRaw`
        SELECT CAST(id AS TEXT) as id, "invoiceNo", "supplierName", "grandTotal", "taxTotal", "createdAt"
        FROM "Purchase"
        WHERE "createdAt" >= ${dateRange.gte} AND "createdAt" <= ${dateRange.lte}
      `;
    }
    
    const summary = {
      totalPurchases: purchases.reduce((sum, p) => sum + (Number(p.grandTotal) || 0), 0),
      totalTax: purchases.reduce((sum, p) => sum + (Number(p.taxTotal) || 0), 0),
      billCount: purchases.length,
    };
    
    res.json({ summary, details: purchases });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 3. Profit & Loss
router.get('/profit-loss', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0, 10) || 0);
    
    let totalSales, orderItems, opExpensesSum = 0, wastedStockSum = 0;
    
    try {
      totalSales = await prisma.order.aggregate({
        where: { createdAt: dateRange, status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } },
        _sum: { grandTotal: true }
      });
      orderItems = await prisma.orderItem.findMany({
        where: { order: { createdAt: dateRange, status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } } },
        include: { product: true }
      });

      // Separate Wasted Stock expenses from general operating expenses
      const opExpensesAgg = await prisma.expense.aggregate({
        where: { createdAt: dateRange, NOT: { type: 'Wasted Stock' } },
        _sum: { amount: true }
      });
      opExpensesSum = opExpensesAgg._sum.amount || 0;

      const wastedStockAgg = await prisma.expense.aggregate({
        where: { createdAt: dateRange, type: 'Wasted Stock' },
        _sum: { amount: true }
      });
      wastedStockSum = wastedStockAgg._sum.amount || 0;

    } catch (err) {
      console.warn('Profit/Loss fallback:', err.message);
      const rawSales = await prisma.$queryRaw`SELECT SUM("grandTotal") as total FROM "Order" WHERE "status" != 'CANCELLED' AND "createdAt" >= ${dateRange.gte} AND "createdAt" <= ${dateRange.lte}`;
      totalSales = { _sum: { grandTotal: Number(rawSales[0]?.total) || 0 } };
      
      orderItems = await prisma.$queryRaw`
        SELECT oi.quantity, p."purchasePrice"
        FROM "OrderItem" oi
        JOIN "Product" p ON oi."productId" = p.id
        JOIN "Order" o ON oi."orderId" = o.id
        WHERE o.status != 'CANCELLED' AND o."createdAt" >= ${dateRange.gte} AND o."createdAt" <= ${dateRange.lte}
      `;
      
      const rawOpExp = await prisma.$queryRaw`SELECT SUM(amount) as total FROM "Expense" WHERE type != 'Wasted Stock' AND "createdAt" >= ${dateRange.gte} AND "createdAt" <= ${dateRange.lte}`;
      opExpensesSum = Number(rawOpExp[0]?.total) || 0;

      const rawWasteExp = await prisma.$queryRaw`SELECT SUM(amount) as total FROM "Expense" WHERE type = 'Wasted Stock' AND "createdAt" >= ${dateRange.gte} AND "createdAt" <= ${dateRange.lte}`;
      wastedStockSum = Number(rawWasteExp[0]?.total) || 0;
    }

    const salesAmount = Number(totalSales._sum?.grandTotal || 0);
    const cogs = orderItems.reduce((sum, item) => sum + (Number(item.product?.purchasePrice || item.purchasePrice || 0) * item.quantity), 0);
    const grossProfit = salesAmount - cogs;
    const totalExpenses = opExpensesSum + wastedStockSum;
    const netProfit = salesAmount - cogs - opExpensesSum - wastedStockSum;
    
    res.json({
      salesAmount,
      cogs,
      grossProfit,
      expenses: opExpensesSum,
      wastedStock: wastedStockSum,
      totalExpenses,
      netProfit
    });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 4. Day Book & 5. All Transactions (Combined Logically)
router.get('/daybook', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateFilter = filter || 'Today'; // Respect all filter types (Today, Week, Month, All, Custom)
    const dateRange = getDateRange(dateFilter, startDate, endDate, parseInt(timezoneOffset || 0, 10) || 0);

    // 1. Fetch Actual Sales Payments (Source of Truth for Cash In)
    const payments = await prisma.payment.findMany({
      where: { createdAt: dateRange, status: 'SUCCESS' },
      include: { order: { include: { customer: true } } }
    });

    // 2. Fetch Sales Returns (Credit Notes)
    const salesReturns = await prisma.salesReturn.findMany({
      where: { createdAt: dateRange },
      include: { customer: true, order: true }
    });

    // 3. Fetch Expenses
    const expenses = await prisma.expense.findMany({ where: { createdAt: dateRange } });
    
    // 4. Fetch Purchase Events
    const purchases = await prisma.purchase.findMany({ where: { date: dateRange } });

    // 5. Fetch Individual Purchase Payments (Source of Truth for Purchase Cash Out)
    const purchasePayments = await prisma.purchasePayment.findMany({ 
      where: { date: dateRange },
      include: { purchase: true }
    });
    
    const transactions = [
      // Sales Payments
      ...payments.map(p => ({ 
        id: p.id, 
        type: 'SALE_PAYMENT', 
        amount: p.amount, 
        date: p.createdAt, 
        details: `Bill: ${p.order.invoiceNo} (${p.method})`,
        customerId: p.order.customerId 
      })),

      // Sales Returns (Cash Out / Credit Issued)
      ...salesReturns.map(sr => ({
        id: sr.id,
        type: 'SALES_RETURN',
        amount: -sr.totalAmount,
        date: sr.createdAt,
        details: `[STORE CREDIT] Return: ${sr.returnNo}${sr.order ? ' (Bill: ' + sr.order.invoiceNo + ')' : ''}`,
        customerId: sr.customerId
      })),
      
      // Purchases (Reference event)
      ...purchases.map(p => ({
        id: p.id,
        type: 'PURCHASE',
        amount: 0, 
        date: p.date || p.createdAt,
        details: `Inv: ${p.invoiceNo}${p.paymentStatus === 'PENDING' ? ' (PENDING)' : p.paymentStatus === 'PARTIAL' ? ' (PARTIAL)' : ''}`
      })),

      // Purchase Payments (Actual Cash Out)
      ...purchasePayments.map(pp => ({ 
        id: pp.id, 
        type: 'PURCHASE_PAYMENT', 
        amount: -pp.amount, 
        date: pp.date, 
        details: `Inv: ${pp.purchase?.invoiceNo || 'N/A'} (Payment)`,
        supplierId: pp.supplierId
      })),

      // General Expenses
      ...expenses.map(e => ({ 
        id: e.id, 
        type: 'EXPENSE', 
        amount: -e.amount, 
        date: e.createdAt, 
        details: (e.type === 'Discount' ? '[NON-CASH] ' : '') + (e.type || e.description) 
      }))
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    
    const cashIn = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const cashOut = purchasePayments.reduce((sum, pp) => sum + (Number(pp.amount) || 0), 0) + 
                    expenses.filter(e => e.type !== 'Discount').reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
                    // Note: Sales Returns (Credit Notes) are excluded from Cash Out as they are store credit
    
    res.json({
      transactions,
      cashIn: Number(cashIn) || 0,
      cashOut: Number(cashOut) || 0,
      netBalance: Number(cashIn - cashOut) || 0
    });
  } catch (error) {
    console.error('Daybook Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 6. Cashflow (Simplified to In/Out matching daybook)
router.get('/cashflow', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  // Alias to DayBook logic but formatted for high level cashflow
  const queryString = new URLSearchParams(req.query).toString();
  res.redirect(`/api/reports/daybook?${queryString}`);
});

// 7. Balance Sheet (Summary snapshot)
router.get('/balance-sheet', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    // 1. Inventory value
    const products = await prisma.product.findMany({
      select: { stockQuantity: true, purchasePrice: true }
    });
    const inventoryValue = products.reduce((sum, p) => sum + (p.stockQuantity * p.purchasePrice), 0);
    
    // 2. Receivables
    const customers = await prisma.customer.findMany({
      select: { creditBalance: true }
    });
    const receivables = customers.reduce((sum, c) => sum + c.creditBalance, 0);
    
    // 3. Cash balance
    const payments = await prisma.payment.findMany({
      where: { status: 'SUCCESS' },
      select: { amount: true }
    });
    const cashIn = payments.reduce((sum, p) => sum + p.amount, 0);

    const purchasePayments = await prisma.purchasePayment.findMany({
      select: { amount: true }
    });
    const cashOutPurchases = purchasePayments.reduce((sum, pp) => sum + pp.amount, 0);

    const expenses = await prisma.expense.findMany({
      where: {
        NOT: { type: 'Discount' }
      },
      select: { amount: true }
    });
    const cashOutExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);

    const cashBalance = cashIn - cashOutPurchases - cashOutExpenses;
    const totalAssets = inventoryValue + receivables + cashBalance;

    // 4. Liabilities (Payables)
    const purchases = await prisma.purchase.findMany({
      select: { balanceDue: true }
    });
    const payables = purchases.reduce((sum, p) => sum + p.balanceDue, 0);
    
    const purchaseReturns = await prisma.purchaseReturn.findMany({
      select: { totalAmount: true }
    });
    const returnsTotal = purchaseReturns.reduce((sum, r) => sum + r.totalAmount, 0);
    const liabilitiesVal = Math.max(0, payables - returnsTotal);

    // 5. Equity
    const netWorth = totalAssets - liabilitiesVal;

    res.json({
      assets: {
        inventoryValue,
        receivables,
        cashBalance,
        totalAssets
      },
      liabilities: {
        payables: liabilitiesVal,
        totalLiabilities: liabilitiesVal
      },
      equity: {
        netWorth,
        totalLiabilitiesAndEquity: liabilitiesVal + netWorth
      }
    });
  } catch (error) {
    console.error('Balance Sheet API Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 8. Party Reports (All Parties)
router.get('/parties', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const customers = await prisma.customer.findMany({
      orderBy: { totalSpent: 'desc' }
    });
    res.json(customers);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.get('/party-statement/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    // Try Prisma first
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: { orders: { orderBy: { createdAt: 'desc' }, take: 20 } }
    });
    if (!customer) return res.status(404).json({ message: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    console.warn('Party statement fallback:', error.message);
    try {
      const { id } = req.params;
      const rawCust = await prisma.$queryRaw`SELECT * FROM "Customer" WHERE id = ${id}`;
      if (rawCust.length === 0) return res.status(404).json({ message: 'Not found' });
      
      const rawOrders = await prisma.$queryRaw`
        SELECT CAST(id AS TEXT) as id, "invoiceNo", "grandTotal", "balance", "createdAt" 
        FROM "Order" WHERE "customerId" = ${id} 
        ORDER BY "createdAt" DESC LIMIT 20
      `;
      
      res.json({
        ...rawCust[0],
        orders: rawOrders
      });
    } catch (fallbackErr) {
      res.status(500).json({ error: 'Failed to retrieve profile' });
    }
  }
});

// 9.1 All Suppliers
router.get('/suppliers', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const suppliers = await prisma.supplier.findMany({
      include: {
        purchases: {
          select: { grandTotal: true, balanceDue: true, date: true, createdAt: true },
          orderBy: { date: 'desc' }
        },
        purchaseReturns: { select: { totalAmount: true } }
      }
    });

    const report = suppliers.map(s => {
      const totalPurchased = s.purchases.reduce((sum, p) => sum + p.grandTotal, 0);
      const totalReturned = s.purchaseReturns.reduce((sum, r) => sum + r.totalAmount, 0);
      const totalBalance = s.purchases.reduce((sum, p) => sum + p.balanceDue, 0);
      const lastPurchase = s.purchases.length > 0 ? (s.purchases[0].date || s.purchases[0].createdAt) : s.createdAt;

      return {
        id: s.id,
        name: s.name,
        phone: s.phone,
        totalPurchases: totalPurchased,
        totalReturned,
        totalBalance: totalBalance - totalReturned, // Simplified balance
        lastPurchase
      };
    });

    res.json(report);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 9.2 Supplier Ledger (Enhanced)
router.get('/supplier-ledger', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { supplierId, supplierName } = req.query;
    if (!supplierId && !supplierName) return res.status(400).json({ error: 'Supplier ID or Name required' });

    let supplier;
    if (supplierId) {
      supplier = await prisma.supplier.findUnique({
        where: { id: supplierId },
        include: {
          purchases: { include: { payments: true }, orderBy: { date: 'asc' } },
          purchaseReturns: { orderBy: { date: 'asc' } }
        }
      });
    } else {
      supplier = await prisma.supplier.findFirst({
        where: { name: supplierName },
        include: {
          purchases: { include: { payments: true }, orderBy: { date: 'asc' } },
          purchaseReturns: { orderBy: { date: 'asc' } }
        }
      });
    }

    if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

    // Construct unified transaction list
    let transactions = [];
    
    // 1. Opening Balance
    transactions.push({
      date: supplier.createdAt,
      type: 'OPENING',
      description: 'Opening Balance',
      amount: supplier.openingBalance,
      reference: 'Initial'
    });

    // 2. Purchases
    supplier.purchases.forEach(p => {
      transactions.push({
        id: p.id,
        date: p.date,
        type: 'PURCHASE',
        description: `Invoice: ${p.invoiceNo}`,
        amount: p.grandTotal,
        balanceDue: p.balanceDue,
        paymentStatus: p.paymentStatus,
        reference: p.invoiceNo
      });

      // 3. Individual Payments
      p.payments?.forEach(pay => {
        transactions.push({
          id: pay.id,
          date: pay.date,
          type: 'PAYMENT',
          description: `Payment via ${pay.method}`,
          amount: -pay.amount,
          reference: p.invoiceNo
        });
      });
    });

    // 4. Returns
    supplier.purchaseReturns.forEach(r => {
      transactions.push({
        id: r.id,
        date: r.date,
        type: 'RETURN',
        description: `Return: ${r.returnNo}`,
        amount: -r.totalAmount,
        reference: r.returnNo
      });
    });

    // Sort chronologically, pinning OPENING first
    transactions.sort((a, b) => {
      if (a.type === 'OPENING') return -1;
      if (b.type === 'OPENING') return 1;
      return new Date(a.date).getTime() - new Date(b.date).getTime();
    });
    
    let runningBalance = 0;
    const ledger = transactions.map(t => {
      runningBalance += t.amount;
      return { 
        ...t, 
        runningBalance,
        // Frontend compatibility for Reports.tsx (actual per-bill balanceDue on PURCHASE rows)
        grandTotal: Math.abs(t.amount),
        balanceDue: t.type === 'PURCHASE' ? t.balanceDue : (t.type === 'OPENING' ? runningBalance : 0),
        paymentStatus: t.type === 'PURCHASE' ? t.paymentStatus : 'PAID'
      };
    });

    res.json({
      name: supplier.name,
      totalBalance: runningBalance,
      totalPurchases: supplier.purchases.reduce((s, p) => s + p.grandTotal, 0),
      totalPaid: supplier.purchases.reduce((s, p) => s + p.amountPaid, 0),
      purchases: ledger.reverse(), // Map it as 'purchases' for the frontend table
      supplier: { id: supplier.id, name: supplier.name, openingBalance: supplier.openingBalance }
    });
  } catch (error) { 
    console.error('Ledger Error:', error);
    res.status(500).json({ error: error.message }); 
  }
});

// 10. Party Wise Profit & Loss
router.get('/party-profit', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const orders = await prisma.order.findMany({
      where: { status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] } },
      include: { customer: true, orderItems: { include: { product: true } } }
    });
    
    const profitByParty = orders.reduce((acc, order) => {
      if (!order.customer) return acc;
      const cid = order.customer.id;
      if (!acc[cid]) acc[cid] = { id: cid, name: order.customer.name, totalSales: 0, cogs: 0, profit: 0, points: order.customer.loyaltyPoints };
      
      const sales = order.subtotal;
      const cogs = order.orderItems.reduce((sum, item) => sum + ((item.product?.purchasePrice || 0) * item.quantity), 0);
      
      acc[cid].totalSales += sales;
      acc[cid].cogs += cogs;
      acc[cid].profit += (sales - cogs);
      return acc;
    }, {});
    
    res.json(Object.values(profitByParty));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 11. Stock Summary Report
router.get('/stock-summary', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const products = await prisma.product.findMany({
      where: { is_active: true }
    });
    
    const summary = {
      totalItems: products.length,
      totalStockValue: products.reduce((sum, p) => sum + (p.stockQuantity * p.purchasePrice), 0),
      totalRetailValue: products.reduce((sum, p) => sum + (p.stockQuantity * p.sellingPrice), 0),
    };
    
    res.json({ summary, details: products });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 12. Item Wise Profit & Loss
router.get('/item-profit', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate);

    const orderItems = await prisma.orderItem.findMany({
      where: { order: billedOrderFilter(dateRange) },
      include: { product: true }
    });
    
    const itemProfit = orderItems.reduce((acc, item) => {
      if (!item.product) return acc;
      const key = item.productId;
      if (!acc[key]) acc[key] = { id: item.productId, name: item.product.name, qtySold: 0, revenue: 0, cost: 0, profit: 0 };
      
      const rev = (item.price * item.quantity) - (Number(item.discount) || 0);
      const cost = item.product.purchasePrice * item.quantity;
      
      acc[key].qtySold += item.quantity;
      acc[key].revenue += rev;
      acc[key].cost += cost;
      acc[key].profit += (rev - cost);
      return acc;
    }, {});
    
    res.json(Object.values(itemProfit).sort((a, b) => b.profit - a.profit));
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 13. Expense Reports 
router.get('/expenses', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate);
    
    const expenses = await prisma.expense.findMany({
      where: { createdAt: dateRange },
      orderBy: { createdAt: 'desc' }
    });
    
    const totalByCat = expenses.reduce((acc, e) => {
      acc[e.type] = (acc[e.type] || 0) + e.amount;
      return acc;
    }, {});
    
    const total = expenses.reduce((sum, e) => sum + e.amount, 0);
    res.json({ total, categorySummary: totalByCat, details: expenses });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// 14. All Transactions alias
router.get('/transactions', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const queryString = new URLSearchParams(req.query).toString();
  res.redirect(`/api/reports/daybook?${queryString}`);
});

// Credit Note Report Alias
router.get('/credit-notes', auth(['ADMIN', 'MANAGER', 'CASHIER']), async (req, res) => {
  const queryString = new URLSearchParams(req.query).toString();
  res.redirect(`/api/sales-returns?${queryString}`);
});

// Debit Note Report Alias
router.get('/debit-notes', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  const queryString = new URLSearchParams(req.query).toString();
  res.redirect(`/api/purchase-returns?${queryString}`);
});

// 15. Stock Detail
router.get('/stock-detail/:id', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { id } = req.params;
    const product = await prisma.product.findUnique({
      where: { id },
      include: { inventoryLogs: { orderBy: { createdAt: 'desc' } } }
    });
    if (!product) return res.status(404).json({ message: 'Not found' });
    res.json(product);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// Test WhatsApp Configuration & Diagnostics
router.post('/test-whatsapp', auth(['ADMIN']), async (req, res) => {
  const startTime = Date.now();
  try {
    const { phone, message } = req.body;
    
    // 1. Gather Diagnostic Data
    const apiURL = process.env.WHATSAPP_API_URL;
    const apiKey = process.env.WHATSAPP_API_KEY;
    const host = String(req.headers.host || '');
    const protocol = req.protocol || 'https';
    const appUrlOverride = process.env.APP_URL;

    const report = {
      timestamp: new Date().toISOString(),
      config: {
        apiUrlPresent: !!apiURL,
        apiKeyPresent: !!apiKey,
        detectedHost: host || 'MISSING',
        appUrlOverride: appUrlOverride || 'NOT_SET',
        publicAccessibility: Boolean(host) && !host.includes('localhost') && !host.includes('127.0.0.1')
      },
      tests: []
    };

    if (!apiURL || !apiKey) {
      return res.status(400).json({ 
        success: false, 
        error: 'Configuration Missing',
        report 
      });
    }

    // 2. Connectivity Test (Simple Message)
    const cleanPhone = (phone || '9100000000').replace(/\D/g, '').slice(-10);
    const formattedPhone = `91${cleanPhone}`;
    
    console.log(`[WhatsApp Test] Sending test message to ${formattedPhone}...`);
    
    const params = new URLSearchParams();
    params.append('token', apiKey);
    params.append('to', formattedPhone);
    params.append('body', message || `POS Pro WhatsApp Connection Test: SUCCESS\nTime: ${new Date().toLocaleString()}`);

    const testEndpoint = apiURL.includes('ultramsg.com') 
        ? (apiURL.endsWith('/') ? `${apiURL}messages/chat` : `${apiURL}/messages/chat`)
        : apiURL;

    const axios = require('axios');
    const response = await axios.post(testEndpoint, params, { 
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 10000 
    });

    res.json({ 
        success: true, 
        duration: `${Date.now() - startTime}ms`,
        report,
        providerResponse: response.data 
    });
  } catch (error) {
    res.status(500).json({ 
        success: false, 
        duration: `${Date.now() - startTime}ms`,
        error: error.message, 
        details: error.response?.data || 'No response data from provider'
    });
  }
});

// Staff Activity & Performance Report
router.get('/staff-activity', auth(['ADMIN']), async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        role: true,
        username: true,
        activities: {
          orderBy: { createdAt: 'desc' },
          take: 5
        }
      }
    });

    const firstAdminId = users.find(u => u.role === 'ADMIN')?.id || null;

    const staffStats = await Promise.all(users.map(async (user) => {
      // Attribute legacy orders (null creatorId) to the first Admin only to prevent double-counting
      const whereClause = {
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] },
        OR: [
          { creatorId: user.id },
          ...(firstAdminId && user.id === firstAdminId ? [{ creatorId: { equals: null } }] : [])
        ]
      };

      const stats = await prisma.order.aggregate({
        where: whereClause,
        _sum: { grandTotal: true },
        _count: true
      }).catch(err => {
        console.warn('Staff activity aggregation failed (possibly missing schema):', err.message);
        return { _count: 0, _sum: { grandTotal: 0 } };
      });

      return {
        id: user.id,
        name: user.name,
        username: user.username,
        role: user.role,
        salesCount: stats._count || 0,
        revenue: stats._sum.grandTotal || 0,
        recentActivities: user.activities || []
      };
    }));

    res.json(staffStats);
  } catch (error) {
    console.error('Staff Activity Report Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 11. Debug Logs (Black Box)
router.get('/debug-logs', auth(['ADMIN']), (req, res) => {
  res.json(errorLog);
});

// RESTAURANT SPECIFIC REPORT ENDPOINTS

// Waiter Performance Report
router.get('/waiter-sales', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));

    const orders = await prisma.order.findMany({
      where: {
        createdAt: dateRange,
        waiterName: { not: null },
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
      },
      select: {
        waiterName: true,
        grandTotal: true
      }
    });

    const waiterMap = {};
    orders.forEach(o => {
      const name = o.waiterName || 'Unknown';
      if (!waiterMap[name]) {
        waiterMap[name] = { name, totalSales: 0, orderCount: 0 };
      }
      waiterMap[name].totalSales += o.grandTotal;
      waiterMap[name].orderCount += 1;
    });

    res.json(Object.values(waiterMap).sort((a,b) => b.totalSales - a.totalSales));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Table Sales Report
router.get('/table-sales', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));

    const orders = await prisma.order.findMany({
      where: {
        createdAt: dateRange,
        tableName: { not: null },
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
      },
      select: {
        tableName: true,
        grandTotal: true
      }
    });

    const tableMap = {};
    orders.forEach(o => {
      const number = o.tableName || 'Unknown';
      if (!tableMap[number]) {
        tableMap[number] = { number, totalSales: 0, orderCount: 0 };
      }
      tableMap[number].totalSales += o.grandTotal;
      tableMap[number].orderCount += 1;
    });

    res.json(Object.values(tableMap).sort((a,b) => b.totalSales - a.totalSales));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// KOT Report
router.get('/kot-reports', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));

    const kots = await prisma.kOT.findMany({
      where: {
        createdAt: dateRange
      },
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

// Cancelled Items & KOT items Report
router.get('/cancelled-items', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));

    const cancelledKotItems = await prisma.kOTItem.findMany({
      where: {
        status: 'CANCELLED',
        createdAt: dateRange
      },
      include: {
        kot: true
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    res.json(cancelledKotItems);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Discount Details Report
router.get('/discounts-report', auth(['ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const { filter, startDate, endDate, timezoneOffset } = req.query;
    const dateRange = getDateRange(filter, startDate, endDate, parseInt(timezoneOffset || 0));

    const orders = await prisma.order.findMany({
      where: {
        createdAt: dateRange,
        discount: { gt: 0 },
        status: { notIn: ['CANCELLED', 'PENDING_APPROVAL'] }
      },
      select: {
        invoiceNo: true,
        discount: true,
        grandTotal: true,
        createdAt: true,
        creator: { select: { name: true } }
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    res.json(orders);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
