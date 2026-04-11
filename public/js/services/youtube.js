import { globalState, setVideos, setChannelInfo } from '../state.js';
import { renderPaginatedView, showChannelOptions, updateLoadingStatus, showToast } from '../ui/renderer.js';
import { getCachedData, cacheData } from './cache.js';
import { generateEmbeddings } from './gemini.js';
import { normalizeVideoObject, isStreamVideo, sanitizeLog } from '../utils.js';
import { applySortAndRender } from '../app.js';

// Grabs basic channel info using its ID. The most important thing we need
// is the special "uploads" playlist ID, which contains all of the channel's videos.
export async function getChannelDetails(channelId) {
    try {
        // Our proxy backend takes over routing safely
        const channelResponse = await fetch(`/api/youtube/channels?part=contentDetails&id=${channelId}`);
        const channelData = await channelResponse.json();
        
        if (!channelResponse.ok) {
            throw new Error(channelData.error?.message || 'Failed to fetch channel details');
        }

        const channelItem = channelData.items?.[0];
        if (!channelItem?.contentDetails?.relatedPlaylists?.uploads) {
            throw new Error('Channel uploads playlist not found');
        }

        setChannelInfo(channelItem.id, channelItem.contentDetails.relatedPlaylists.uploads);
        showChannelOptions();
    } catch (error) {
        const safeMsg = sanitizeLog(error.message);
        console.error('Error getting channel details:', safeMsg);
        throw new Error(safeMsg || 'Failed to load channel details.');
    }
}

// This is for when a user enters a channel handle like "@MrBeast" instead of the weird ID.
// We first check if we've seen this handle before to save an API call.
// If not, we ask our server to find the real channel ID, then we fetch its details.
export async function getChannelIdByHandle(channelHandle) {
    const cleanHandle = channelHandle.startsWith('@') ? channelHandle.substring(1) : channelHandle;
    const cacheKey = `channel_handle_${cleanHandle}_resolved`;

    const cachedData = await getCachedData(cacheKey, 'channels');
    if (cachedData) {
        console.log('Using cached resolved handle data:', cleanHandle);
        setChannelInfo(cachedData.channelId, cachedData.uploadsPlaylistId);
        showChannelOptions();
        return;
    }

    try {
        const resolveResponse = await fetch(`/api/resolve-handle?handle=${encodeURIComponent(cleanHandle)}`);
        const resolveData = await resolveResponse.json();

        if (!resolveResponse.ok) {
            throw new Error(resolveData.error || `Failed to resolve handle '@${cleanHandle}'.`);
        }
        const { channelId } = resolveData;

        const detailsUrl = `/api/youtube/channels?part=contentDetails&id=${channelId}`;
        const detailsResponse = await fetch(detailsUrl);
        const detailsData = await detailsResponse.json();

        if (!detailsResponse.ok) {
            throw new Error('Could not retrieve channel details after resolving handle.');
        }

        const uploadsPlaylistId = detailsData.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
        if (!uploadsPlaylistId) {
            throw new Error('Channel uploads playlist not found.');
        }
        
        setChannelInfo(channelId, uploadsPlaylistId);
        showChannelOptions();

        await cacheData(cacheKey, { 
            channelId, 
            uploadsPlaylistId 
        }, 'channels');

    } catch (error) {
        console.error('Error finding channel by handle:', error.message);
        throw error;
    }
}

// Fetches all videos from a given playlist.
// It checks for a cached version first. If not available, it fetches from YouTube
// in batches of 50 to handle very large playlists without timing out.
export async function loadPlaylistData(playlistId) {
    updateLoadingStatus('Checking cache for playlist...');
    const cachedData = await getCachedData(`playlist_${playlistId}`, 'playlists');

    if (cachedData && cachedData.videos) {
        console.log('[Playlist] Using cached playlist data');
        updateLoadingStatus('Loading playlist...', true);
        setVideos(cachedData.videos.map(normalizeVideoObject));
        renderPaginatedView();
        return;
    }
    
    let allVideos = [];
    let nextPageToken = '';
    let pagesFetched = 0;
    const MAX_PAGES = 50; // Hard limit to prevent browser memory exhaustion (max 2500 videos)
    updateLoadingStatus('Fetching playlist data from YouTube API...');

    try {
        do {
            pagesFetched++;
            updateLoadingStatus(`Fetching videos... (${allVideos.length} loaded)`);
            const response = await fetch(
                `/api/youtube/playlistItems?part=snippet&maxResults=50&playlistId=${playlistId}&pageToken=${nextPageToken}`
            );
            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error?.message || 'Failed to fetch playlist items');
            }

            if (!data.items?.length) break;

            const videoIds = data.items
                .map(item => item.snippet?.resourceId?.videoId)
                .filter(Boolean)
                .join(',');
            
            if (videoIds) {
                const statsResponse = await fetch(`/api/youtube/videos?part=statistics,snippet,contentDetails,liveStreamingDetails,status&id=${videoIds}`);
                const statsData = await statsResponse.json();
                if (statsResponse.ok && statsData.items) {
                     allVideos = allVideos.concat(statsData.items);
                }
            }

            nextPageToken = data.nextPageToken;
        } while (nextPageToken && pagesFetched < MAX_PAGES);

        if (allVideos.length === 0) throw new Error('No videos found in this playlist');

        // Immediately render the videos for the user
        const normalizedVideos = allVideos.map(normalizeVideoObject);
        setVideos(normalizedVideos);
        applySortAndRender();
        updateLoadingStatus('Playlist loaded successfully!', false, false, true);

        // Automatically cache the result and generate semantic embeddings in the background
        (async () => {
            try {
                const titles = normalizedVideos.map(v => v.title);
                const vectors = await generateEmbeddings(titles);
                
                if (vectors && vectors.length === normalizedVideos.length) {
                    normalizedVideos.forEach((v, index) => {
                        v.embedding = vectors[index];
                    });
                    console.log('[Embeddings] Generated vectors for Smart Search.');
                }
                
                await cacheData(`playlist_${playlistId}`, { videos: normalizedVideos }, 'playlists');
            } catch (err) {
                console.error('[Cache] Background playlist caching failed:', err);
            }
        })();
    } catch (error) {
        console.error('[Playlist] Error:', error);

        throw new Error(error.message || 'Failed to load playlist data');
    }
}

