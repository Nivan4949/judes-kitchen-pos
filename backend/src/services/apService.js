const prisma = require('../config/prisma');

class APService {
    /**
     * Get unified ledger for a supplier
     */
    async getSupplierLedger(supplierId) {
        const supplier = await prisma.supplier.findUnique({
            where: { id: supplierId },
            include: {
                purchases: {
                    orderBy: { date: 'asc' },
                    include: { purchaseItems: { include: { product: true } } }
                },
                purchaseReturns: {
                    orderBy: { date: 'asc' }
                },
            }
        });

        if (!supplier) throw new Error('Supplier not found');

        const payments = await prisma.purchasePayment.findMany({
            where: {
                OR: [
                    { supplierId },
                    { purchase: { supplierId } }
                ]
            },
            orderBy: { date: 'asc' }
        });

        let events = [];

        supplier.purchases.forEach(p => {
            events.push({
                id: p.id,
                date: p.date,
                type: 'PURCHASE',
                reference: p.invoiceNo,
                amount: p.grandTotal,
                items: p.purchaseItems
            });
        });

        payments.forEach(pay => {
            events.push({
                id: pay.id,
                date: pay.date,
                type: 'PAYMENT_OUT',
                reference: pay.transactionId || 'Settlement',
                amount: -pay.amount,
                method: pay.method
            });
        });

        supplier.purchaseReturns.forEach(pr => {
            events.push({
                id: pr.id,
                date: pr.date,
                type: 'PURCHASE_RETURN',
                reference: pr.returnNo,
                amount: -pr.totalAmount
            });
        });

        events.sort((a, b) => new Date(a.date) - new Date(b.date));

        let currentBalance = supplier.openingBalance;
        const ledger = events.map(event => {
            currentBalance += event.amount;
            return {
                ...event,
                runningBalance: currentBalance
            };
        });

        return {
            supplierInfo: {
                id: supplier.id,
                name: supplier.name,
                openingBalance: supplier.openingBalance,
                currentBalance
            },
            ledger
        };
    }

