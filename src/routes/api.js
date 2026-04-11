import express from 'express';
import { MongoClient } from 'mongodb';
import { DB_CONFIG } from '../../public/js/config.js';
import dotenv from 'dotenv';
import https from 'https';


dotenv.config();

const router = express.Router();

// We have a bunch of YouTube API keys to avoid hitting our daily limits.
// This section handles automatically switching to a fresh key when one has been used too much.
const keyUsageTracking = {
    youtube: {
        currentKeyIndex: 0,
        quotaResets: new Map(),
        usageCount: new Map(),
    }
};

// Extract keys dynamically to avoid code duplication and pick up environment changes if needed
const getYoutubeApiKeys = () => [
    process.env.YOUTUBE_API_KEY_1,
    process.env.YOUTUBE_API_KEY_2,
    process.env.YOUTUBE_API_KEY_3,
    process.env.YOUTUBE_API_KEY_4,
    process.env.YOUTUBE_API_KEY_5
].filter(Boolean);

function initializeKeyTracking() {
    const youtubeApiKeys = getYoutubeApiKeys();

    youtubeApiKeys.forEach((key, index) => {
        keyUsageTracking.youtube.quotaResets.set(index, new Date());
        keyUsageTracking.youtube.usageCount.set(index, 0);
    });
}

function rotateYoutubeKey() {
    const youtubeApiKeys = getYoutubeApiKeys();

    keyUsageTracking.youtube.currentKeyIndex = 
        (keyUsageTracking.youtube.currentKeyIndex + 1) % youtubeApiKeys.length;
    
    const lastReset = keyUsageTracking.youtube.quotaResets.get(keyUsageTracking.youtube.currentKeyIndex);
    const now = new Date();
    if (lastReset && (now - lastReset) >= 24 * 60 * 60 * 1000) {
        keyUsageTracking.youtube.usageCount.set(keyUsageTracking.youtube.currentKeyIndex, 0);
        keyUsageTracking.youtube.quotaResets.set(keyUsageTracking.youtube.currentKeyIndex, now);
    }

    return youtubeApiKeys[keyUsageTracking.youtube.currentKeyIndex];
}

initializeKeyTracking();

let client;
let db;
let connectionPromise = null;

async function connectToDatabase() {
    if (connectionPromise) {
        return connectionPromise;
    }

    if (!process.env.MONGODB_URI) {
        throw new Error('FATAL ERROR: MONGODB_URI is not set in environment variables');
    }

    connectionPromise = (async () => {
        try {
            client = new MongoClient(process.env.MONGODB_URI, {
                serverSelectionTimeoutMS: 5000,
                socketTimeoutMS: 45000,
                maxPoolSize: 10, // Optimize for serverless/high-concurrency limits
            });
            
            await client.connect();
            db = client.db(DB_CONFIG.dbName);
            
            // Ensure performance by creating an index on the cache 'key' to prevent $COLLSCAN 
            // operations that will grind the system to a halt as the cache grows.
            const collections = Object.values(DB_CONFIG.collections);
            await Promise.all(collections.map(col => 
                db.collection(col).createIndex({ key: 1 }, { background: true })
            ));
            
            // Test the connection
            await db.command({ ping: 1 });
            console.log('Successfully connected to MongoDB and database is ready.');
            return db;
        } catch (error) {
            console.error('Failed to connect to MongoDB:', error);
            client = null;
            db = null;
            connectionPromise = null; // Clear promise on failure to allow retries
            throw error;
        }
    })();

    return connectionPromise;
}

// Ensure database connection
async function ensureConnection() {
    if (!db) {
        await connectToDatabase();
    }
    // Removed ping check: MongoDB Node Driver natively handles connection lost/reconnect 
    // seamlessly via connection pooling. Pinging on every request creates unnecessary latency.
}

// Connect to the DB when the server starts
connectToDatabase().catch(error => {
    console.error('Initial database connection failed:', error);
});

// This is a helper that runs before our cache-related routes.
// It figures out which database collection to use based on the request
// and makes sure we're connected to the database.
const cacheMiddleware = async (req, res, next) => {
    try {
        await ensureConnection();
        
        const collectionName = req.body.collection;
        
        if (!collectionName || !DB_CONFIG.collections[collectionName]) {
            return res.status(400).json({ error: `Invalid or missing collection name: '${collectionName}'` });
        }

        req.dbCollection = db.collection(DB_CONFIG.collections[collectionName]);
        next();
    } catch (error) {
        console.error('[API] Critical error in cache middleware:', error);
        res.status(500).json({ error: 'Database connection error. Please try again.' });
    }
};

