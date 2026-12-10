import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/utils/screenshot.js', () => ({
  captureScreenshot: vi.fn(),
  dataURLToBlob: vi.fn(),
  generateThumbnail: vi.fn(),
}));

const { CommentCard } = await import('../src/components/CommentCard.js');

describe('CommentCard._usage', () => {
  const card = () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    return new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, document.body, null, {});
  };

  it('is all false for a plain text comment', () => {
    expect(card()._usage()).toEqual({ hasAnnotation: false, hasRecording: false, hasScreenshot: false });
  });

  it('counts an annotation only when it has paths', () => {
    const c = card();
    c.annotationData = { paths: [] };
    expect(c._usage().hasAnnotation).toBe(false);
    c.annotationData = { paths: [{}] };
    c.screenshotDataURL = 'data:image/png;base64,x';
    c.recording = { blob: new Blob(['x']), duration: 1000 };
    expect(c._usage()).toEqual({ hasAnnotation: true, hasRecording: true, hasScreenshot: true });
  });

  it('treats a deferred capture as a screenshot', () => {
    expect(card()._usage(true).hasScreenshot).toBe(true);
  });
});
