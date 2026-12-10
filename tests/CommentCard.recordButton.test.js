import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../src/utils/screenshot.js', () => ({
  captureScreenshot: vi.fn(),
  dataURLToBlob: vi.fn(),
  generateThumbnail: vi.fn(),
}));

const { CommentCard } = await import('../src/components/CommentCard.js');
const { CONFIG } = await import('../src/config.js');

function makeCard() {
  const target = document.createElement('div');
  document.body.appendChild(target);
  return new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, document.body, null, {});
}
const recordBtn = (card) => card.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-record`);

describe('CommentCard — Record button', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('is hidden when getDisplayMedia is unsupported (iOS)', () => {
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', { isTypeSupported: () => true });
    expect(recordBtn(makeCard())).toBeNull();
  });

  it('is shown when getDisplayMedia and webm recording are supported, and survives a re-render', () => {
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', { isTypeSupported: (t) => t === 'video/webm' });
    const card = makeCard();
    expect(recordBtn(card).textContent).toBe('Record screen');
    card.recording = { blob: new Blob(['x']), duration: 42000 };
    card._renderBubbleContent();
    const attached = card.card.querySelector(`.${CONFIG.CLASS_PREFIX}record-attached`);
    expect(attached.querySelector(`.${CONFIG.CLASS_PREFIX}record-attached-title`).textContent).toBe('Recording attached');
    expect(attached.querySelector(`.${CONFIG.CLASS_PREFIX}record-attached-time`).textContent).toBe('0:42');
    expect(card.card.querySelector(`.${CONFIG.CLASS_PREFIX}attach-row`).classList.contains(`${CONFIG.CLASS_PREFIX}has-recording`)).toBe(true);
  });

  it('collapses to the mini bar while recording and restores after stop', () => {
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', { isTypeSupported: (t) => t === 'video/webm' });
    const card = makeCard();
    const mini = `${CONFIG.CLASS_PREFIX}record-mini`;
    card.recordingManager.isRecording = true;
    card._renderRecordRow();
    expect(card.card.classList.contains(mini)).toBe(true);
    expect(card.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-record`).getAttribute('aria-label')).toBe('Stop recording');
    card.recordingManager.isRecording = false;
    card._renderRecordRow();
    expect(card.card.classList.contains(mini)).toBe(false);
  });

  // A recorder + capture + canvas that jsdom lacks, so a real RecordingManager can run.
  function stubRecording() {
    const getDisplayMedia = vi.fn(async () => {
      const track = { addEventListener: vi.fn(), stop: vi.fn(), readyState: 'live' };
      return { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] };
    });
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia, getUserMedia: vi.fn() } });
    vi.stubGlobal('MediaStream', class {});
    vi.stubGlobal('MediaRecorder', class {
      static isTypeSupported() { return true; }
      constructor() { this.state = 'inactive'; }
      addEventListener() {}
      start() { this.state = 'recording'; }
      pause() { this.state = 'paused'; }
      resume() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    });
    HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
    HTMLCanvasElement.prototype.captureStream = () => ({ getVideoTracks: () => [{}] });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    return getDisplayMedia;
  }

  it('redraws the row when a recording ends without handing over a result', async () => {
    stubRecording();
    const card = makeCard();
    await card._startRecording(false);
    expect(card.card.classList.contains(`${CONFIG.CLASS_PREFIX}record-mini`)).toBe(true);
    // Capture ended behind our back and nothing was recorded.
    card.recordingManager.isRecording = false;
    window.dispatchEvent(new CustomEvent(CONFIG.EVENTS.RECORDING_ENDED));
    expect(card.card.classList.contains(`${CONFIG.CLASS_PREFIX}record-mini`)).toBe(false);
    expect(recordBtn(card).textContent).toBe('Record screen');
  });

  it('shows "Recording paused" with Resume, Restart and Stop when the page is left, and Resume continues', async () => {
    const getDisplayMedia = stubRecording();
    const card = makeCard();
    await card._startRecording(false);
    window.dispatchEvent(new Event('pagehide'));

    const row = card.card.querySelector(`.${CONFIG.CLASS_PREFIX}record-row`);
    expect(row.textContent).toContain('Recording paused');
    expect([...row.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Resume', 'Restart', 'Stop']);
    expect(card.card.classList.contains(`${CONFIG.CLASS_PREFIX}record-mini`)).toBe(true);
    expect(card.card.classList.contains(`${CONFIG.CLASS_PREFIX}record-paused`)).toBe(true);

    row.querySelector('[data-action="resume"]').click();
    await vi.waitFor(() => expect(card.recordingManager.isPaused).toBe(false));
    expect(getDisplayMedia).toHaveBeenCalledTimes(2);
    expect(row.textContent).not.toContain('Recording paused');
    expect(card.card.classList.contains(`${CONFIG.CLASS_PREFIX}record-paused`)).toBe(false);
    expect(row.querySelector(`.${CONFIG.CLASS_PREFIX}btn-record`).getAttribute('aria-label')).toBe('Stop recording');
    card.recordingManager.cancelRecording();
  });

  it('Restart from the paused state starts a fresh recording', async () => {
    const getDisplayMedia = stubRecording();
    const card = makeCard();
    await card._startRecording(false);
    window.dispatchEvent(new Event('pagehide'));
    card.card.querySelector('[data-action="restart"]').click();
    await vi.waitFor(() => expect(card.recordingManager.isRecording).toBe(true));
    expect(getDisplayMedia).toHaveBeenCalledTimes(2);
    expect(card.recordingManager.isPaused).toBe(false);
    card.recordingManager.cancelRecording();
  });
});
