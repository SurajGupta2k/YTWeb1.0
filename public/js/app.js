import { globalState, clearChannelInfo, setCurrentPage } from './state.js';
import { renderPaginatedView, clearContent, updateLoadingStatus } from './ui/renderer.js';
import { getChannelDetails, getChannelIdByHandle, loadPlaylistData, loadChannelData } from './services/youtube.js';
import { categorizeVideos } from './services/gemini.js';

/**
 * Parses a YouTube playlist URL, channel URL (@handle or /channel/ID), or bare @handle.
 */
function parseYouTubeInput(rawInput) {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;

    if (/^@[A-Za-z0-9_.-]+$/.test(trimmed)) {
        const handle = trimmed.slice(1);
        if (!handle.includes('..')) {
            return { type: 'handle', value: handle };
        }
        return null;
    }

    let parsed;
    try {
        const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
        parsed = new URL(withScheme);
    } catch {
        return null;
    }

    const host = parsed.hostname.toLowerCase();
    const isYouTubeHost = host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
    if (!isYouTubeHost) return null;

    const playlistId = parsed.searchParams.get('list');
    if (playlistId) {
        return { type: 'playlist', value: playlistId };
    }

    const handleMatch = parsed.pathname.match(/^\/@([A-Za-z0-9_.-]+)(?:\/|$)/);
    if (handleMatch && !handleMatch[1].includes('..')) {
        return { type: 'handle', value: handleMatch[1] };
    }

    const channelIdMatch = parsed.pathname.match(/^\/channel\/([A-Za-z0-9_-]{24})(?:\/|$)/);
    if (channelIdMatch) {
        return { type: 'channelId', value: channelIdMatch[1] };
    }

    return null;
}

// This is the main function that kicks things off. It grabs the URL the user
// entered, figures out what kind of link it is (playlist, channel, etc.),
// and then fetches the videos.
export async function loadContent() {
    updateLoadingStatus('Starting...', true);
    clearContent();
    clearChannelInfo();

    const url = document.getElementById('playlist-url').value.trim();

    try {
        if (!url) throw new Error('Please enter a YouTube channel or playlist URL.');

        const target = parseYouTubeInput(url);
        if (!target) {
            throw new Error('Please enter a valid YouTube channel URL (e.g., https://youtube.com/@username) or playlist URL.');
        }

        if (target.type === 'playlist') {
            await loadPlaylistData(target.value);
            return;
        }
        if (target.type === 'handle') {
            await getChannelIdByHandle(target.value);
            return;
        }
        if (target.type === 'channelId') {
            await getChannelDetails(target.value);
            return;
        }
    } catch (error) {
        console.error('Error loading content:', error);
        alert(error.message || 'An unexpected error occurred.');
        updateLoadingStatus(null);
    }
}

// Once a channel is loaded, this handles switching between viewing
// regular videos and live streams.
export async function handleChannelContentTypes(type) {
    try {
        await loadChannelData(type);
    } catch (error) {
        console.error(`Error loading channel ${type}:`, error);
        alert(error.message || `Failed to load channel ${type}.`);
        updateLoadingStatus(null);
    }
}

function updateSortButtonStates() {
    const oldNewBtn = document.getElementById('sort-old-new');
    const newOldBtn = document.getElementById('sort-new-old');
    const viewsBtn = document.getElementById('sort-views');
    if (!oldNewBtn || !newOldBtn || !viewsBtn) return;

    const sort = globalState.currentSort;
    oldNewBtn.classList.toggle('active', sort === 'date_asc');
    newOldBtn.classList.toggle('active', sort === 'date_desc');
    viewsBtn.classList.toggle('active', sort === 'views_desc' || sort === 'views_asc');

    if (sort === 'views_desc') {
        viewsBtn.textContent = 'By Views ↓';
    } else if (sort === 'views_asc') {
        viewsBtn.textContent = 'By Views ↑';
    } else {
        viewsBtn.textContent = 'By Views';
    }
}

// This is our workhorse for updating the view. It takes the full list of videos
// and applies any active sorting or search filters before displaying them.
export function applySortAndRender() {
    let filteredVideos = [...globalState.masterVideoList];

    // 1. Filter by search term
    if (globalState.currentSearchTerm) {
        const searchTerm = globalState.currentSearchTerm.toLowerCase();
        filteredVideos = filteredVideos.filter(video =>
            (video.title || '').toLowerCase().includes(searchTerm)
        );
    }

    // 2. Filter by date range
    if (globalState.currentStartDate) {
        const startDate = new Date(globalState.currentStartDate);
        // Set to the beginning of the day
        startDate.setHours(0, 0, 0, 0); 
        filteredVideos = filteredVideos.filter(video => {
            const videoDate = new Date(video.publishedAt);
            return videoDate >= startDate;
        });
    }
    if (globalState.currentEndDate) {
        const endDate = new Date(globalState.currentEndDate);
        // Set to the end of the day to include all videos on that day
        endDate.setHours(23, 59, 59, 999); 
        filteredVideos = filteredVideos.filter(video => {
            const videoDate = new Date(video.publishedAt);
            return videoDate <= endDate;
        });
    }

    // 3. Apply sorting
    switch (globalState.currentSort) {
        case 'date_asc':
            filteredVideos.sort((a, b) => new Date(a.publishedAt) - new Date(b.publishedAt));
            break;
        case 'date_desc':
            filteredVideos.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
            break;
        case 'views_desc':
            filteredVideos.sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0));
            break;
        case 'views_asc':
            filteredVideos.sort((a, b) => (a.viewCount || 0) - (b.viewCount || 0));
            break;
    }

    globalState.videos = filteredVideos;
    updateSortButtonStates();
    renderPaginatedView();
}

// New function to handle date filtering from the UI
export function filterAndDisplayByDate(clear = false) {
    if (clear) {
        globalState.currentStartDate = null;
        globalState.currentEndDate = null;
        document.getElementById('start-date').value = '';
        document.getElementById('end-date').value = '';
    } else {
        const startDate = document.getElementById('start-date').value;
        const endDate = document.getElementById('end-date').value;
        
        if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
            alert('Start date cannot be after the end date.');
            return;
        }

        globalState.currentStartDate = startDate || null;
        globalState.currentEndDate = endDate || null;
    }
    setCurrentPage(1);
    applySortAndRender();
}

// When the user picks a new way to sort the videos, this function gets called.
export function sortVideos(sortBy) {
    if (globalState.masterVideoList.length === 0) return;
    globalState.currentSort = sortBy;
    setCurrentPage(1);
    applySortAndRender();
}

// Toggles the view-count sorting between high-to-low and low-to-high.
export function toggleViewsSort() {
    if (globalState.currentSort === 'views_desc') {
        sortVideos('views_asc');
    } else {
        sortVideos('views_desc');
    }
}

// This runs whenever the user types something in the search bar.
export function searchAndDisplayVideos() {
    globalState.currentSearchTerm = document.getElementById('search-input').value.trim();
    setCurrentPage(1);
    applySortAndRender();
}

// This function starts the magic AI categorization process.
export function categorizeAndDisplayVideos() {
    categorizeVideos();
}

// Event listeners are now handled in events.js