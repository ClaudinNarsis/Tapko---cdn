/**
 * Recording Manager
 * Records the current tab (getDisplayMedia) with optional mic narration into
 * one .webm, capped at MAX_DURATION_MS of recorded time.
 *
 * The MediaRecorder never records the capture directly. It records a canvas
 * (and a WebAudio destination for the mic) that the capture is painted onto.
 * That is what lets a recording be paused when the page is left (the browser
 * ends the capture then), and resumed with a fresh capture into the SAME file:
 * the recorder's input tracks outlive any single capture.
 *
 * States: idle -> recording <-> paused -> finished. isRecording stays true
 * while paused (the session is still open); isPaused tells them apart.
 */

import { CONFIG } from '../config.js';
import { dispatchCustomEvent } from '../utils/dom.js';

const MAX_DURATION_MS = 60000;
const MIME_TYPE = 'video/webm';
const FPS = 15;
const DEFAULT_SIZE = { width: 1280, height: 720 };

class RecordingManager {
  // maxDurationMs: plan cap from the backend; defaults to 60 s (old backend sends none).
  constructor(maxDurationMs = MAX_DURATION_MS) {
    this.maxDurationMs = maxDurationMs;
    this.mediaRecorder = null;
    this.chunks = [];
    this.streams = []; // live captures only (screen, mic); the bridge below outlives them
    this.isRecording = false;
    this.isPaused = false;
    this.withMic = false;
    this.elapsedMs = 0; // recorded time, pauses excluded
    this.segmentStart = null; // Date.now() while a segment is running
    this.timerInterval = null;
    this.capTimeout = null;
    this.onTick = null; // (remainingSeconds) => void, once per second while recording
    this.onPause = null; // () => void, capture ended behind our back (page left)
    this.onStop = null; // ({ blob, duration, size }) => void, on any stop (button, cap, browser "Stop sharing")
    this._finished = true;
    this._bridge = null; // { video, canvas, ctx, drawTimer, audioCtx, audioDest, micSource }

    // Leaving the page (link click, back/forward cache) ends the browser's capture
    // without any track event, so pause on pagehide and re-check on pageshow.
    this._onPageHide = () => this.pause();
    this._onPageShow = () => this._reconcile();
  }

