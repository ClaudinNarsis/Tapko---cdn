import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RecordingManager, MAX_DURATION_MS } from '../src/managers/RecordingManager.js';
import { CONFIG } from '../src/config.js';

// Minimal MediaRecorder / MediaStream fakes: jsdom has neither.
class FakeRecorder {
  constructor() { this.state = 'inactive'; this.listeners = {}; FakeRecorder.last = this; }
  static isTypeSupported(type) { return type === 'video/webm'; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  start() { this.state = 'recording'; }
  pause() { this.state = 'paused'; }
  resume() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    (this.listeners.dataavailable || []).forEach(fn => fn({ data: new Blob(['x']) }));
    (this.listeners.stop || []).forEach(fn => fn());
  }
}

function fakeStream() {
  const track = { stop: vi.fn(), addEventListener: vi.fn(), readyState: 'live' };
  return { track, getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [track] };
}

describe('RecordingManager', () => {
  let captures; // every stream getDisplayMedia handed out, in order
  const proto = { ctx: HTMLCanvasElement.prototype.getContext, cap: HTMLCanvasElement.prototype.captureStream, play: HTMLMediaElement.prototype.play };

  beforeEach(() => {
    vi.useFakeTimers();
    captures = [];
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', class { constructor(tracks) { this.tracks = tracks; } });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: vi.fn(async () => { const s = fakeStream(); captures.push(s); return s; }),
        getUserMedia: vi.fn()
      }
    });
    // jsdom has no canvas or media playback: the recorder records a canvas bridge.
    HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
    HTMLCanvasElement.prototype.captureStream = () => ({ getVideoTracks: () => [{ kind: 'video' }] });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    HTMLCanvasElement.prototype.getContext = proto.ctx;
    HTMLCanvasElement.prototype.captureStream = proto.cap;
    HTMLMediaElement.prototype.play = proto.play;
  });

  const started = async (handlers = {}) => {
    const rm = new RecordingManager();
    rm.onStop = handlers.onStop || vi.fn();
    rm.onPause = handlers.onPause || vi.fn();
    await rm.startRecording();
    return rm;
  };

  describe('60 s cap', () => {
    it('auto-stops at 60 s, hands over a video/webm blob and releases the screen', async () => {
      const onStop = vi.fn();
      const ticks = [];
      const rm = new RecordingManager();
      rm.onStop = onStop;
      rm.onTick = (s) => ticks.push(s);

      expect(await rm.startRecording()).toBe(true);
      expect(ticks[0]).toBe(60);

      vi.advanceTimersByTime(MAX_DURATION_MS - 1);
      expect(rm.isRecording).toBe(true);
      expect(onStop).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(rm.isRecording).toBe(false);
      expect(onStop).toHaveBeenCalledTimes(1);
      const { blob, duration } = onStop.mock.calls[0][0];
      expect(blob.type).toBe('video/webm');
      expect(duration).toBeLessThanOrEqual(MAX_DURATION_MS);
      expect(captures[0].track.stop).toHaveBeenCalled();
      expect(MAX_DURATION_MS).toBe(60000);
    });

    it('uses the plan cap passed in (Pro 120 s)', async () => {
      const onStop = vi.fn();
      const rm = new RecordingManager(120000);
      rm.onStop = onStop;
      await rm.startRecording();
      expect(rm.getRemainingSeconds()).toBe(120);
      vi.advanceTimersByTime(119999);
      expect(rm.isRecording).toBe(true);
      vi.advanceTimersByTime(1);
      expect(rm.isRecording).toBe(false);
      expect(onStop.mock.calls[0][0].duration).toBeLessThanOrEqual(120000);
    });

    it('records without narration when the mic is denied', async () => {
      navigator.mediaDevices.getUserMedia.mockRejectedValue(new Error('denied'));
      const rm = new RecordingManager();
      expect(await rm.startRecording({ withMic: true })).toBe(true);
      expect(rm.isRecording).toBe(true);
    });

    it('returns false when the share picker is cancelled', async () => {
      navigator.mediaDevices.getDisplayMedia.mockRejectedValue(new Error('NotAllowedError'));
      const rm = new RecordingManager();
      expect(await rm.startRecording()).toBe(false);
      expect(rm.isRecording).toBe(false);
    });

    it('announces the end of a recording even when it is cancelled', async () => {
      const ended = vi.fn();
      window.addEventListener(CONFIG.EVENTS.RECORDING_ENDED, ended);
      const rm = await started();
      rm.cancelRecording();
      expect(ended).toHaveBeenCalledTimes(1);
      window.removeEventListener(CONFIG.EVENTS.RECORDING_ENDED, ended);
    });

    it('treats the browser "Stop sharing" button as finishing, not pausing', async () => {
      const onStop = vi.fn();
      const rm = await started({ onStop });
      captures[0].track.addEventListener.mock.calls.find(c => c[0] === 'ended')[1]();
      expect(rm.isRecording).toBe(false);
      expect(onStop).toHaveBeenCalledTimes(1);
    });
  });

  describe('pause and resume (page left and returned to)', () => {
    it('pauses on pagehide: keeps the recording, releases the capture, stops the clock', async () => {
      const onPause = vi.fn();
      const onStop = vi.fn();
      const rm = await started({ onPause, onStop });
      vi.advanceTimersByTime(10000);
      window.dispatchEvent(new Event('pagehide'));

      expect(rm.isRecording).toBe(true);
      expect(rm.isPaused).toBe(true);
      expect(onPause).toHaveBeenCalledTimes(1);
      expect(FakeRecorder.last.state).toBe('paused');
      expect(captures[0].track.stop).toHaveBeenCalled();
      expect(rm.getRemainingSeconds()).toBe(50);

      vi.advanceTimersByTime(5 * MAX_DURATION_MS); // time away does not count, and never hits the cap
      expect(rm.isPaused).toBe(true);
      expect(rm.getRemainingSeconds()).toBe(50);
      expect(onStop).not.toHaveBeenCalled();
    });

    it('resumes into the same recording with a fresh capture; paused time is not recorded', async () => {
      const onStop = vi.fn();
      const rm = await started({ onStop });
      const recorder = FakeRecorder.last;
      vi.advanceTimersByTime(10000);
      window.dispatchEvent(new Event('pagehide'));
      vi.advanceTimersByTime(100000);

      expect(await rm.resume()).toBe(true);
      expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledTimes(2);
      expect(rm.isPaused).toBe(false);
      expect(FakeRecorder.last).toBe(recorder); // same recorder, so one valid file
      expect(recorder.state).toBe('recording');

      vi.advanceTimersByTime(5000);
      rm.stopRecording();
      expect(onStop).toHaveBeenCalledTimes(1);
      expect(onStop.mock.calls[0][0].duration).toBe(15000);
    });

    it('applies the 60 s cap to recorded time across a pause', async () => {
      const onStop = vi.fn();
      const rm = await started({ onStop });
      vi.advanceTimersByTime(40000);
      window.dispatchEvent(new Event('pagehide'));
      await rm.resume();
      vi.advanceTimersByTime(19999);
      expect(rm.isRecording).toBe(true);
      vi.advanceTimersByTime(1);
      expect(rm.isRecording).toBe(false);
      expect(onStop).toHaveBeenCalledTimes(1);
    });

    it('stays paused when the share picker is cancelled on resume', async () => {
      const rm = await started();
      window.dispatchEvent(new Event('pagehide'));
      navigator.mediaDevices.getDisplayMedia.mockRejectedValue(new Error('NotAllowedError'));
      expect(await rm.resume()).toBe(false);
      expect(rm.isPaused).toBe(true);
    });

    it('Stop while paused hands over what was captured', async () => {
      const onStop = vi.fn();
      const rm = await started({ onStop });
      vi.advanceTimersByTime(7000);
      window.dispatchEvent(new Event('pagehide'));
      rm.stopRecording();
      expect(onStop).toHaveBeenCalledTimes(1);
      expect(onStop.mock.calls[0][0].duration).toBe(7000);
      expect(rm.isRecording).toBe(false);
    });

    it('restart throws the old recording away and starts a new one', async () => {
      const onStop = vi.fn();
      const rm = await started({ onStop });
      const first = FakeRecorder.last;
      vi.advanceTimersByTime(20000);
      window.dispatchEvent(new Event('pagehide'));

      expect(await rm.restartRecording()).toBe(true);
      expect(FakeRecorder.last).not.toBe(first);
      expect(onStop).not.toHaveBeenCalled(); // the discarded one is never handed over
      expect(rm.isPaused).toBe(false);
      expect(rm.getRemainingSeconds()).toBe(60);

      vi.advanceTimersByTime(3000);
      rm.stopRecording();
      expect(onStop).toHaveBeenCalledTimes(1);
      expect(onStop.mock.calls[0][0].duration).toBe(3000);
    });

    it('pauses (not stops) when the capture ended behind our back, noticed on pageshow', async () => {
      const onPause = vi.fn();
      const rm = await started({ onPause });
      captures[0].track.readyState = 'ended'; // bfcache: ended, and no "ended" event reached us
      window.dispatchEvent(new Event('pageshow'));
      expect(rm.isPaused).toBe(true);
      expect(onPause).toHaveBeenCalledTimes(1);
    });

    it('notices an ended capture on its own through the once-a-second check', async () => {
      const rm = await started();
      captures[0].track.readyState = 'ended';
      vi.advanceTimersByTime(1000);
      expect(rm.isPaused).toBe(true);
    });
  });
});
