import {
  MAX_DETAILS_BYTES,
  boundDetails,
} from '../../src/logging/outcome-details';

describe('boundDetails', () => {
  it('passes undefined through', () => {
    expect(boundDetails(undefined)).toEqual({ loggable: undefined });
  });

  it('echoes a small value verbatim, as the same object', () => {
    const details = { linesChecked: 3, sku: 'BAM-1' };
    const bounded = boundDetails(details);

    expect(bounded.loggable).toBe(details);
    expect(bounded.overflow).toBeUndefined();
  });

  it('echoes a value right at the cap', () => {
    // `{"pad":"<n chars>"}` — 10 characters of structure around the padding.
    const details = { pad: 'x'.repeat(MAX_DETAILS_BYTES - 10) };
    expect(JSON.stringify(details).length).toBe(MAX_DETAILS_BYTES);

    expect(boundDetails(details).loggable).toBe(details);
  });

  it('replaces an oversized value with a marker and the byte count', () => {
    const details = { pad: 'x'.repeat(MAX_DETAILS_BYTES) };
    const bytes = Buffer.byteLength(JSON.stringify(details), 'utf8');

    const bounded = boundDetails(details);

    expect(bounded.loggable).toEqual({ truncated: true, bytes });
    expect(bytes).toBeGreaterThan(MAX_DETAILS_BYTES);
    // Replacement, not clipping: the marker is valid JSON on its own.
    expect(() =>
      JSON.parse(JSON.stringify(bounded.loggable))
    ).not.toThrow();
    // The full value survives for the debug line.
    expect(bounded.overflow).toBe(details);
  });

  it('measures bytes, not characters', () => {
    // Three bytes per character in UTF-8, so a third of the cap in characters
    // is exactly at it.
    const details = { pad: '€'.repeat(MAX_DETAILS_BYTES / 3) };

    expect(JSON.stringify(details).length).toBeLessThan(MAX_DETAILS_BYTES);
    expect(boundDetails(details).loggable).toEqual({
      truncated: true,
      bytes: Buffer.byteLength(JSON.stringify(details), 'utf8'),
    });
  });

  it('survives a value that cannot be serialized', () => {
    const details: Record<string, unknown> = { id: 1 };
    details.self = details;

    const bounded = boundDetails(details);

    expect(bounded.loggable).toMatchObject({ unserializable: true });
    expect(bounded.overflow).toBe(details);
  });
});
