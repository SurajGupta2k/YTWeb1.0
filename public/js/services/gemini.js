import { API_ENDPOINTS } from '../config.js';
import { globalState } from '../state.js';
import { updateLoadingStatus, displayCategories, showToast } from '../ui/renderer.js';
import { getCachedData, cacheData } from './cache.js';
import { sanitizeLog } from '../utils.js';

export async function generateEmbeddings(videoTitles) {
    if (!videoTitles || videoTitles.length === 0) return [];
    
    // Batch embeddings to respect Gemini API constraints (e.g. 100 at a time)
    const BATCH_SIZE = 100;
    let allEmbeddings = [];
    
    try {
        for (let i = 0; i < videoTitles.length; i += BATCH_SIZE) {
            const batch = videoTitles.slice(i, i + BATCH_SIZE);
            
            const response = await fetch('/api/embeddings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ texts: batch })
            });

            if (!response.ok) {
                console.error('[Embeddings] Failed to fetch embeddings batch', await response.text());
                // If one batch fails, we can just return empty or what we have so far
                // but usually throwing is safer to avoid corrupting the cache.
                continue; 
            }

            const data = await response.json();
            if (data.embeddings) {
                allEmbeddings = allEmbeddings.concat(data.embeddings);
            }
        }
        return allEmbeddings;
    } catch (error) {
        console.error('[Embeddings] Error generating embeddings:', error);
        return [];
    }
}