    async processPurchase(data, io) {
        const invoiceNo = data.invoiceNo || `PUR-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const purchase = await prisma.$transaction(async (tx) => {
            const created = await tx.purchase.create({
                data: {
                    invoiceNo,
                    supplierId: data.supplierId,
                    supplierName: data.supplierName,
                    subtotal: data.subtotal,
                    taxTotal: data.taxTotal || 0,
                    grandTotal: data.grandTotal,
                    amountPaid: data.amountPaid || 0,
                    balanceDue: Math.max(0, data.grandTotal - (data.amountPaid || 0)),
                    paymentStatus: (data.amountPaid || 0) >= data.grandTotal - 0.01 ? 'PAID' : ((data.amountPaid || 0) > 0 ? 'PARTIAL' : 'PENDING'),
                    date: data.date ? new Date(data.date) : new Date(),
                    purchaseItems: {
                        create: data.items.map(item => ({
                            productId: item.productId,
                            quantity: item.quantity,
                            price: item.price,
                            taxAmount: 0,
                            total: (item.quantity * item.price)
                        }))
                    },
                    payments: (data.amountPaid > 0) ? {
                        create: {
                            amount: data.amountPaid,
                            method: data.paymentMode || 'CASH',
                            date: data.date ? new Date(data.date) : new Date()
                        }
                    } : undefined
                }
            });

            for (const item of data.items) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { stockQuantity: { increment: item.quantity } }
                });

                await tx.inventoryLog.create({
                    data: {
                        productId: item.productId,
                        type: 'IN',
                        quantity: item.quantity,
                        reason: `AP Purchase: ${created.invoiceNo}`
                    }
                });
            }

            return created;
        });

        if (io) {
            io.emit('INVENTORY_UPDATE', { items: data.items.map(i => ({ id: i.productId, quantity: i.quantity })) });
        }

        return purchase;
    }

    async processPaymentOut(data) {
        const amount = Number(data?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            throw Object.assign(new Error('Payment amount must be a positive finite number'), { status: 400 });
        }

        return await prisma.$transaction(async (tx) => {
            let remainingToApply = amount;

            const pendingPurchases = await tx.purchase.findMany({
                where: {
                    supplierId: data.supplierId,
                    paymentStatus: { in: ['PENDING', 'PARTIAL'] }
                },
                orderBy: { date: 'asc' }
            });

            for (const p of pendingPurchases) {
                if (remainingToApply <= 0) break;

                const canApply = Math.min(remainingToApply, Math.max(0, p.balanceDue));
                if (canApply <= 0) continue;

                await tx.purchasePayment.create({
                    data: {
                        purchaseId: p.id,
                        amount: canApply,
                        method: data.method || 'CASH',
                        transactionId: data.transactionId,
                        date: data.date ? new Date(data.date) : new Date()
                    }
                });

                const newPaid = p.amountPaid + canApply;
                const newBalanceDue = Math.max(0, p.grandTotal - newPaid);

                await tx.purchase.update({
                    where: { id: p.id },
                    data: {
                        amountPaid: newPaid,
                        balanceDue: newBalanceDue,
                        paymentStatus: newPaid >= p.grandTotal - 0.01 ? 'PAID' : 'PARTIAL'
                    }
                });

                remainingToApply -= canApply;
            }

            if (remainingToApply > 0) {
                // Any leftover money is an "Advance" or General Payment
                await tx.purchasePayment.create({
                    data: {
                        supplierId: data.supplierId,
                        amount: remainingToApply,
                        method: data.method || 'CASH',
                        transactionId: data.transactionId,
                        date: data.date ? new Date(data.date) : new Date()
                    }
                });
            }

            return { settled: amount - remainingToApply, advance: remainingToApply };
        });
    }

    async deletePurchase(id, io) {
        let emittedItems = [];
        const deleted = await prisma.$transaction(async (tx) => {
            const purchase = await tx.purchase.findUnique({
                where: { id },
                include: { purchaseItems: true }
            });

            if (!purchase) {
                throw Object.assign(new Error('Purchase not found'), { status: 404 });
            }

            const linkedReturnsCount = await tx.purchaseReturn.count({
                where: { purchaseId: id }
            });
            if (linkedReturnsCount > 0) {
                throw Object.assign(
                    new Error('Cannot delete purchase with linked purchase returns'),
                    { status: 409 }
                );
            }

            emittedItems = purchase.purchaseItems.map(i => ({ id: i.productId, quantity: i.quantity }));

            for (const item of purchase.purchaseItems) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { stockQuantity: { decrement: item.quantity } }
                });

                await tx.inventoryLog.create({
                    data: {
                        productId: item.productId,
                        type: 'OUT',
                        quantity: item.quantity,
                        reason: `AP DELETE Reverse: ${purchase.invoiceNo}`
                    }
                });
            }

            await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });
            await tx.purchasePayment.deleteMany({ where: { purchaseId: id } });

            return await tx.purchase.delete({ where: { id } });
        });

        if (io && emittedItems.length > 0) {
            io.emit('INVENTORY_UPDATE', { items: emittedItems });
        }

        return deleted;
    }

    async deletePaymentOut(id) {
        return await prisma.$transaction(async (tx) => {
            const payment = await tx.purchasePayment.findUnique({
                where: { id },
                include: { purchase: true }
            });

            if (!payment) {
                throw Object.assign(new Error('Payment not found'), { status: 404 });
            }

            if (payment.purchaseId && payment.purchase) {
                const newPaid = Math.max(0, Number(payment.purchase.amountPaid) - Number(payment.amount));
                const newBalanceDue = Math.max(0, Number(payment.purchase.grandTotal) - newPaid);
                const newStatus = newPaid <= 0
                    ? 'PENDING'
                    : (newPaid >= Number(payment.purchase.grandTotal) - 0.01 ? 'PAID' : 'PARTIAL');

                await tx.purchase.update({
                    where: { id: payment.purchaseId },
                    data: {
                        amountPaid: newPaid,
                        balanceDue: newBalanceDue,
                        paymentStatus: newStatus
                    }
                });
            }

            return await tx.purchasePayment.delete({ where: { id } });
        });
    }
}

module.exports = new APService();
