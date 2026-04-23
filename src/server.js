import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import apiRoutes from './routes/api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Debug middleware to log all requests
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});

app.use(cors());

// SECURITY/PERFORMANCE: Reduce global payload limit from 50MB to a standard baseline (1-2MB) 
// to prevent simple Denial of Service (DoS) memory exhaustion attacks.
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ limit: '2mb', extended: true }));

// Override for specific endpoints that genuinely need larger payloads (like caching AI responses)
app.use('/api/cache', express.json({ limit: '10mb' }));

app.use(express.static(path.join(__dirname, '../public')));

// Mount API routes with debug logging
console.log('Mounting API routes...');
app.use('/api', apiRoutes);
console.log('API routes mounted');

app.use((err, req, res, next) => {
    console.error('Error:', err.stack);
    res.status(500).send('Something broke!');
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../public/index.html'));
});

app.get('/health', (req, res) => {
    res.json({ status: 'OK', timestamp: new Date() });
});

// List all registered routes for debugging
console.log('\nRegistered Routes:');
app._router.stack.forEach(middleware => {
    if (middleware.route) {
        // Routes registered directly on the app
        console.log(`${Object.keys(middleware.route.methods)} ${middleware.route.path}`);
    } else if (middleware.name === 'router') {
        // Router middleware
        middleware.handle.stack.forEach(handler => {
            if (handler.route) {
                const path = handler.route.path;
                const methods = Object.keys(handler.route.methods);
                console.log(`${methods} /api${path}`);
            }
        });
    }
});

app.listen(PORT, () => {
    console.log(`\nServer is running on http://localhost:${PORT}`);
}); 
