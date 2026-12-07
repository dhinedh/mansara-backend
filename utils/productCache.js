// Shared in-memory product cache with immediate invalidation support

const cache = new Map();

/**
 * Cache middleware for product GET routes.
 * Respects `?_t=` cache-busting query param and `res.locals.noBrowserCache`
 * (used when limited-sales offers are active so browsers do not serve stale prices).
 */
const cacheMiddleware = (duration = 600000) => {
    return (req, res, next) => {
        if (req.method !== 'GET') return next();

        const key = req.originalUrl;
        const cached = cache.get(key);

        if (req.query._t) {
            console.log(`[CACHE BYPASS] ${key}`);
        } else if (cached && Date.now() - cached.timestamp < duration) {
            console.log(`[CACHE HIT] ${key}`);
            if (cached.noBrowserCache) {
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            } else {
                res.setHeader('Cache-Control', `public, max-age=${Math.floor(duration / 1000)}`);
            }
            return res.json(cached.data);
        }

        console.log(`[CACHE MISS] ${key}`);
        const originalJson = res.json.bind(res);
        res.json = (data) => {
            const noBrowserCache = Boolean(res.locals?.noBrowserCache);
            cache.set(key, { data, timestamp: Date.now(), noBrowserCache });

            if (cache.size > 100) {
                const firstKey = cache.keys().next().value;
                cache.delete(firstKey);
            }

            if (noBrowserCache) {
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            } else {
                res.setHeader('Cache-Control', `public, max-age=${Math.floor(duration / 1000)}`);
            }
            return originalJson(data);
        };
        next();
    };
};

/**
 * Synchronously clear all cached `/api/products` responses so price changes take effect immediately.
 */
const clearProductCache = () => {
    let cleared = 0;
    for (const key of cache.keys()) {
        if (key.includes('/api/products')) {
            cache.delete(key);
            cleared++;
        }
    }
    console.log(`[CACHE] Cleared ${cleared} product cache entries`);
};

module.exports = {
    cacheMiddleware,
    clearProductCache
};
