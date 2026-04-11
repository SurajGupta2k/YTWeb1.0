export function isStreamVideo(videoItem) {
    if (!videoItem) return false;

    // Standard check for video details
    if (videoItem.liveStreamingDetails) {
        const hasActualStartTime = !!videoItem.liveStreamingDetails.actualStartTime;
        const hasScheduledStartTime = !!videoItem.liveStreamingDetails.scheduledStartTime;
        if (hasActualStartTime || hasScheduledStartTime) {
            return true;
        }
    }
    
    // Fallback for search results or older cached objects
    if (videoItem.snippet && videoItem.snippet.liveBroadcastContent) {
        if (
            videoItem.snippet.liveBroadcastContent === 'live' ||
            videoItem.snippet.liveBroadcastContent === 'upcoming'
        ) {
            return true;
        }
    }

    const duration = videoItem.contentDetails && videoItem.contentDetails.duration;
    if (duration) {
        const seconds = getDurationSecondsFromISO(duration);
        if (seconds >= 30 * 60) {
            return true;
        }
    }

    return false;
}

function getDurationSecondsFromISO(isoDuration) {
    if (!isoDuration || typeof isoDuration !== 'string') return 0;
    const match = isoDuration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return 0;
    const hours = parseInt(match[1] || '0', 10);
    const minutes = parseInt(match[2] || '0', 10);
    const seconds = parseInt(match[3] || '0', 10);
    return hours * 3600 + minutes * 60 + seconds;
}

export function formatViewCount(count) {
    if (count >= 1000000) {
        return `${(count / 1000000).toFixed(1)}M`;
    } else if (count >= 1000) {
        return `${(count / 1000).toFixed(1)}K`;
    }
    return count.toString();
}

export function formatDate(date) {
    const now = new Date();
    const diff = now - date;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const months = Math.floor(days / 30);
    const years = Math.floor(days / 365);

    if (years > 0) {
        return `${years}y ago`;
    } else if (months > 0) {
        return `${months}mo ago`;
    } else if (days > 0) {
        return `${days}d ago`;
    } else if (hours > 0) {
        return `${hours}h ago`;
    } else if (minutes > 0) {
        return `${minutes}m ago`;
    } else {
        return 'Just now';
    }
}

export function formatFullDate(date) {
    if (!(date instanceof Date) || isNaN(date)) {
        return 'Date unavailable';
    }
    return date.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        hour12: true
    });
}

export function normalizeVideoObject(video) {
    if (!video) return null;

    const id = video.id || video.videoId;
    if (!id) return null;

    let thumbnail = video.thumbnail;
    if (!thumbnail && video.snippet && video.snippet.thumbnails) {
        thumbnail = video.snippet.thumbnails.high?.url || video.snippet.thumbnails.medium?.url || video.snippet.thumbnails.default?.url;
    }
    if (!thumbnail) {
        thumbnail = `https://img.youtube.com/vi/${id}/hqdefault.jpg`;
    }

    return {
        id: id,
        title: video.title || video.snippet?.title || 'Untitled Video',
        thumbnail: thumbnail,
        publishedAt: new Date(video.publishedAt || video.snippet?.publishedAt || Date.now()),
        viewCount: parseInt(video.viewCount || video.statistics?.viewCount || '0', 10),
        isStream: video.isStream !== undefined ? video.isStream : isStreamVideo(video)
    };
} 

// Utility to scrub API keys from error messages or logs before they reach the UI
export function sanitizeLog(message) {
    if (typeof message !== 'string') return message;
    // Regex matching Google/YouTube/Gemini API keys (AIza...)
    return message.replace(/AIza[0-9a-zA-Z-_]{35}/g, '[REDACTED_API_KEY]');
}