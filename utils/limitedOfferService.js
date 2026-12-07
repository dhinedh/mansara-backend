const { Product, Combo } = require('../models/Product');
const Setting = require('../models/Setting');
const { clearProductCache } = require('./productCache');

const PACKET_DELIVERY_NOTE = 'Note: This product will be delivered in a packet, not in a bottle.';

const DEFAULT_PODI_OFFERS = [
    { slug: 'murungai-vital', offerPrice: 1, maxSales: 5, deliveryNote: PACKET_DELIVERY_NOTE },
    { slug: 'kotha-malli-aroma', offerPrice: 1, maxSales: 10, deliveryNote: PACKET_DELIVERY_NOTE },
    { slug: 'home-style-paruppu-podi', offerPrice: 1, maxSales: 10, deliveryNote: PACKET_DELIVERY_NOTE },
    { slug: 'karuveppillai-special', offerPrice: 1, maxSales: 10, deliveryNote: PACKET_DELIVERY_NOTE }
];

/**
 * Activate a silent sales-capped offer on a product while snapshotting its pre-offer prices.
 */
async function activateLimitedOfferForProduct(slug, offerPrice, maxSales, deliveryNote = '') {
    const product = await Product.findOne({ slug });
    if (!product) return null;

    const isAlreadyActive = Boolean(product.limitedOffer?.isActive);
    const previousPrice = isAlreadyActive && product.limitedOffer.previousPrice !== undefined
        ? product.limitedOffer.previousPrice
        : product.price;
    const previousOfferPrice = isAlreadyActive && product.limitedOffer.previousOfferPrice !== undefined
        ? product.limitedOffer.previousOfferPrice
        : (product.offerPrice ?? null);
    const previousIsOffer = isAlreadyActive && product.limitedOffer.previousIsOffer !== undefined
        ? product.limitedOffer.previousIsOffer
        : Boolean(product.isOffer);

    product.offerPrice = offerPrice;
    product.isOffer = true;

    if (Array.isArray(product.variants) && product.variants.length > 0) {
        product.variants = product.variants.map(v => {
            const plain = typeof v.toObject === 'function' ? v.toObject() : { ...v };
            plain.offerPrice = offerPrice;
            return plain;
        });
        product.markModified('variants');
    }

    product.limitedOffer = {
        isActive: true,
        offerPrice,
        maxSales,
        soldCount: 0,
        previousPrice,
        previousOfferPrice,
        previousIsOffer,
        deliveryNote,
        closedAt: undefined
    };

    await product.save();
    return product;
}

/**
 * One-time idempotent campaign bootstrap on server startup.
 * Uses an atomic Setting lock so it executes only once and never re-activates after offers close.
 */
async function ensureDefaultLimitedOffers() {
    const CAMPAIGN_KEY = 'podi_1rs_offer_campaign_v1';
    const existing = await Setting.findOneAndUpdate(
        { key: CAMPAIGN_KEY },
        { $setOnInsert: { key: CAMPAIGN_KEY } },
        { upsert: true, returnDocument: 'before' }
    );

    if (existing) {
        // Backfill deliveryNote ONLY on products whose limitedOffer is still active
        let updatedNotes = 0;
        for (const target of DEFAULT_PODI_OFFERS) {
            if (!target.deliveryNote) continue;
            const res = await Product.updateOne(
                {
                    slug: target.slug,
                    'limitedOffer.isActive': true,
                    $or: [
                        { 'limitedOffer.deliveryNote': { $exists: false } },
                        { 'limitedOffer.deliveryNote': '' }
                    ]
                },
                { $set: { 'limitedOffer.deliveryNote': target.deliveryNote } }
            );
            updatedNotes += res.modifiedCount || 0;
        }
        if (updatedNotes > 0) {
            clearProductCache();
            console.log(`[LIMITED OFFER] Backfilled packet delivery note on ${updatedNotes} active offer product(s)`);
        }
        return { initialized: false, count: 0, updatedNotes };
    }

    let count = 0;
    for (const target of DEFAULT_PODI_OFFERS) {
        const updated = await activateLimitedOfferForProduct(
            target.slug,
            target.offerPrice,
            target.maxSales,
            target.deliveryNote || ''
        );
        if (updated) {
            count++;
            console.log(`[LIMITED OFFER] Activated ₹${target.offerPrice} (cap ${target.maxSales}) on "${updated.name}" (${target.slug})`);
        }
    }

    clearProductCache();
    return { initialized: true, count };
}

