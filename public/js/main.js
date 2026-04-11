import { initConfig } from './config.js';
import { setupEventListeners } from './events.js';
import { showToast } from './ui/renderer.js';
import { sanitizeLog } from './utils.js';

document.addEventListener('DOMContentLoaded', async () => {
    try {
        await initConfig();
        setupEventListeners();
        console.log('Application initialized successfully.');
    } catch (error) {
        const safeError = sanitizeLog(error.message);
        console.error('Failed to initialize the application:', safeError);
        showToast(`Failed to initialize the application: ${safeError}. Please try refreshing the page.`, 'error');
    }
}); 