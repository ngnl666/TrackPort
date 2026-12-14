import type { ScreenshotMediaType } from '@trackport/contracts';

/** source_payload of a screenshot job; `data` (base64) is dropped once the job no longer needs it */
export interface ScreenshotPayload {
  images: { mediaType: ScreenshotMediaType; sha256: string; data?: string }[];
}

/**
 * The payload without the user's image bytes: only each image's type and SHA-256 stay (the
 * exact-match cache key). Applied once the songs are saved, and when a job fails for good, so
 * no screenshot outlives the work it was uploaded for.
 */
export function withoutImageData(payload: ScreenshotPayload): ScreenshotPayload {
  return { images: payload.images.map(({ data: _data, ...rest }) => rest) };
}
