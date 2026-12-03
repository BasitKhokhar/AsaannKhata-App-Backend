const { barcodeFields, syncProductBarcodes } = require('./productBarcodes');
const { receiptSnapshot } = require('./receiptProfiles');
const prisma = require('../prisma/client');
const { adjustCustomerBalance } = require('./customerService');
const { normalizePaymentMethod } = require('../utils/paymentMethod');

const PAGE_SIZE = 500;

// ----------------------------------------------------------------------------
// Device registration
// ----------------------------------------------------------------------------

async function registerDevice(tenant, { deviceId, deviceName, platform, replaceExisting = false }, maxDevices) {
    if (!deviceId) {
        const err = new Error('deviceId is required');
        err.code = 'DEVICE_ID_REQUIRED';
        throw err;
    }

    return prisma.$transaction(async (tx) => {
        const existing = await tx.device.findFirst({ where: { shopId: tenant.shopId, deviceId } });
        const needsSlot = !existing?.isActive;

        if (needsSlot) {
            const activeCount = await tx.device.count({ where: { shopId: tenant.shopId, isActive: true } });
            if (activeCount >= maxDevices) {
                if (!replaceExisting || maxDevices < 1) {
                    const err = new Error('Device limit reached for this plan');
                    err.code = 'DEVICE_LIMIT_REACHED';
                    throw err;
                }

                const slotsToFree = activeCount - maxDevices + 1;
                const replaced = await tx.device.findMany({
                    where: { shopId: tenant.shopId, isActive: true, deviceId: { not: deviceId } },
                    select: { id: true },
                    orderBy: [{ lastSeenAt: 'asc' }, { id: 'asc' }],
                    take: slotsToFree,
                });
                if (replaced.length < slotsToFree) {
                    const err = new Error('Device limit reached for this plan');
                    err.code = 'DEVICE_LIMIT_REACHED';
                    throw err;
                }
                await tx.device.updateMany({
                    where: { id: { in: replaced.map(({ id }) => id) }, shopId: tenant.shopId },
                    data: { isActive: false, fcmToken: null },
                });
            }
        }

        return tx.device.upsert({
            where: { shopId_deviceId: { shopId: tenant.shopId, deviceId } },
            update: { deviceName, platform, isActive: true, lastSeenAt: new Date() },
            create: { shopId: tenant.shopId, deviceId, deviceName, platform },
        });
    });
}

// ----------------------------------------------------------------------------
// Incremental pull — server-issued serverTime is the watermark the client
// must persist (never its own clock, to sidestep client/server clock skew).
// ----------------------------------------------------------------------------

async function pullChanges(tenant, sinceIso) {
    // A paginated cursor must include the row ID: timestamps are not unique.
    // Keep one position per table so a busy table cannot skip a quieter one.
    let state;
    try {
        state = sinceIso && sinceIso.startsWith('{') ? JSON.parse(sinceIso) : null;
    } catch (_err) {
        throw new Error('Invalid sync cursor');
    }
    const since = state ? new Date(state.since) : sinceIso ? new Date(sinceIso) : new Date(0);
    const snapshot = state ? new Date(state.snapshot) : new Date();
    if (Number.isNaN(since.getTime()) || Number.isNaN(snapshot.getTime())) {
        throw new Error('Invalid sync cursor');
    }
    const positions = state?.positions || {};
    const specs = [
        ['categories', prisma.category, 'updatedAt'],
        ['products', prisma.product, 'updatedAt'],
        ['bills', prisma.bill, 'updatedAt'],
        ['stockTransactions', prisma.stockTransaction, 'createdAt'],
        ['customers', prisma.customer, 'updatedAt'],
        ['customerPayments', prisma.customerPayment, 'createdAt'],
        ['expenses', prisma.expense, 'updatedAt'],
    ];
    const pages = await Promise.all(specs.map(async ([name, model, field]) => {
        const position = positions[name];
        const after = position ? new Date(position.time) : since;
        if (Number.isNaN(after.getTime())) throw new Error('Invalid sync cursor');
        const where = {
            shopId: tenant.shopId,
            [field]: { lte: snapshot },
            OR: position
                ? [{ [field]: { gt: after } }, { [field]: after, id: { gt: position.id } }]
                : [{ [field]: { gt: since } }],
        };
        const rows = await model.findMany({
            where,
            ...(name === 'bills' ? { include: { items: true } } : {}),
            orderBy: [{ [field]: 'asc' }, { id: 'asc' }],
            take: PAGE_SIZE + 1,
        });
        return [name, field, rows];
    }));
    const result = {};
    const nextPositions = { ...positions };
    let hasMore = false;
    for (const [name, field, rows] of pages) {
        if (rows.length > PAGE_SIZE) hasMore = true;
        result[name] = rows.slice(0, PAGE_SIZE);
        const last = result[name].at(-1);
        if (last) nextPositions[name] = { time: last[field].toISOString(), id: last.id };
    }
    const nextSince = hasMore
        ? JSON.stringify({ since: since.toISOString(), snapshot: snapshot.toISOString(), positions: nextPositions })
        : snapshot.toISOString();

    return {
        serverTime: snapshot.toISOString(),
        nextSince,
        hasMore,
        ...result,
    };
}