  /**
   * getDisplayMedia + webm MediaRecorder. False on iOS (no getDisplayMedia)
   * and on browsers that can only record mp4.
   */
  static isSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) &&
      typeof MediaRecorder !== 'undefined' &&
      MediaRecorder.isTypeSupported(MIME_TYPE);
  }

  /**
   * Ask for a tab capture (and the mic). Null if the user cancels the picker.
   */
  async _acquire(withMic) {
    let screen;
    try {
      // Same 720p cap as screenshot.js (GPU memory on HiDPI); displaySurface /
      // monitorTypeSurfaces steer the picker to this tab, not the whole screen.
      screen = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: FPS }, displaySurface: 'browser' },
        audio: false,
        preferCurrentTab: true,
        monitorTypeSurfaces: 'exclude'
      });
    } catch (error) {
      console.warn('[Tapko] Screen recording cancelled:', error.message);
      return null;
    }
    this.streams = [screen];

    let mic = null;
    if (withMic) {
      try {
        mic = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.streams.push(mic);
      } catch (error) {
        console.warn('[Tapko] Mic unavailable, recording without narration:', error.message);
      }
    }

    // The browser's own "Stop sharing" button ends the video track: that is the
    // user finishing, not a pause. (track.stop() from us fires no 'ended'.)
    screen.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (this.streams.includes(screen)) this.stopRecording(); // ignore a capture we already released
    });
    return { screen, mic };
  }

  /**
   * Point the canvas/audio bridge at a (new) capture.
   */
  async _feed({ screen, mic }) {
    const b = this._bridge;
    b.video.srcObject = screen;
    try { await b.video.play(); } catch (error) { console.warn('[Tapko] Capture preview did not start:', error.message); }
    clearInterval(b.drawTimer);
    b.drawTimer = setInterval(() => this._draw(), 1000 / FPS);
    this._draw();

    if (mic && b.audioCtx) {
      b.micSource = b.audioCtx.createMediaStreamSource(mic);
      b.micSource.connect(b.audioDest);
      if (b.audioCtx.state === 'suspended') b.audioCtx.resume().catch(() => {});
    }
  }

  _draw() {
    const { video, canvas, ctx } = this._bridge || {};
    if (!ctx || !video || video.readyState < 2 || !video.videoWidth) return;
    // Contain: a window resized between pause and resume must not stretch the picture.
    const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
    const w = video.videoWidth * scale;
    const h = video.videoHeight * scale;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  }

  /**
   * Start recording the current tab, plus the mic when withMic is true.
   * Resolves false if the user cancels the share picker.
   */
  async startRecording({ withMic = false } = {}) {
    if (this.isRecording) return false;
    if (!RecordingManager.isSupported()) {
      throw new Error('Screen recording is not supported in this browser');
    }

    const capture = await this._acquire(withMic);
    if (!capture) return false;
    this.withMic = withMic;

    // The bridge: one canvas + one audio destination for the whole session.
    const settings = capture.screen.getVideoTracks()[0]?.getSettings?.() || {};
    const canvas = document.createElement('canvas');
    canvas.width = settings.width || DEFAULT_SIZE.width;
    canvas.height = settings.height || DEFAULT_SIZE.height;
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    const audioCtx = capture.mic && AudioContextClass ? new AudioContextClass() : null;
    this._bridge = {
      video,
      canvas,
      ctx: canvas.getContext('2d'),
      drawTimer: null,
      audioCtx,
      audioDest: audioCtx ? audioCtx.createMediaStreamDestination() : null,
      micSource: null
    };
    await this._feed(capture);

    const tracks = [...canvas.captureStream(FPS).getVideoTracks()];
    if (this._bridge.audioDest) tracks.push(...this._bridge.audioDest.stream.getAudioTracks());
    else if (capture.mic) tracks.push(...capture.mic.getAudioTracks());

    // ~1 Mbps keeps 60 s near 8 MB (IndexedDB queue, upload, storage).
    const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: MIME_TYPE, videoBitsPerSecond: 1e6 });
    this.mediaRecorder = recorder;
    this.chunks = [];
    // Events from a recorder that has since been replaced (restart) are ignored.
    recorder.addEventListener('dataavailable', (event) => {
      if (this.mediaRecorder === recorder && event.data.size > 0) this.chunks.push(event.data);
    });
    recorder.addEventListener('stop', () => {
      if (this.mediaRecorder === recorder) this._finish();
    });

    recorder.start(1000);
    this.isRecording = true;
    this.isPaused = false;
    this._finished = false;
    this.elapsedMs = 0;
    this.segmentStart = Date.now();
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('pageshow', this._onPageShow);
    this._startTimers();
    if (this.onTick) this.onTick(this.getRemainingSeconds());

    dispatchCustomEvent(CONFIG.EVENTS.RECORDING_STARTED, { timestamp: this.segmentStart });
    return true;
  }

  _startTimers() {
    this._clearTimers();
    this.capTimeout = setTimeout(() => this.stopRecording(), Math.max(0, this.maxDurationMs - this.elapsedMs));
    this.timerInterval = setInterval(() => {
      this._reconcile();
      if (this.isRecording && !this.isPaused && this.onTick) this.onTick(this.getRemainingSeconds());
    }, 1000);
  }

  /**
   * Pause: the capture is gone (page left) or about to be. The recorder keeps
   * what it has, the capture and mic are released, and resume() can continue.
   */
  pause() {
    if (!this.isRecording || this.isPaused) return;
    this._bankElapsed();
    this.isPaused = true;
    this._clearTimers();
    if (this.mediaRecorder.state === 'recording') this.mediaRecorder.pause();
    this._releaseCapture();
    dispatchCustomEvent(CONFIG.EVENTS.RECORDING_PAUSED, { elapsed: this.elapsedMs });
    if (this.onPause) this.onPause();
  }

  /**
   * Continue a paused recording with a fresh capture, into the same file.
   * Needs a user gesture (the share picker). False if they cancel: it stays paused.
   */
  async resume() {
    if (!this.isRecording || !this.isPaused) return false;
    const capture = await this._acquire(this.withMic);
    if (!capture) return false;
    await this._feed(capture);
    if (this.mediaRecorder.state === 'paused') this.mediaRecorder.resume();
    this.isPaused = false;
    this.segmentStart = Date.now();
    this._startTimers();
    if (this.onTick) this.onTick(this.getRemainingSeconds());
    dispatchCustomEvent(CONFIG.EVENTS.RECORDING_RESUMED);
    return true;
  }

  /**
   * Throw the recording away and start a new one (a new share picker).
   * Handlers (onTick/onPause/onStop) stay attached.
   */
  async restartRecording() {
    const withMic = this.withMic;
    const onStop = this.onStop;
    this.cancelRecording(); // clears onStop: the discarded recording must not be handed over
    try {
      return await this.startRecording({ withMic });
    } finally {
      this.onStop = onStop; // restored only once the old recorder's late events can no longer fire it
    }
  }

  /**
   * Stop recording; onStop receives the result.
   */
  stopRecording() {
    if (!this.isRecording) return;
    this._bankElapsed();
    this.isRecording = false;
    this.isPaused = false;
    this._clearTimers();
    if (this.mediaRecorder.state !== 'inactive') this.mediaRecorder.stop();
    else this._finish(); // the browser already stopped the recorder
  }

  /**
   * Cancel recording without saving
   */
  cancelRecording() {
    this.onStop = null;
    this.stopRecording();
    this.chunks = [];
    this._cleanup();
  }

  /**
   * Make the manager's state match reality: a capture the browser ended behind
   * our back (page left, bfcache restore) must not keep showing "recording".
   */
  _reconcile() {
    const track = this.streams[0]?.getVideoTracks()[0];
    if (this.isRecording && !this.isPaused && track && track.readyState === 'ended') {
      this.pause();
    } else if (!this.isRecording && !this._finished && this.mediaRecorder && this.mediaRecorder.state === 'inactive') {
      this._finish(); // stop() was called but its event never ran
    }
  }

  _finish() {
    if (this._finished) return;
    this._finished = true;
    this._cleanup();
    dispatchCustomEvent(CONFIG.EVENTS.RECORDING_ENDED);
    if (!this.chunks.length) return;
    // Exactly MIME_TYPE, never blob.type with codecs: the presigned PUT signs this string.
    const blob = new Blob(this.chunks, { type: MIME_TYPE });
    const duration = Math.min(this.elapsedMs, this.maxDurationMs);
    dispatchCustomEvent(CONFIG.EVENTS.RECORDING_STOPPED, { duration });
    if (this.onStop) this.onStop({ blob, duration, size: blob.size });
  }

  _bankElapsed() {
    if (this.segmentStart) this.elapsedMs += Date.now() - this.segmentStart;
    this.segmentStart = null;
  }

  getElapsedMs() {
    return this.elapsedMs + (this.segmentStart ? Date.now() - this.segmentStart : 0);
  }

  getRemainingSeconds() {
    return Math.max(0, Math.ceil((this.maxDurationMs - this.getElapsedMs()) / 1000));
  }

  _clearTimers() {
    clearTimeout(this.capTimeout);
    clearInterval(this.timerInterval);
    this.capTimeout = null;
    this.timerInterval = null;
  }

  /**
   * Stop every live capture track (screen and mic), so the browser's sharing
   * indicator goes away. The bridge stays, for a later resume().
   */
  _releaseCapture() {
    this.streams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
    this.streams = [];
    const b = this._bridge;
    if (!b) return;
    clearInterval(b.drawTimer);
    b.drawTimer = null;
    b.video.srcObject = null;
    if (b.micSource) {
      try { b.micSource.disconnect(); } catch (error) { /* already disconnected */ }
      b.micSource = null;
    }
  }

  /**
   * End of the session: captures and the bridge.
   */
  _cleanup() {
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('pageshow', this._onPageShow);
    this._clearTimers();
    this._releaseCapture();
    if (this._bridge?.audioCtx) this._bridge.audioCtx.close().catch(() => {});
    this._bridge = null;
  }

  destroy() {
    this.cancelRecording();
    this.mediaRecorder = null;
  }
}

export { RecordingManager, MAX_DURATION_MS };
