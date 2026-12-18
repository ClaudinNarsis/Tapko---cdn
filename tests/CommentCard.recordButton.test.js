import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../src/utils/screenshot.js', () => ({
  captureScreenshot: vi.fn(),
  dataURLToBlob: vi.fn(),
  generateThumbnail: vi.fn(),
}));

const { CommentCard } = await import('../src/components/CommentCard.js');
const { CONFIG } = await import('../src/config.js');

function makeCard(options = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  return new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, document.body, null, options);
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
    expect(attached.querySelector(`.${CONFIG.CLASS_PREFIX}record-attached-time`).textContent).toContain('0:42');
    expect(card.card.querySelector(`.${CONFIG.CLASS_PREFIX}attach-row`).classList.contains(`${CONFIG.CLASS_PREFIX}has-recording`)).toBe(true);
  });

  it('is hidden when the plan allows no recording (maxRecordingSeconds 0), shown and capped otherwise', () => {
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia: vi.fn() } });
    vi.stubGlobal('MediaRecorder', { isTypeSupported: (t) => t === 'video/webm' });
    expect(recordBtn(makeCard({ maxRecordingSeconds: 0 }))).toBeNull();
    expect(recordBtn(makeCard({}))).not.toBeNull(); // old backend: field absent
    const pro = makeCard({ maxRecordingSeconds: 120 });
    expect(recordBtn(pro)).not.toBeNull();
    expect(pro.recordingManager.maxDurationMs).toBe(120000);
    expect(makeCard({}).recordingManager.maxDurationMs).toBe(60000);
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

  describe('recording preview', () => {
    const p = CONFIG.CLASS_PREFIX;
    let current;
    afterEach(() => { if (current && current.card) current.close(); current = null; });
    const attachedCard = () => {
      vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia: vi.fn() } });
      vi.stubGlobal('MediaRecorder', { isTypeSupported: (type) => type === 'video/webm' });
      URL.createObjectURL = vi.fn(() => 'blob:preview');
      URL.revokeObjectURL = vi.fn();
      HTMLMediaElement.prototype.pause = () => {};
      const card = makeCard();
      card.recording = { blob: new Blob(['x']), duration: 42000 };
      card._renderRecordRow();
      current = card;
      return card;
    };
    const overlay = () => document.body.querySelector(`.${p}recording-preview`);
    const box = (card) => card.card.querySelector(`.${p}record-attached-box`);

    it('opens a centred player with a close button when the attached box is clicked', () => {
      const card = attachedCard();
      expect(overlay()).toBeNull();
      box(card).click();
      expect(overlay()).not.toBeNull();
      expect(overlay().querySelector('video').getAttribute('src')).toBe('blob:preview');
      expect(overlay().querySelector(`.${p}recording-preview-close`)).not.toBeNull();
    });

    it('does not autoplay; plays only after the duration seek hack has settled', () => {
      const card = attachedCard();
      const play = vi.fn(() => Promise.resolve());
      HTMLMediaElement.prototype.play = play;
      box(card).click();
      const video = overlay().querySelector('video');
      expect(video.hasAttribute('autoplay')).toBe(false);
      Object.defineProperty(video, 'duration', { value: Infinity, configurable: true });
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(play).not.toHaveBeenCalled();
      video.dispatchEvent(new Event('durationchange'));
      expect(play).not.toHaveBeenCalled();
      video.dispatchEvent(new Event('seeked'));
      expect(play).toHaveBeenCalledTimes(1);
    });

    it('plays right away when the duration is already known', () => {
      const card = attachedCard();
      const play = vi.fn(() => Promise.resolve());
      HTMLMediaElement.prototype.play = play;
      box(card).click();
      const video = overlay().querySelector('video');
      Object.defineProperty(video, 'duration', { value: 12, configurable: true });
      video.dispatchEvent(new Event('loadedmetadata'));
      expect(play).toHaveBeenCalledTimes(1);
    });

    it('closes from the close button, the backdrop and Esc, releasing the blob URL, and keeps the recording', () => {
      const card = attachedCard();
      box(card).click();
      overlay().querySelector(`.${p}recording-preview-close`).click();
      expect(overlay()).toBeNull();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');

      box(card).click();
      overlay().click(); // backdrop
      expect(overlay()).toBeNull();

      box(card).click();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(overlay()).toBeNull();
      expect(card.recording).not.toBeNull();
    });

    it('Esc closes only the preview, not the widget behind it', () => {
      const card = attachedCard();
      const widgetEsc = vi.fn();
      document.addEventListener('keydown', widgetEsc);
      box(card).click();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(widgetEsc).not.toHaveBeenCalled();
      document.removeEventListener('keydown', widgetEsc);
    });

    it('removing the recording with the ✕ does not open the preview', () => {
      const card = attachedCard();
      card.card.querySelector(`.${p}remove-recording`).click();
      expect(overlay()).toBeNull();
      expect(card.recording).toBeNull();
    });

    it('closes the preview when the card closes', () => {
      const card = attachedCard();
      box(card).click();
      card.close();
      expect(overlay()).toBeNull();
    });
  });
});