// ----------------------------------------------------------------------------
// Push helpers — shared per-operation result shape:
//   { clientId, serverId?, status: 'created'|'updated'|'deleted'|'conflict'|'error', error? }
// ----------------------------------------------------------------------------

async function pushShops(tenant, deviceId, operations) {
    const results = [];
    for (const op of operations || []) {
        try {
            const shopId = Number(op.clientId);
            const existing = await prisma.shop.findFirst({ where: { id: shopId, adminId: tenant.adminId } });
            if (!existing || shopId !== tenant.shopId) throw new Error('Shop not found for this account');
            if (op.operationType === 'DELETE') throw new Error('Shop deletion is not supported by sync');

            const p = op.payload || {};
            const conflict = !!op.baseUpdatedAt && new Date(op.baseUpdatedAt) < existing.updatedAt;
            await prisma.shop.update({
                where: { id: existing.id },
                data: {
                    name: p.name,
                    address: p.address || null,
                    phone: p.phone || null,
                    logo: p.logo || null,
                },
            });
            results.push({ clientId: op.clientId, serverId: existing.id, status: conflict ? 'conflict' : 'updated' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }
    return results;
}

async function pushCategories(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existing = await prisma.category.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });

            if (op.operationType === 'DELETE') {
                if (existing) {
                    await prisma.category.update({
                        where: { id: existing.id, shopId: tenant.shopId },
                        data: { isDeleted: true, deletedAt: new Date(), deviceId },
                    });
                }
                results.push({ clientId: op.clientId, status: 'deleted' });
                continue;
            }

            if (!existing) {
                const created = await prisma.category.create({
                    data: {
                        shopId: tenant.shopId,
                        name: op.payload.name,
                        image: op.payload.image || null,
                        clientId: op.clientId,
                        deviceId,
                    },
                });
                results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
                continue;
            }

            const conflict = !!op.baseUpdatedAt && new Date(op.baseUpdatedAt) < existing.updatedAt;
            const updated = await prisma.category.update({
                where: { id: existing.id, shopId: tenant.shopId },
                data: { name: op.payload.name, image: op.payload.image, deviceId },
            });
            results.push({ clientId: op.clientId, serverId: updated.id, status: conflict ? 'conflict' : 'updated' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

async function pushProducts(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existing = await prisma.product.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });

            if (op.operationType === 'DELETE') {
                if (existing) {
                    await prisma.$transaction(async (tx) => { const product = await tx.product.update({
                        where: { id: existing.id, shopId: tenant.shopId },
                        data: { isDeleted: true, deletedAt: new Date(), deviceId },
                    }); await syncProductBarcodes(tx, product); });
                }
                results.push({ clientId: op.clientId, status: 'deleted' });
                continue;
            }

            const p = op.payload;
            if (p.categoryId != null) {
                const category = await prisma.category.findFirst({ where: { id: Number(p.categoryId), shopId: tenant.shopId, isDeleted: false } });
                if (!category) throw new Error('Category not found for this shop');
            }
            // Only stock counters explicitly present are written — a metadata-only
            // edit (name/price change) must never silently zero out stock that was
            // moved through /sync/push/stock-adjustments in the meantime.
            const data = {
                ...barcodeFields(p, existing || {}),
                shopId: tenant.shopId,
                categoryId: p.categoryId ?? null,
                name: p.name,
                image: p.image ?? null,
                stockType: p.stockType,
                sheetWidthCm: p.sheetWidthCm ?? null,
                sheetHeightCm: p.sheetHeightCm ?? null,
                sheetAreaCm2: p.sheetAreaCm2 ?? null,
                packSize: p.packSize ?? null,
                packPurchasePrice: p.packPurchasePrice ?? null,
                packSalePrice: p.packSalePrice ?? null,
                purchasePrice: p.purchasePrice,
                salePrice: p.salePrice,
                lowStockThreshold: p.lowStockThreshold ?? null,
                clientId: op.clientId,
                deviceId,
            };
            if (p.stockQuantity !== undefined) data.stockQuantity = p.stockQuantity;
            if (p.stockAreaCm2 !== undefined) data.stockAreaCm2 = p.stockAreaCm2;
            if (p.stockLengthCm !== undefined) data.stockLengthCm = p.stockLengthCm;
            if (p.stockVolumeMl !== undefined) data.stockVolumeMl = p.stockVolumeMl;
            if (p.stockPacks !== undefined) data.stockPacks = p.stockPacks;
            if (p.stockLooseUnits !== undefined) data.stockLooseUnits = p.stockLooseUnits;

            if (!existing) {
                const created = await prisma.$transaction(async (tx) => { const product = await tx.product.create({ data }); await syncProductBarcodes(tx, product); return product; });
                results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
                continue;
            }

            const conflict = !!op.baseUpdatedAt && new Date(op.baseUpdatedAt) < existing.updatedAt;
            const updated = await prisma.$transaction(async (tx) => { const product = await tx.product.update({ where: { id: existing.id, shopId: tenant.shopId }, data }); await syncProductBarcodes(tx, product); return product; });
            results.push({ clientId: op.clientId, serverId: updated.id, status: conflict ? 'conflict' : 'updated' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

async function pushStockAdjustments(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existingLog = await prisma.stockTransaction.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });
            if (existingLog) {
                results.push({ clientId: op.clientId, serverId: existingLog.id, status: 'created' });
                continue;
            }

            const p = op.payload;
            const product = await prisma.product.findFirst({ where: { id: parseInt(p.productId), shopId: tenant.shopId } });
            if (!product) {
                results.push({ clientId: op.clientId, status: 'error', error: 'Product not found for this shop' });
                continue;
            }

            const result = await prisma.$transaction(async (tx) => {
                const quantity = parseFloat(p.quantity) || 0;
                const type = p.type; // "IN" | "OUT" | "PACK_BREAK"

                // The device pushed its final product counters first. This
                // operation records the audit entry only; applying the delta
                // here would count the same stock movement twice.

                return tx.stockTransaction.create({
                    data: {
                        shopId: tenant.shopId,
                        productId: product.id,
                        type,
                        quantity,
                        price: p.price ?? null,
                        description: p.description || 'Synced from device',
                        clientId: op.clientId,
                        deviceId,
                    },
                });
            });

            results.push({ clientId: op.clientId, serverId: result.id, status: 'created' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

async function pushBills(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existing = await prisma.bill.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });
            if (existing) {
                // Idempotent replay — this exact offline bill was already synced.
                results.push({ clientId: op.clientId, serverId: existing.id, status: 'created' });
                continue;
            }

            const b = op.payload;
            const created = await prisma.$transaction(async (tx) => {
                const customerId = b.customerId ? parseInt(b.customerId) : null;
                const remainingDue = parseFloat(b.remainingDue) || 0;
                if (customerId) {
                    const customer = await tx.customer.findFirst({ where: { id: customerId, shopId: tenant.shopId, isDeleted: false } });
                    if (!customer) throw new Error('Customer not found for this shop');
                }

                const bill = await tx.bill.create({
                    data: {
                        shopId: tenant.shopId,
                        customerId,
                        ...(b.receiptSnapshot ? { receiptSnapshot: receiptSnapshot(b.receiptSnapshot) } : {}),
                        customerName: b.customerName,
                        customerPhone: b.customerPhone || null,
                        subtotal: parseFloat(b.subtotal) || 0,
                        discount: parseFloat(b.discount) || 0,
                        totalAmount: parseFloat(b.totalAmount) || 0,
                        totalReceived: parseFloat(b.totalReceived) || 0,
                        changeDue: parseFloat(b.changeDue) || 0,
                        remainingDue,
                        paymentMethod: normalizePaymentMethod(b.paymentMethod),
                        status: b.status || 'PENDING',
                        clientId: op.clientId,
                        deviceId,
                    },
                });

                // Khata sale synced from an offline device — same balance
                // bookkeeping as the online POST /billing/create path.
                if (customerId && remainingDue > 0) {
                    await adjustCustomerBalance(tx, customerId, remainingDue);
                }

                for (const item of b.items || []) {
                    const productId = parseInt(item.productId);
                    const product = await tx.product.findFirst({ where: { id: productId, shopId: tenant.shopId } });
                    if (!product) throw new Error(`Product ${productId} not found for this shop`);

                    await tx.billItem.create({
                        data: {
                            billId: bill.id,
                            productId,
                            productName: item.productName || product.name,
                            stockType: item.stockType,
                            quantity: item.quantity ?? null,
                            packQuantity: item.packQuantity ?? null,
                            looseQuantity: item.looseQuantity ?? null,
                            unit: item.unit ?? null,
                            width: item.width ?? null,
                            height: item.height ?? null,
                            unitArea: item.unitArea ?? null,
                            totalArea: item.totalArea ?? null,
                            lengthCm: item.lengthCm ?? null,
                            volumeMl: item.volumeMl ?? null,
                            pricePerUnit: parseFloat(item.pricePerUnit) || 0,
                            total: parseFloat(item.total) || 0,
                        },
                    });

                    // Product counters were already synchronized by
                    // pushProducts. This bill supplies its ledger entry only.
                    const quantityForLog = item.stockType === 'AREA'
                        ? (product.sheetAreaCm2 ? (parseFloat(item.totalArea) || 0) / product.sheetAreaCm2 : parseFloat(item.quantity) || 0)
                        : item.stockType === 'LENGTH'
                            ? parseFloat(item.lengthCm) || 0
                            : item.stockType === 'PACK'
                                ? (parseFloat(item.packQuantity) || 0) * (product.packSize || 1) + (parseFloat(item.looseQuantity) || 0)
                                : item.stockType === 'LIQUID'
                                    ? parseFloat(item.volumeMl) || 0
                                : parseFloat(item.quantity) || 0;

                    await tx.stockTransaction.create({
                        data: {
                            shopId: tenant.shopId,
                            productId,
                            type: 'OUT',
                            quantity: quantityForLog,
                            price: item.pricePerUnit,
                            description: `Sold in Bill #${bill.id} (Synced)`,
                            clientId: item.stockTransactionClientId || null,
                            deviceId,
                        },
                    });
                }

                return bill;
            });

            results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

async function pushCustomers(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existing = await prisma.customer.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });

            if (op.operationType === 'DELETE') {
                if (existing) {
                    await prisma.customer.update({
                        where: { id: existing.id, shopId: tenant.shopId },
                        data: { isDeleted: true, deletedAt: new Date(), deviceId },
                    });
                }
                results.push({ clientId: op.clientId, status: 'deleted' });
                continue;
            }

            if (!existing) {
                const created = await prisma.customer.create({
                    data: {
                        shopId: tenant.shopId,
                        name: op.payload.name,
                        phone: op.payload.phone || null,
                        clientId: op.clientId,
                        deviceId,
                    },
                });
                results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
                continue;
            }

            const conflict = !!op.baseUpdatedAt && new Date(op.baseUpdatedAt) < existing.updatedAt;
            const updated = await prisma.customer.update({
                where: { id: existing.id, shopId: tenant.shopId },
                data: { name: op.payload.name, phone: op.payload.phone, deviceId },
            });
            results.push({ clientId: op.clientId, serverId: updated.id, status: conflict ? 'conflict' : 'updated' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

// Append-only, like pushStockAdjustments — a khata payment made offline is
// its own ledger row, replayed idempotently by clientId, never an update.
async function pushCustomerPayments(tenant, deviceId, operations) {
    const results = [];

    for (const op of operations || []) {
        try {
            const existing = await prisma.customerPayment.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });
            if (existing) {
                results.push({ clientId: op.clientId, serverId: existing.id, status: 'created' });
                continue;
            }

            const p = op.payload;
            const customerId = parseInt(p.customerId);
            const customer = await prisma.customer.findFirst({ where: { id: customerId, shopId: tenant.shopId } });
            if (!customer) {
                results.push({ clientId: op.clientId, status: 'error', error: 'Customer not found for this shop' });
                continue;
            }

            const amount = parseFloat(p.amount) || 0;
            const created = await prisma.$transaction(async (tx) => {
                const payment = await tx.customerPayment.create({
                    data: {
                        shopId: tenant.shopId,
                        customerId,
                        amount,
                        note: p.note || null,
                        clientId: op.clientId,
                        deviceId,
                    },
                });
                await adjustCustomerBalance(tx, customerId, -amount);
                return payment;
            });

            results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
        } catch (err) {
            results.push({ clientId: op.clientId, status: 'error', error: err.message });
        }
    }

    return results;
}

async function pushExpenses(tenant, deviceId, operations) {
    const results = [];
    const allowedCategories = new Set(['RENT', 'UTILITIES', 'SALARY', 'TRANSPORT', 'OTHER']);
    for (const op of operations || []) {
        try {
            if (!op.clientId) throw new Error('clientId is required');
            const existing = await prisma.expense.findFirst({ where: { shopId: tenant.shopId, clientId: op.clientId } });
            if (op.operationType === 'DELETE') {
                if (existing && !existing.isDeleted) {
                    await prisma.expense.update({ where: { id: existing.id }, data: { isDeleted: true, deletedAt: new Date(), deviceId } });
                }
                results.push({ clientId: op.clientId, serverId: existing?.id, status: 'deleted' });
                continue;
            }
            const payload = op.payload || {};
            const amount = Number(payload.amount);
            const occurredAt = new Date(payload.occurredAt);
            if (!allowedCategories.has(payload.category) || !Number.isFinite(amount) || amount <= 0 || Number.isNaN(occurredAt.getTime())) {
                throw new Error('Invalid expense data');
            }
            const data = {
                shopId: tenant.shopId,
                category: payload.category,
                amount,
                note: payload.note || null,
                occurredAt,
                deviceId,
            };
            if (!existing) {
                const created = await prisma.expense.create({ data: { ...data, clientId: op.clientId } });
                results.push({ clientId: op.clientId, serverId: created.id, status: 'created' });
                continue;
            }
            const conflict = !!op.baseUpdatedAt && new Date(op.baseUpdatedAt) < existing.updatedAt;
            const updated = await prisma.expense.update({ where: { id: existing.id }, data });
            results.push({ clientId: op.clientId, serverId: updated.id, status: conflict ? 'conflict' : 'updated' });
        } catch (error) {
            results.push({ clientId: op.clientId, status: 'error', error: error.message });
        }
    }
    return results;
}

// ----------------------------------------------------------------------------
// Status
// ----------------------------------------------------------------------------

async function getSyncStatus(tenant, entitlement) {
    const activeDeviceCount = await prisma.device.count({ where: { shopId: tenant.shopId, isActive: true } });
    return {
        cloudEnabled: entitlement.cloudEnabled,
        maxDevices: entitlement.maxDevices,
        activeDeviceCount,
        tier: entitlement.tier,
        serverTime: new Date().toISOString(),
    };
}

module.exports = {
    registerDevice,
    pullChanges,
    pushShops,
    pushCategories,
    pushProducts,
    pushStockAdjustments,
    pushBills,
    pushCustomers,
    pushCustomerPayments,
    pushExpenses,
    getSyncStatus,
};
