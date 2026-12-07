const assert = require('assert');
const mongoose = require('mongoose');
const { Product } = require('../models/Product');
const Setting = require('../models/Setting');
const {
    validateCartAndPricing,
    consumeInventoryAndLimitedOffers,
    ensureDefaultLimitedOffers
} = require('../utils/limitedOfferService');

const TEST_DB_URI = 'mongodb://127.0.0.1:27017/mansara_limited_offer_test';

async function runTests() {
    mongoose.set('sanitizeFilter', true);
    await mongoose.connect(TEST_DB_URI);
    await Product.deleteMany({});

    const catId = new mongoose.Types.ObjectId();

    const moringa = await Product.create({
        name: 'Rice Mix - Murungai Vital',
        slug: 'murungai-vital',
        description: 'Test product',
        price: 75,
        offerPrice: 1,
        originalPrice: 75,
        category: catId,
        image: '/products/rice-mix-murungai-normal.jpg',
        stock: 50,
        weight: '100g',
        isOffer: true,
        variants: [{
            weight: '100g',
            price: 75,
            offerPrice: 1,
            originalPrice: 75,
            stock: 50
        }],
        limitedOffer: {
            isActive: true,
            offerPrice: 1,
            maxSales: 5,
            soldCount: 0,
            previousPrice: 75,
            previousOfferPrice: 70,
            previousIsOffer: true
        }
    });

    const coriander = await Product.create({
        name: 'Rice Mix - Kothamalli Aroma',
        slug: 'kotha-malli-aroma',
        description: 'Test product',
        price: 75,
        offerPrice: 1,
        originalPrice: 75,
        category: catId,
        image: '/products/rice-mix-kothamalli-normal.jpg',
        stock: 50,
        weight: '100g',
        isOffer: true,
        variants: [{
            weight: '100g',
            price: 75,
            offerPrice: 1,
            originalPrice: 75,
            stock: 50
        }],
        limitedOffer: {
            isActive: true,
            offerPrice: 1,
            maxSales: 10,
            soldCount: 0,
            previousPrice: 75,
            previousOfferPrice: 70,
            previousIsOffer: true
        }
    });

    // Test 1: Public projection excludes limitedOffer
    const publicMoringa = await Product.findById(moringa._id)
        .select('name slug price offerPrice originalPrice isOffer variants')
        .lean();
    assert.strictEqual(publicMoringa.limitedOffer, undefined, 'limitedOffer must not be exposed in public projection');

    // Test 2: Buying 6 Moringa at ₹1 in a single order must fail cleanly
    let rejectedOverCap = false;
    try {
        await validateCartAndPricing([{
            product: moringa._id.toString(),
            name: moringa.name,
            quantity: 6,
            price: 1,
            weight: '100g'
        }]);
    } catch (e) {
        rejectedOverCap = e.statusCode === 409 && e.code === 'PRICE_UPDATED';
    }
    assert.strictEqual(rejectedOverCap, true, 'Requesting qty > maxSales must fail with 409 PRICE_UPDATED');

    // Test 3: Sales 1..5 at ₹1 succeed, and on sale 5 it auto-reverts to ₹70 (price: 75)
    for (let i = 1; i <= 5; i++) {
        const res = await consumeInventoryAndLimitedOffers([{
            product: moringa._id.toString(),
            name: moringa.name,
            quantity: 1,
            price: 1,
            weight: '100g'
        }]);
        assert.strictEqual(res.dbSubtotal, 1, `Sale #${i} should be ₹1`);
    }

    const after5 = await Product.findById(moringa._id).lean();
    assert.strictEqual(after5.limitedOffer.isActive, false, 'Moringa offer should close after 5 sales');
    assert.strictEqual(after5.limitedOffer.soldCount, 5, 'Moringa soldCount should be 5');
    assert.strictEqual(after5.price, 75, 'Moringa price should revert to 75');
    assert.strictEqual(after5.offerPrice, 70, 'Moringa offerPrice should revert to 70');
    assert.strictEqual(after5.variants[0].offerPrice, 70, 'Moringa variant offerPrice should revert to 70');
    assert.strictEqual(after5.stock, 45, 'Moringa stock should decrement to 45');
    assert.strictEqual(after5.salesCount, 5, 'Moringa salesCount should increment to 5');

    // Test 4: 6th attempt at stale ₹1 must be rejected with 409 PRICE_UPDATED, while ₹70 succeeds
    let rejectedAfterClose = false;
    try {
        await consumeInventoryAndLimitedOffers([{
            product: moringa._id.toString(),
            name: moringa.name,
            quantity: 1,
            price: 1,
            weight: '100g'
        }]);
    } catch (e) {
        rejectedAfterClose = e.statusCode === 409 && e.code === 'PRICE_UPDATED';
    }
    assert.strictEqual(rejectedAfterClose, true, '6th sale at ₹1 must be rejected');

    const sixthAtNormal = await consumeInventoryAndLimitedOffers([{
        product: moringa._id.toString(),
        name: moringa.name,
        quantity: 1,
        price: 70,
        weight: '100g'
    }]);
    assert.strictEqual(sixthAtNormal.dbSubtotal, 70, '6th sale at ₹70 should succeed');

    // Test 5: Concurrent race for final slot on Coriander (after 9 sold, two buyers race for 10th)
    await consumeInventoryAndLimitedOffers([{
        product: coriander._id.toString(),
        name: coriander.name,
        quantity: 9,
        price: 1,
        weight: '100g'
    }]);
    const raceResults = await Promise.allSettled([
        consumeInventoryAndLimitedOffers([{
            product: coriander._id.toString(),
            name: coriander.name,
            quantity: 1,
            price: 1,
            weight: '100g'
        }]),
        consumeInventoryAndLimitedOffers([{
            product: coriander._id.toString(),
            name: coriander.name,
            quantity: 1,
            price: 1,
            weight: '100g'
        }])
    ]);
    const fulfilledCount = raceResults.filter(r => r.status === 'fulfilled').length;
    const rejectedCount = raceResults.filter(r => r.status === 'rejected').length;
    assert.strictEqual(fulfilledCount, 1, 'Only 1 concurrent buyer can claim the 10th ₹1 slot');
    assert.strictEqual(rejectedCount, 1, 'Second concurrent buyer must be rejected cleanly');

    const corianderAfter = await Product.findById(coriander._id).lean();
    assert.strictEqual(corianderAfter.limitedOffer.isActive, false, 'Coriander offer should close after 10 sales');
    assert.strictEqual(corianderAfter.offerPrice, 70, 'Coriander offerPrice should revert to 70');

    // Test 6: ensureDefaultLimitedOffers initializes once and never re-activates after close
    await Setting.deleteMany({});
    await Product.updateOne({ _id: moringa._id }, { $set: { price: 75, offerPrice: 70, 'variants.0.offerPrice': 70, 'limitedOffer.isActive': false } });
    const firstBoot = await ensureDefaultLimitedOffers();
    assert.strictEqual(firstBoot.initialized, true, 'First boot should initialize campaign');
    const { PACKET_DELIVERY_NOTE } = require('../utils/limitedOfferService');
    const moringaActivated = await Product.findById(moringa._id).lean();
    assert.strictEqual(moringaActivated.offerPrice, 1, 'First boot should set Moringa offerPrice to 1');
    assert.strictEqual(moringaActivated.limitedOffer.maxSales, 5, 'Moringa maxSales should be 5');
    assert.strictEqual(moringaActivated.limitedOffer.deliveryNote, PACKET_DELIVERY_NOTE, 'Active offer should carry packet delivery note');

    // Backfill test: active offer missing deliveryNote gets populated on restart without touching closed offers
    await Product.updateOne({ _id: moringa._id }, { $set: { 'limitedOffer.deliveryNote': '' } });
    const backfillBoot = await ensureDefaultLimitedOffers();
    assert.strictEqual(backfillBoot.updatedNotes, 1, 'Should backfill packet deliveryNote on active offer');
    const moringaBackfilled = await Product.findById(moringa._id).lean();
    assert.strictEqual(moringaBackfilled.limitedOffer.deliveryNote, PACKET_DELIVERY_NOTE, 'Backfilled note should match PACKET_DELIVERY_NOTE');

    // Simulate closing Moringa offer and rebooting
    await Product.updateOne({ _id: moringa._id }, { $set: { price: 75, offerPrice: 70, 'limitedOffer.isActive': false } });
    const secondBoot = await ensureDefaultLimitedOffers();
    assert.strictEqual(secondBoot.initialized, false, 'Second boot must NOT re-initialize campaign');
    assert.strictEqual(secondBoot.updatedNotes, 0, 'Closed offer must not be backfilled');
    const moringaAfterSecondBoot = await Product.findById(moringa._id).lean();
    assert.strictEqual(moringaAfterSecondBoot.offerPrice, 70, 'Second boot must preserve closed/reverted price 70');

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    console.log('✅ ALL LIMITED OFFER TESTS PASSED!');
}

runTests().catch(async (err) => {
    console.error('❌ TEST FAILED:', err);
    try {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    } catch (_) {}
    process.exit(1);
});