// This whole thing is for talking to Google's Gemini AI to sort videos into categories.
export async function categorizeVideos() {
    // First, make sure there are actually videos to work with.
    if (!globalState.videos || globalState.videos.length === 0) {
        showToast('No videos to categorize. Please load some videos first.', 'error');
        return;
    }

    console.log('[Categorize] Starting video categorization');
    updateLoadingStatus('Preparing to categorize videos...', false, true);

    const videos = globalState.videos;
    const playlistId = videos[0]?.playlistId;
    // We create a unique key for this specific set of videos to use for caching.
    // This way, we don't have to ask the AI again for the same list.
    const categorizationKey = playlistId 
        ? `categorization_playlist_${playlistId}` 
        : `categorization_videos_${videos.map(v => v.id).sort().join(',')}`;

    try {
        // Let's check if we've already categorized this list before.
        const cachedCategories = await getCachedData(categorizationKey, 'categories');
        if (cachedCategories) {
            console.log('[Categorize] Using cached categories');
            updateLoadingStatus('Loading categories from cache...', true, false, true);
            // Sweet, we found it in the cache. Just show it and we're done.
            displayCategories(cachedCategories.categories);
            return;
        }

        // If it's not in the cache, we have to do the heavy lifting with the AI.
        updateLoadingStatus('Analyzing content with AI...', false, true);
        
        // We'll send the videos to the AI in smaller chunks (batches) to not overwhelm it.
        const BATCH_SIZE = 50;
        const totalBatches = Math.ceil(videos.length / BATCH_SIZE);
        let allCategories = {};

        for (let i = 0; i < totalBatches; i++) {
            const start = i * BATCH_SIZE;
            const end = start + BATCH_SIZE;
            const batchVideos = videos.slice(start, end);
            updateLoadingStatus(`Processing batch ${i + 1}/${totalBatches}...`, false, true);

            const videoTitles = batchVideos.map((video, index) => `${start + index}. ${video.title}`).join('\n');
            
            // PROMPT ENGINEERING EXCELLENCE: 
            // 1. Constrain Categories (Broad vs Granular) to prevent UX clutter.
            // 2. Remove "Justification" object (Saves 50% on output tokens + drastically reduces latency).
            // 3. Strict schema enforcement to prevent JSON parse errors.
            const analysisPrompt = `You are an expert YouTube content curator organizing videos for a clean user interface. Your objective is to map the following list of raw video titles into highly cohesive, thematic categories.

CRITICAL RULES:
1. Analyze the deeper semantic intent (e.g., series, "Review", "Vlog", "Tutorial", "Gameplay"), not just surface-level keywords.
2. Limit the number of categories to between 4 and 8. The groups must be broad and useful.
3. Category names MUST be concise (1-3 words) and Title Cased (e.g., "Hardware Reviews", "Travel Vlogs").
4. Group truly unrelated outliers into a "Miscellaneous" category.
5. EVERY input title MUST be assigned exactly once. Do not omit any videos.

INPUT VIDEOS:
${videoTitles}

OUTPUT FORMAT:
Return ONLY a valid, raw JSON array of objects. Do NOT wrap the output in markdown blocks (\`\`\`json). Do NOT add conversational text.
Schema:
[
    {
        "category": "Category Name",
        "videos": [
            { "title": "Exact Input Title 1" },
            { "title": "Exact Input Title 2" }
        ]
    }
]`;

            // Time to actually call the Gemini API via our secure backend.
            const response = await fetch(`/api/categorize`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: analysisPrompt }] }],
                    generationConfig: { temperature: 0.1, maxOutputTokens: 8192 }
                })
            });

            if (!response.ok) {
                let userFriendlyError = 'The AI categorization service is temporarily unavailable.';
                if (response.status === 403) {
                    userFriendlyError = 'Permission Denied: The AI Service API key is invalid or suspended.';
                } else if (response.status === 429) {
                    userFriendlyError = 'Quota Exceeded: The AI Service is currently overloaded. Please try again later.';
                } else {
                    try {
                        const errorJson = await response.json();
                        if (errorJson.error && errorJson.error.message) {
                            userFriendlyError = 'AI Service Error: ' + errorJson.error.message;
                        }
                    } catch (e) {
                         // ignore parse error and use default fallback message
                    }
                }
                throw new Error(userFriendlyError);
            }

            const responseData = await response.json();
            const responseText = responseData.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!responseText) throw new Error('Invalid response structure from API');

            // The AI sometimes wraps its response in markdown, so we clean that up.
            let cleanedText = responseText.trim().replace(/^```json|```$/g, '');
            
            let parsedCategories;
            try {
                // Sometimes the AI might return a single JSON object instead of an array,
                // so we wrap it to make it consistent.
                if (cleanedText.startsWith('{')) {
                    cleanedText = `[${cleanedText}]`;
                }
                parsedCategories = JSON.parse(cleanedText);
            } catch (parseError) {
                console.error('[Categorize] Failed to parse JSON:', parseError);
                console.error('[Categorize] Text that failed parsing:', cleanedText);
                throw new Error('Failed to parse AI response. See console for details.');
            }

            // Now we take the categories from the AI and match them back to our original video data.
            parsedCategories.forEach(categoryObj => {
                const categoryName = categoryObj.category;
                if (!categoryName || !Array.isArray(categoryObj.videos)) return;

                if (!allCategories[categoryName]) {
                    allCategories[categoryName] = [];
                }
                
                // The AI only gives us back titles, so we find the full video object that matches.
                categoryObj.videos.forEach(videoInfo => {
                    const originalVideo = videos.find(v => v.title === videoInfo.title);
                    if (originalVideo) {
                        allCategories[categoryName].push(originalVideo);
                    }
                });
            });
        }

        if (Object.keys(allCategories).length === 0) throw new Error('No categories were generated.');

        // All done! Let's save these results to the cache for next time.
        await cacheData(categorizationKey, { categories: allCategories }, 'categories');
        // And finally, show the categories on the screen.
        displayCategories(allCategories);

    } catch (error) {
        const safeError = sanitizeLog(error.message);
        console.error('[Categorize] Error:', safeError);
        showToast('Failed to categorize videos: ' + safeError, 'error');
        updateLoadingStatus('Categorization failed.', false);
    } finally {
        // Always hide the loading spinner when we're finished, success or fail.
        updateLoadingStatus(null);
    }
} 
