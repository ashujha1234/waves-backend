import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Slice 6b: the one call chat makes to feed-service — "can this viewer see
 * this story, and what is it" — before a story reply goes out. Made with the
 * viewer's own token, so feed-service's rule (connections only, not expired)
 * decides; a 404 there is STORY_NOT_FOUND here.
 */
export const getStoryAsViewer = async (token, storyId) => {
  let response;
  try {
    response = await fetch(`${env.feedService.url}${env.apiPrefix}/stories/${encodeURIComponent(storyId)}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(env.feedService.timeoutMs),
    });
  } catch (error) {
    throw new ApiError(502, `feed-service unreachable: ${error.message}`, undefined, 'UPSTREAM_UNAVAILABLE');
  }
  if (response.status === 404 || response.status === 400) {
    throw new ApiError(404, 'This story is no longer available', undefined, 'STORY_NOT_FOUND');
  }
  if (!response.ok) throw new ApiError(502, `feed-service returned ${response.status}`, undefined, 'UPSTREAM_UNAVAILABLE');
  return (await response.json()).data;
};
