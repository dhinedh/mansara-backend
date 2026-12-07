const dns = require('dns');
try { dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']); } catch (e) {}

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const { DEFAULT_PODI_OFFERS, activateLimitedOfferForProduct } = require('../utils/limitedOfferService');

async function activateOffers() {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('✅ Connected to MongoDB');

    for (const target of DEFAULT_PODI_OFFERS) {
        const product = await activateLimitedOfferForProduct(
            target.slug,
            target.offerPrice,
            target.maxSales,
            target.deliveryNote || ''
        );
        if (!product) {
            console.warn(`⚠️ Product not found for slug: ${target.slug}`);
            continue;
        }
        console.log(`✅ Activated ₹${target.offerPrice} offer (cap: ${target.maxSales} sales) on "${product.name}" (${target.slug})`);
    }

    await mongoose.disconnect();
    console.log('🎉 All limited-sales ₹1 offers activated successfully!');
}

activateOffers().catch(err => {
    console.error('❌ Failed to activate offers:', err);
    process.exit(1);
});
