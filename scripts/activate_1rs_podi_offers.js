const dns = require('dns');
try { dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']); } catch (e) {}

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const { Product } = require('../models/Product');

const OFFER_TARGETS = [
    {
        slug: 'murungai-vital',
        label: 'Moringa Rice Podi Mix',
        offerPrice: 1,
        maxSales: 5
    },
    {
        slug: 'kotha-malli-aroma',
        label: 'Coriander Rice Podi Mix',
        offerPrice: 1,
        maxSales: 10
    },
    {
        slug: 'home-style-paruppu-podi',
        label: 'Home Style Paruppu Podi',
        offerPrice: 1,
        maxSales: 10
    },
    {
        slug: 'karuveppillai-special',
        label: 'Curry Leaves Rice Podi Mix',
        offerPrice: 1,
        maxSales: 10
    }
];

async function activateOffers() {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('✅ Connected to MongoDB');

    for (const target of OFFER_TARGETS) {
        const product = await Product.findOne({ slug: target.slug });
        if (!product) {
            console.warn(`⚠️ Product not found for slug: ${target.slug}`);
            continue;
        }

        // Preserve original pre-promo prices if not already snapshotted from an active offer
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

        product.offerPrice = target.offerPrice;
        product.isOffer = true;

        if (Array.isArray(product.variants) && product.variants.length > 0) {
            product.variants = product.variants.map(v => {
                const plain = typeof v.toObject === 'function' ? v.toObject() : { ...v };
                plain.offerPrice = target.offerPrice;
                return plain;
            });
            product.markModified('variants');
        }

        product.limitedOffer = {
            isActive: true,
            offerPrice: target.offerPrice,
            maxSales: target.maxSales,
            soldCount: 0,
            previousPrice,
            previousOfferPrice,
            previousIsOffer,
            closedAt: undefined
        };

        await product.save();
        console.log(`✅ Activated ₹${target.offerPrice} offer (cap: ${target.maxSales} sales) on "${product.name}" (${target.slug}) | Previous price saved: price=${previousPrice}, offerPrice=${previousOfferPrice}`);
    }

    await mongoose.disconnect();
    console.log('🎉 All limited-sales ₹1 offers activated successfully!');
}

activateOffers().catch(err => {
    console.error('❌ Failed to activate offers:', err);
    process.exit(1);
});