const getCacheMiddleware = async (req, res, next) => {
    try {
        await ensureConnection();
        
        const collectionName = req.query.collection || req.body.collection;
        
        if (!collectionName || !DB_CONFIG.collections[collectionName]) {
            return res.status(400).json({ error: `Invalid or missing collection name: '${collectionName}'` });
        }

        req.dbCollection = db.collection(DB_CONFIG.collections[collectionName]);
        next();
    } catch (error) {
        console.error('[API] Critical error in get-cache middleware:', error);
        res.status(500).json({ error: 'Database connection error. Please try again.' });
    }
};

// These routes are for basic cache operations: getting and saving items.
// We use the cache to avoid making the same API calls over and over again.
router.get('/cache', getCacheMiddleware, async (req, res) => {
    try {
        console.log('[API] Get cache request:', req.query);
        const { key } = req.query;
        if (!key) {
            console.error('[API] No key provided');
            return res.status(400).json({ error: 'Key is required' });
        }

        const data = await req.dbCollection.findOne({ key });
        console.log('[API] Found data:', data ? 'yes' : 'no');

        if (!data) {
            return res.status(404).json({ error: 'Cache not found' });
        }

        // Cache expiration check removed so data is permanent

        res.json({ data });
    } catch (error) {
        console.error('[API] Get cache error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// This is just like the GET route above, but uses POST. This is useful
// for when the cache 'key' is very long and might not fit in a URL.
router.post('/cache/get', getCacheMiddleware, async (req, res) => {
    try {
        const { key } = req.body;
        if (!key) {
            return res.status(400).json({ error: 'Key is required' });
        }

        const doc = await req.dbCollection.findOne({ key });

        if (!doc) {
            return res.status(404).json({ error: 'Cache not found' });
        }

        // We only want to return the actual cached data, not the whole document.
        const dataToReturn = {};
        if (doc.videos) dataToReturn.videos = doc.videos;
        if (doc.channelId) dataToReturn.channelId = doc.channelId;
        if (doc.uploadsPlaylistId) dataToReturn.uploadsPlaylistId = doc.uploadsPlaylistId;

        res.json({ data: dataToReturn });
    } catch (error) {
        console.error('[API] POST Get cache error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.post('/cache', cacheMiddleware, async (req, res) => {
    try {
        const { key, data, collection } = req.body;
        
        if (!key || !data || !collection) {
            return res.status(400).json({ error: 'Key, data, and collection are required' });
        }

        // Log the request but sanitize potentially large data
        console.log('[API] Store cache request:', {
            key,
            collection,
            dataSize: data ? JSON.stringify(data).length : 0
        });

        // Make cache logic permanent for DB caching
        const expiresAt = new Date();
        expiresAt.setFullYear(expiresAt.getFullYear() + 100);

        // Prepare the cache document
        const cacheDoc = {
            key,
            collection,
            expiresAt,
            updatedAt: new Date(),
            cacheVersion: '1.0'
        };

        // Add the actual data based on what's provided
        if (data.videos) cacheDoc.videos = data.videos;
        if (data.channelId) cacheDoc.channelId = data.channelId;
        if (data.uploadsPlaylistId) cacheDoc.uploadsPlaylistId = data.uploadsPlaylistId;
        if (data.categories) cacheDoc.categories = data.categories;

        // Attempt to store with retries
        let attempts = 0;
        const maxAttempts = 3;
        
        while (attempts < maxAttempts) {
            try {
                const result = await req.dbCollection.updateOne(
                    { key },
                    { $set: cacheDoc },
                    { upsert: true }
                );

                console.log('[API] Store result:', {
                    matched: result.matchedCount,
                    modified: result.modifiedCount,
                    upserted: result.upsertedCount
                });

                return res.json({ 
                    message: 'Cache stored successfully',
                    expiresAt,
                    operation: result.upsertedCount > 0 ? 'inserted' : 'updated'
                });
            } catch (error) {
                attempts++;
                if (attempts === maxAttempts) {
                    throw error;
                }
                // Wait before retrying
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
    } catch (error) {
        console.error('[API] Store cache error:', error);
        res.status(500).json({ 
            error: 'Failed to store cache',
            details: error.message
        });
    }
});

// A few routes for housekeeping and checking on the cache.
// We can see the overall status, get all items, or clean out old data.
router.get('/cache/all/:collection', async (req, res) => {
    try {
        const { collection } = req.params;
        if (!DB_CONFIG.collections[collection]) {
            return res.status(400).json({ error: 'Invalid collection' });
        }

        const cacheCollection = db.collection(DB_CONFIG.collections[collection]);
        const data = await cacheCollection
            .find({ 
                expiresAt: { $gt: new Date() } 
            })
            .project({ 
                key: 1, 
                updatedAt: 1, 
                expiresAt: 1,
                totalVideos: 1,
                playlistId: 1,
                channelId: 1
            })
            .toArray();

        res.json({ data });
    } catch (error) {
        console.error('Get all cache error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.delete('/cache/expired', async (req, res) => {
    try {
        const collections = Object.values(DB_CONFIG.collections);
        const results = await Promise.all(
            collections.map(async (collectionName) => {
                const collection = db.collection(collectionName);
                const result = await collection.deleteMany({
                    expiresAt: { $lt: new Date() }
                });
                return { collection: collectionName, deleted: result.deletedCount };
            })
        );

        res.json({ 
            message: 'Expired cache cleaned', 
            results,
            timestamp: new Date()
        });
    } catch (error) {
        console.error('Clean cache error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

router.get('/cache/status', async (req, res) => {
    try {
        const collections = Object.values(DB_CONFIG.collections);
        const status = await Promise.all(
            collections.map(async (collectionName) => {
                const collection = db.collection(collectionName);
                const total = await collection.countDocuments();
                const expired = await collection.countDocuments({
                    expiresAt: { $lt: new Date() }
                });
                const active = await collection.countDocuments({
                    expiresAt: { $gt: new Date() }
                });
                return {
                    collection: collectionName,
                    total,
                    expired,
                    active
                };
            })
        );

        res.json({ 
            status,
            timestamp: new Date()
        });
    } catch (error) {
        console.error('Cache status error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// This is the main endpoint our front-end uses to get the API keys it needs.
// It gives out the current YouTube key and automatically rotates to the next one
// if the current one is getting close to its usage limit.
router.get('/config', (req, res) => {
    res.json({ status: 'ok' });
});

// Some extra routes for managing and checking on our API keys.
router.post('/rotate-key', (req, res) => {
    rotateYoutubeKey();
    res.json({
        currentKeyIndex: keyUsageTracking.youtube.currentKeyIndex,
        keyRotated: true
    });
});

router.get('/key-usage', (req, res) => {
    const stats = {
        currentKeyIndex: keyUsageTracking.youtube.currentKeyIndex,
        usage: Array.from(keyUsageTracking.youtube.usageCount.entries()).map(([index, count]) => ({
            keyIndex: index,
            usageCount: count,
            lastReset: keyUsageTracking.youtube.quotaResets.get(index)
        }))
    };
    res.json(stats);
});

// Secure Backend Proxy for YouTube AI
// Hides YouTube API keys from the browser network tab and auto-rotates on quota limits.
router.get('/youtube/*', async (req, res) => {
    // Extract endpoint path (e.g. "channels", "playlistItems", "videos")
    const endpoint = req.params[0];
    const originalUrl = new URL(req.url, `http://${req.headers.host}`);
    const queryParams = originalUrl.searchParams;
    
    // Always strip any client-provided key to enforce our proxy secrets
    queryParams.delete('key');

    let attempts = 0;
    const maxAttempts = getYoutubeApiKeys().length;

    while (attempts < maxAttempts) {
        const currentKey = getYoutubeApiKeys()[keyUsageTracking.youtube.currentKeyIndex];
        queryParams.set('key', currentKey);

        const targetUrl = `https://www.googleapis.com/youtube/v3/${endpoint}?${queryParams.toString()}`;

        try {
            const response = await fetch(targetUrl);
            const data = await response.json();

            if (!response.ok) {
                const isQuotaError = data.error?.message?.includes('quota') || data.error?.errors?.[0]?.reason === 'quotaExceeded';
                if (isQuotaError) {
                    console.log(`[API] YouTube Key ${keyUsageTracking.youtube.currentKeyIndex} hit quota. Auto-rotating...`);
                    rotateYoutubeKey();
                    attempts++;
                    continue; // Immediately loop and retry with active backup key
                }
                
                // If it's a non-quota error, scrub any exposed API keys from the Google payload
                const safeMsg = JSON.stringify(data).replace(/AIza[0-9a-zA-Z-_]{35}/g, '[REDACTED_API_KEY]');
                return res.status(response.status).json(JSON.parse(safeMsg));
            }

            // Target request success
            return res.json(data);

        } catch (err) {
            console.error('[API] Server error during YouTube proxy:', err);
            return res.status(500).json({ error: 'Internal YouTube proxy error' });
        }
    }

    // Exhausted all API keys
    res.status(429).json({ error: { message: 'All backend YouTube API keys have exceeded their daily quota.' } });
});

// A neat little utility to find a YouTube channel's ID from its user-friendly handle (e.g., '@username').
// It works by fetching the channel's page and finding the ID in the HTML source code.
router.get('/resolve-handle', async (req, res) => {
    console.log('[API] Resolving handle:', req.query);
    const { handle } = req.query;
    if (!handle) {
        console.log('[API] No handle provided');
        return res.status(400).json({ error: 'Handle is required' });
    }

    const url = `https://www.youtube.com/@${handle}`;
    console.log('[API] Fetching URL:', url);

    try {
        const request = https.get(url, (response) => {
            console.log('[API] YouTube response status:', response.statusCode);
            
            if (response.statusCode === 404) {
                return res.status(404).json({ error: 'Channel not found' });
            }
            
            if (response.statusCode !== 200) {
                return res.status(response.statusCode).json({ 
                    error: `YouTube returned status ${response.statusCode}` 
                });
            }

            let data = '';
            response.on('data', (chunk) => {
                data += chunk;
            });

            response.on('end', () => {
                console.log('[API] Received full response, searching for channel ID...');
                // Try multiple patterns to find the channel ID
                let channelId = null;
                
                // Pattern 1: Look for canonical URL
                const canonicalMatch = data.match(/"canonicalChannelUrl":"https:\/\/www\.youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})"/);
                if (canonicalMatch && canonicalMatch[1]) {
                    channelId = canonicalMatch[1];
                }
                
                // Pattern 2: Look for browse ID
                if (!channelId) {
                    const browseMatch = data.match(/"browseId":"(UC[a-zA-Z0-9_-]{22})"/);
                    if (browseMatch && browseMatch[1]) {
                        channelId = browseMatch[1];
                    }
                }
                
                // Pattern 3: Look for externalId
                if (!channelId) {
                    const externalMatch = data.match(/"externalId":"(UC[a-zA-Z0-9_-]{22})"/);
                    if (externalMatch && externalMatch[1]) {
                        channelId = externalMatch[1];
                    }
                }

                if (channelId) {
                    console.log('[API] Found channel ID:', channelId);
                    res.json({ channelId });
                } else {
                    console.log('[API] Could not find channel ID in response');
                    res.status(404).json({ error: 'Could not resolve handle' });
                }
            });
        });

        request.setTimeout(10000, () => {
            console.log('[API] Request timed out');
            request.destroy();
            res.status(504).json({ error: 'Request timed out' });
        });

        request.on('error', (err) => {
            console.error('[API] Error fetching channel page:', err);
            res.status(500).json({ error: 'Failed to fetch channel page', details: err.message });
        });
    } catch (err) {
        console.error('[API] Critical error in resolve-handle:', err);
        res.status(500).json({ error: 'Internal server error', details: err.message });
    }
});

// Secure Backend Endpoint for AI Categorization
// Hides the Gemini API Key from the browser's Network Tab
router.post('/embeddings', async (req, res) => {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (!geminiApiKey) {
        return res.status(500).json({ error: 'Gemini API key not configured on server.' });
    }

    const { texts } = req.body; // Array of strings (e.g., ["video title 1", "video title 2"])
    if (!texts || !Array.isArray(texts) || texts.length === 0) {
        return res.status(400).json({ error: 'Missing or invalid "texts" array in request body.' });
    }

    try {
        // Gemini batch embedding requires a specific structure:
        const requests = texts.map(text => ({
            model: "models/gemini-embedding-001",
            content: { parts: [{ text }] }
        }));

          const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents?key=${geminiApiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requests })
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('[API] Gemini Embeddings error:', errorText);
            return res.status(response.status).json({ error: 'Failed to generate embeddings', details: errorText });
        }

        const data = await response.json();
        // Map the responses back into a cleaner array of arrays (the vectors)
        const embeddings = data.embeddings.map(e => e.values);

        res.json({ embeddings });

    } catch (error) {
        console.error('[API] Unexpected error during embedding generation:', error.message);
        res.status(500).json({ error: 'Internal server error during embeddings generation' });
    }
});

router.post('/categorize', async (req, res) => {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    if (!geminiApiKey) {
        return res.status(500).json({ error: 'Gemini API key not configured on server.' });
    }

    const { contents, generationConfig } = req.body;
    if (!contents) {
        return res.status(400).json({ error: 'Missing contents in request body.' });
    }

    try {
        // We use dynamic import for fetch to handle Node environments cleanly if needed,
        // although fetch is global in Node 18+
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents, generationConfig })
        });

        if (!response.ok) {
            // Strip the response of the API keys leaking from Google's end
            const errorText = await response.text();
            const safeErrorText = errorText.replace(/AIza[0-9a-zA-Z-_]{35}/g, '[REDACTED_API_KEY]');
            return res.status(response.status).json({ error: safeErrorText });
        }

        const data = await response.json();
        res.json(data);
    } catch (err) {
        console.error('[API] Error calling Gemini:', err);
        res.status(500).json({ error: 'Internal server error during categorization.' });
    }
});

export default router;