/**
 * Resolve authoritative server-side unit price and matched variant for an order/cart line item.
 */
function resolveEffectiveItemPricing(doc, itemWeight, itemPriceHint, isCombo = false) {
    if (isCombo || doc.comboPrice !== undefined) {
        return {
            unitPrice: Number(doc.comboPrice ?? doc.price ?? 0),
            variant: null
        };
    }

    let matchedVariant = null;
    if (Array.isArray(doc.variants) && doc.variants.length > 0) {
        if (itemWeight) {
            matchedVariant = doc.variants.find(v => v.weight === itemWeight) || null;
        }
        if (!matchedVariant && itemPriceHint !== undefined) {
            const hint = Number(itemPriceHint);
            matchedVariant = doc.variants.find(v =>
                Number(v.offerPrice) === hint || Number(v.price) === hint
            ) || null;
        }
        if (!matchedVariant) {
            matchedVariant = doc.variants[0];
        }
    }

    if (matchedVariant) {
        const hasVariantOffer = matchedVariant.offerPrice !== null
            && matchedVariant.offerPrice !== undefined
            && Number(matchedVariant.offerPrice) > 0;
        const hasRootOffer = doc.offerPrice !== null
            && doc.offerPrice !== undefined
            && Number(doc.offerPrice) > 0;

        const unitPrice = hasVariantOffer
            ? Number(matchedVariant.offerPrice)
            : (hasRootOffer ? Number(doc.offerPrice) : Number(matchedVariant.price ?? doc.price ?? 0));

        return { unitPrice, variant: matchedVariant };
    }

    const hasRootOffer = doc.offerPrice !== null
        && doc.offerPrice !== undefined
        && Number(doc.offerPrice) > 0;

    return {
        unitPrice: hasRootOffer ? Number(doc.offerPrice) : Number(doc.price ?? 0),
        variant: null
    };
}

/**
 * Revert a product with an active limitedOffer back to its saved previous price
 * and mark the limitedOffer closed.
 */
async function closeLimitedOffer(productId, ProductModel = Product) {
    const prod = await ProductModel.findById(productId);
    if (!prod || !prod.limitedOffer) return null;

    const prevPrice = prod.limitedOffer.previousPrice !== undefined
        ? Number(prod.limitedOffer.previousPrice)
        : Number(prod.originalPrice || prod.price);
    const prevOfferPrice = prod.limitedOffer.previousOfferPrice !== undefined
        ? prod.limitedOffer.previousOfferPrice
        : null;
    const prevIsOffer = prod.limitedOffer.previousIsOffer !== undefined
        ? Boolean(prod.limitedOffer.previousIsOffer)
        : Boolean(prevOfferPrice && prevOfferPrice < prevPrice);

    const updateDoc = {
        $set: {
            price: prevPrice,
            isOffer: prevIsOffer,
            'limitedOffer.isActive': false,
            'limitedOffer.closedAt': new Date()
        }
    };

    if (prevOfferPrice !== null && prevOfferPrice !== undefined) {
        updateDoc.$set.offerPrice = Number(prevOfferPrice);
    } else {
        updateDoc.$unset = { offerPrice: '' };
    }

    if (Array.isArray(prod.variants) && prod.variants.length > 0) {
        updateDoc.$set.variants = prod.variants.map(v => {
            const plain = typeof v.toObject === 'function' ? v.toObject() : { ...v };
            plain.price = prevPrice;
            if (prevOfferPrice !== null && prevOfferPrice !== undefined) {
                plain.offerPrice = Number(prevOfferPrice);
            } else {
                delete plain.offerPrice;
            }
            return plain;
        });
    }

    const reverted = await ProductModel.findByIdAndUpdate(
        productId,
        updateDoc,
        { new: true }
    );

    clearProductCache();
    console.log(`[LIMITED OFFER] Auto-closed for "${prod.name}" (sold: ${prod.limitedOffer.soldCount}/${prod.limitedOffer.maxSales}), reverted to price=${prevPrice}, offerPrice=${prevOfferPrice}`);
    return reverted;
}

