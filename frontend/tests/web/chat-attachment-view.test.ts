import { describe, expect, it } from 'vitest';
import { composerHint, displayFor, fileBadge, formatSize, mediaUrl, percent, uploadLabel, webMediaUrl } from '../../src/renderer/features/chat/presentation/shared/attachment-display';

const ID = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';

describe('attachment view', () => {
  it('builds media:// URLs only from well-formed ids', () => {
    expect(mediaUrl(ID)).toBe(`media://m/${ID}`);
    expect(mediaUrl('../x')).toBeNull();
    expect(mediaUrl(`${ID}?a`)).toBeNull();
  });

  it('builds /api/media URLs only from well-formed ids, for the browser', () => {
    expect(webMediaUrl(ID)).toBe(`/api/media/${ID}`);
    expect(webMediaUrl('../x')).toBeNull();
    expect(webMediaUrl(`${ID}?a`)).toBeNull();
    expect(displayFor({ mediaId: ID, name: 'a.png', size: 5, kind: 'image' }, false, 'sent', webMediaUrl)).toEqual({ as: 'image', src: `/api/media/${ID}`, name: 'a.png' });
    expect(displayFor({ mediaId: '../x', name: 'a.png', size: 5, kind: 'image' }, false, 'sent', webMediaUrl)).toMatchObject({ as: 'file', mediaId: null });
  });

  it('draws a file whose mime was not inline as a file row whatever its name says', () => {
    expect(displayFor({ mediaId: ID, name: 'evil.png', size: 5, kind: 'file' }, false, 'sent', webMediaUrl)).toMatchObject({ as: 'file', name: 'evil.png', mediaId: ID });
  });

  it('draws images and video inline, anything else as a file row with Save as…', () => {
    expect(displayFor({ mediaId: ID, name: 'a.png', size: 5, kind: 'image' }, false, 'sent')).toEqual({ as: 'image', src: `media://m/${ID}`, name: 'a.png' });
    expect(displayFor({ mediaId: ID, name: 'b.mp4', size: 5, kind: 'video' }, false, 'sent')).toMatchObject({ as: 'video' });
    expect(displayFor({ mediaId: ID, name: 'c.pdf', size: 2048, kind: 'file' }, false, 'sent')).toEqual({ as: 'file', name: 'c.pdf', size: '2.0 KB', mediaId: ID });
  });

  it('shows an upload with no media id as uploading', () => {
    expect(displayFor({ mediaId: null, name: 'a.png', size: 5, kind: 'image' }, false, 'uploading')).toEqual({ as: 'uploading', name: 'a.png', size: '5 B' });
  });

  it('shows a failed upload as not sent, not as a progress bar', () => {
    expect(displayFor({ mediaId: null, name: 'a.png', size: 5, kind: 'image' }, false, 'failed')).toEqual({ as: 'notSent', name: 'a.png', size: '5 B' });
  });

  it('falls back to a file row once the image failed to load', () => {
    expect(displayFor({ mediaId: ID, name: 'a.png', size: 5, kind: 'image' }, true, 'sent')).toMatchObject({ as: 'file', mediaId: ID });
  });

  it('formats sizes and progress', () => {
    expect(formatSize(1023)).toBe('1023 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(200 * 1024 * 1024)).toBe('200 MB');
    expect(percent({ done: 1, total: 3 })).toBe(33);
    expect(percent({ done: 0, total: 0 })).toBeNull();
    expect(percent(undefined)).toBeNull();
  });
});

describe('attachment copy', () => {
  it('labels files by a short extension', () => {
    expect(fileBadge('report.pdf')).toBe('PDF');
    expect(fileBadge('a.tar.gz')).toBe('GZ');
    expect(fileBadge('notes')).toBe('FILE');
    expect(fileBadge('.bashrc')).toBe('FILE');
    expect(fileBadge('x.verylongext')).toBe('FILE');
  });

  it('says Preparing before the first progress event, then a percentage', () => {
    expect(uploadLabel(undefined)).toBe('Preparing…');
    expect(uploadLabel({ done: 1, total: 4 })).toBe('Uploading… 25%');
  });

  it('tells the user a typed draft becomes the caption', () => {
    expect(composerHint('')).toMatch(/Enter to send/);
    expect(composerHint('  look  ')).toMatch(/caption/);
  });
});
