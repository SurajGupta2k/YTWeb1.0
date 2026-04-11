import {
    loadContent,
    handleChannelContentTypes,
    sortVideos,
    searchAndDisplayVideos,
    categorizeAndDisplayVideos,
    filterAndDisplayByDate,
    toggleViewsSort
} from './app.js';
import { globalState } from './state.js';
import { showToast } from './ui/renderer.js';

// This is where we hook up all the buttons and inputs to make the page interactive.
export function setupEventListeners() {
    // This handles the main "Load" button and pressing Enter in the URL bar.
    document.getElementById('load-content').addEventListener('click', loadContent);
    
    document.getElementById('playlist-url').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') loadContent();
    });

    // These buttons appear after a channel is loaded, letting you pick between videos or streams.
    document.getElementById('load-videos').addEventListener('click', () => handleChannelContentTypes('videos'));
    document.getElementById('load-streams').addEventListener('click', () => handleChannelContentTypes('streams'));

    // Hooking up all the sorting options.
    document.getElementById('sort-old-new').addEventListener('click', () => sortVideos('date_asc'));
    document.getElementById('sort-new-old').addEventListener('click', () => sortVideos('date_desc'));
    document.getElementById('sort-views').addEventListener('click', toggleViewsSort);
    
    // Making the search bar work, both on click and with the Enter key.
    document.getElementById('search-video').addEventListener('click', () => searchAndDisplayVideos(false));
    document.getElementById('search-input').addEventListener('keypress', (e) => {
        if (e.key === 'Enter') searchAndDisplayVideos(false);
    });

    document.getElementById('toggle-smart-search').addEventListener('click', (e) => {
        searchAndDisplayVideos(true);
    });

    // Wire up the date filter buttons
    document.getElementById('filter-by-date').addEventListener('click', () => filterAndDisplayByDate());
    document.getElementById('clear-date-filter').addEventListener('click', () => filterAndDisplayByDate(true));

    // The button that tells the AI to categorize the videos.
    document.getElementById('categorize-videos').addEventListener('click', categorizeAndDisplayVideos);

    // Just a little quality-of-life thing to stop the browser from suggesting old URLs.
    document.getElementById('playlist-url').setAttribute('autocomplete', 'off');
}