// This loads content from a channel's main uploads playlist.
// It's smart enough to filter between regular videos and live streams based on the 'type' parameter.
// Like other functions here, it uses caching and will retry with a new API key if it hits a quota limit.
export async function loadChannelData(type) {
    if (!globalState.channelId) return;
    
    updateLoadingStatus(`Checking cache for channel ${type}...`);
    const cacheKey = `channel_${globalState.channelId}_${type}`;
    const cachedData = await getCachedData(cacheKey, 'channels');

    if (cachedData && cachedData.videos) {
        console.log(`[Channel] Using cached ${type} data`);
        updateLoadingStatus(`Loading ${type} from cache...`, true);
        setVideos(cachedData.videos.map(normalizeVideoObject));
        renderPaginatedView();
        return;
    }

    let allVideos = [];
    let nextPageToken = '';
    let pagesFetched = 0;
    const MAX_PAGES = 50; // Hard limit to prevent browser memory exhaustion (max 2500 videos)
    updateLoadingStatus(`Fetching ${type} from YouTube API...`);
    
    try {
        do {
            pagesFetched++;
            updateLoadingStatus(`Fetching ${type}... (${allVideos.length} loaded)`);
            const response = await fetch(`/api/youtube/playlistItems?part=snippet&maxResults=50&playlistId=${globalState.uploadsPlaylistId}&pageToken=${nextPageToken}`);
            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error?.message || response.statusText);
            }

            if (!data.items?.length) break;

            const videoIds = data.items
                .map(item => item.snippet?.resourceId?.videoId)
                .filter(Boolean)
                .join(',');

            if (videoIds) {
                const detailsResponse = await fetch(`/api/youtube/videos?part=statistics,snippet,contentDetails,liveStreamingDetails,status&id=${videoIds}`);
                const detailsData = await detailsResponse.json();

                if (!detailsResponse.ok) {
                     throw new Error(detailsData.error?.message || 'Failed to fetch video details');
                } else if (detailsData.items) {
                    const filtered = detailsData.items.filter(videoItem => {
                        const isVideoStream = isStreamVideo(videoItem);
                        return type === 'streams' ? isVideoStream : !isVideoStream;
                    });
                    allVideos = allVideos.concat(filtered);
                }
            }
            nextPageToken = data.nextPageToken;
        } while (nextPageToken && pagesFetched < MAX_PAGES);

        if (allVideos.length === 0) {
            showToast(`No ${type === 'streams' ? 'streams' : 'videos'} found for this channel`, 'info');
            // Clear any previously displayed videos so it's obvious that nothing was found
            setVideos([]);
            applySortAndRender();
            updateLoadingStatus(null);
        } else {
             const normalizedVideos = allVideos.map(normalizeVideoObject);
             setVideos(normalizedVideos);
             applySortAndRender();
             updateLoadingStatus('Channel content loaded!', false, false, true);

             // Start caching and embeddings in the background
             (async () => {
                 try {
                     const titles = normalizedVideos.map(v => v.title);
                     const vectors = await generateEmbeddings(titles);
                     
                     if (vectors && vectors.length === normalizedVideos.length) {
                         normalizedVideos.forEach((v, index) => {
                             v.embedding = vectors[index];
                         });
                         console.log('[Embeddings] Generated vectors for Smart Search (Channel).');
                     }
                     
                     await cacheData(cacheKey, { videos: normalizedVideos }, 'channels');
                 } catch (err) {
                     console.error('[Cache] Background caching failed:', err);
                 }
             })();
        }

    } catch (error) {
        console.error('[Channel] Error:', error);
        throw new Error(error.message || 'Failed to load channel data');
    }
} 