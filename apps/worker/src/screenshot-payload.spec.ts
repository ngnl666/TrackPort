import { describe, expect, it } from 'vitest';
import { withoutImageData } from './screenshot-payload.js';

describe('withoutImageData', () => {
  it('drops every image’s bytes and keeps its type and hash, in order', () => {
    const payload = {
      images: [
        { mediaType: 'image/png' as const, sha256: 'a1', data: 'iVBORw0KGgo=' },
        { mediaType: 'image/jpeg' as const, sha256: 'b2', data: '/9j/4AAQ' },
      ],
    };
    expect(withoutImageData(payload)).toEqual({
      images: [
        { mediaType: 'image/png', sha256: 'a1' },
        { mediaType: 'image/jpeg', sha256: 'b2' },
      ],
    });
    // The input is left as it was
    expect(payload.images[0]).toHaveProperty('data');
  });

  it('is a no-op on a payload already without bytes', () => {
    const stripped = { images: [{ mediaType: 'image/webp' as const, sha256: 'c3' }] };
    expect(withoutImageData(stripped)).toEqual(stripped);
  });
});