/**
 * Validate cart/order items against live DB stock, authoritative prices, and active limited-offer slots.
 * Never exposes limitedOffer counts or internal thresholds in error messages.
 */
async function validateCartAndPricing(items) {
    if (!Array.isArray(items) || items.length === 0) {
        const err = new Error('No order items');
        err.statusCode = 400;
        throw err;
    }

    const SHIPPING_THRESHOLD = 750;
    const SHIPPING_CHARGE = 50;

    // Aggregate quantities per product to catch duplicate lines exceeding stock or offer quota
    const qtyByProductId = new Map();
    const loadedDocs = new Map();
    const resolvedItems = [];

    for (const item of items) {
        const id = String(item.product || item.id || '');
        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
        const isCombo = item.type === 'combo';
        const Model = isCombo ? Combo : Product;

        let doc = loadedDocs.get(id);
        if (!doc) {
            doc = await Model.findById(id);
            if (!doc) {
                const err = new Error(`Product ${item.name || id} not found`);
                err.statusCode = 404;
                throw err;
            }
            loadedDocs.set(id, doc);
        }

        // Auto-heal if limitedOffer is flagged active yet soldCount already hit maxSales
        if (!isCombo && doc.limitedOffer?.isActive && (doc.limitedOffer.soldCount || 0) >= (doc.limitedOffer.maxSales || 0)) {
            doc = await closeLimitedOffer(doc._id) || doc;
            loadedDocs.set(id, doc);
        }

        const totalQtyForProduct = (qtyByProductId.get(id) || 0) + qty;
        qtyByProductId.set(id, totalQtyForProduct);

        if (doc.stock < totalQtyForProduct) {
            const err = new Error(`Insufficient stock for ${doc.name}`);
            err.statusCode = 400;
            throw err;
        }

        const { unitPrice, variant } = resolveEffectiveItemPricing(doc, item.weight, item.price, isCombo);

        if (variant && variant.stock !== undefined && variant.stock < qty) {
            const err = new Error(`Insufficient stock for ${doc.name} (${variant.weight})`);
            err.statusCode = 400;
            throw err;
        }

        if (!isCombo && doc.limitedOffer?.isActive) {
            const remaining = Math.max(0, (doc.limitedOffer.maxSales || 0) - (doc.limitedOffer.soldCount || 0));
            if (totalQtyForProduct > remaining) {
                const err = new Error(`Pricing for ${doc.name} has updated for the requested quantity. Please review your cart.`);
                err.statusCode = 409;
                err.code = 'PRICE_UPDATED';
                throw err;
            }
        }

        if (item.price !== undefined && Math.abs(Number(item.price) - unitPrice) > 0.01) {
            const err = new Error(`Price for ${doc.name} has updated to ₹${unitPrice}. Please review your cart.`);
            err.statusCode = 409;
            err.code = 'PRICE_UPDATED';
            throw err;
        }

        resolvedItems.push({
            raw: item,
            id,
            qty,
            isCombo,
            doc,
            variant,
            unitPrice
        });
    }

    const dbSubtotal = Math.round(
        resolvedItems.reduce((sum, entry) => sum + (entry.unitPrice * entry.qty), 0) * 100
    ) / 100;
    const shippingCharge = dbSubtotal < SHIPPING_THRESHOLD ? SHIPPING_CHARGE : 0;
    const finalTotal = Math.round((dbSubtotal + shippingCharge) * 100) / 100;

    return {
        resolvedItems,
        dbSubtotal,
        shippingCharge,
        finalTotal
    };
}

/**
 * Roll back stock and limitedOffer.soldCount if a multi-item order fails mid-way.
 */
async function rollbackConsumedItems(consumed) {
    for (const entry of consumed) {
        try {
            const Model = entry.isCombo ? Combo : Product;
            const inc = {
                stock: entry.qty,
                ...(entry.isCombo ? {} : { salesCount: -entry.qty }),
                ...(entry.consumedOffer ? { 'limitedOffer.soldCount': -entry.qty } : {})
            };

            const filter = entry.variantWeight
                ? { _id: entry.id, 'variants.weight': entry.variantWeight }
                : { _id: entry.id };
            if (entry.variantWeight) {
                inc['variants.$.stock'] = entry.qty;
            }

            await Model.updateOne(filter, { $inc: inc });
        } catch (rollbackErr) {
            console.error('[LIMITED OFFER] Rollback failed for', entry.id, rollbackErr.message);
        }
    }
}

/**
 * Atomically validate pricing, deduct stock, increment limitedOffer.soldCount,
 * and close + revert any offer whose soldCount reaches maxSales.
 */
async function consumeInventoryAndLimitedOffers(items) {
    const validation = await validateCartAndPricing(items);
    const consumed = [];
    const updatedProducts = [];

    try {
        for (const entry of validation.resolvedItems) {
            const { id, qty, isCombo, doc, variant } = entry;
            const Model = isCombo ? Combo : Product;
            const hasLimitedOffer = !isCombo && Boolean(doc.limitedOffer?.isActive);

            const filter = {
                _id: id,
                stock: { $gte: qty }
            };
            const inc = {
                stock: -qty
            };

            if (!isCombo) {
                inc.salesCount = qty;
            }

            let variantWeight = null;
            if (variant && variant.weight) {
                variantWeight = variant.weight;
                filter['variants.weight'] = variant.weight;
                filter['variants.stock'] = { $gte: qty };
                inc['variants.$.stock'] = -qty;
            }

            if (hasLimitedOffer) {
                filter['limitedOffer.isActive'] = true;
                filter.$expr = {
                    $lte: [
                        { $add: ['$limitedOffer.soldCount', qty] },
                        '$limitedOffer.maxSales'
                    ]
                };
                inc['limitedOffer.soldCount'] = qty;
            }

            const updated = await Model.findOneAndUpdate(
                filter,
                { $inc: inc },
                { new: true }
            );

            if (!updated) {
                if (hasLimitedOffer) {
                    const latest = await Product.findById(id).select('name limitedOffer stock');
                    if (latest?.limitedOffer?.isActive && (latest.limitedOffer.soldCount || 0) >= (latest.limitedOffer.maxSales || 0)) {
                        await closeLimitedOffer(id);
                    }
                    const err = new Error(`Price for ${doc.name} has updated. Please refresh your cart and try again.`);
                    err.statusCode = 409;
                    err.code = 'PRICE_UPDATED';
                    throw err;
                }
                const err = new Error(`Insufficient stock for ${doc.name}`);
                err.statusCode = 400;
                throw err;
            }

            consumed.push({
                id,
                qty,
                isCombo,
                variantWeight,
                consumedOffer: hasLimitedOffer
            });

            if (hasLimitedOffer && updated.limitedOffer && updated.limitedOffer.soldCount >= updated.limitedOffer.maxSales) {
                await closeLimitedOffer(id);
            }

            updatedProducts.push(updated);
        }
    } catch (err) {
        if (consumed.length > 0) {
            await rollbackConsumedItems(consumed);
        }
        throw err;
    }

    return {
        ...validation,
        updatedProducts
    };
}

module.exports = {
    PACKET_DELIVERY_NOTE,
    DEFAULT_PODI_OFFERS,
    activateLimitedOfferForProduct,
    ensureDefaultLimitedOffers,
    resolveEffectiveItemPricing,
    closeLimitedOffer,
    validateCartAndPricing,
    consumeInventoryAndLimitedOffers,
    rollbackConsumedItems
};
