/**
 * Comment Card Component
 * Manages individual comment bubble UI with drawing support
 *
 * Features:
 * - Simple bubble UI that opens immediately next to tap point
 * - Includes "Draw on page" button
 * - Minimizes to floating pill when drawing
 * - Auto-focus on open
 * - ESC to cancel, Enter to submit
 */

import { CONFIG } from '../config.js';
import { RecordingManager } from '../managers/RecordingManager.js';
import { logManager } from '../managers/LogManager.js';
import { networkLogManager } from '../managers/NetworkLogManager.js';
import debugLogger from '../utils/DebugLogger.js';
import {
  dataURLToBlob,
  captureScreenshot,
  generateThumbnail,
  getRenderParams,
  renderParamsMatchPage,
  renderURLImage,
  compositeWidgetOverlay,
  captureDOMScreenshot,
  urlCaptureSkipReason,
  markUrlCaptureFailed,
  _snapshotDOM
} from '../utils/screenshot.js';
import { toAnchorCoords } from '../utils/anchorCoords.js';
import { withWebmDuration } from '../utils/webmDuration.js';

// Scribble (squiggle) icon for the Draw button, record dot for Record.
const SCRIBBLE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17c3-7 5-7 7-3s4 4 6-3 3-6 5-3"/></svg>';
const RECORD_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5" fill="currentColor"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
const drawButtonInner = (hasDrawing) => `${SCRIBBLE_ICON}${hasDrawing ? 'Edit drawing' : 'Draw'}`;
import {
  createElement,
  removeElement,
  sanitizeHTML,
  dispatchCustomEvent,
  getFeedbackPosition,
  getBrowserInfo,
  getCurrentBreakpoint
} from '../utils/dom.js';
import {
  parsePriorityCommand,
  detectPriorityCommand,
  matchInProgressCommand,
  completeInProgressCommand,
} from '../utils/priorityCommand.js';

const PRIORITY_CHIP_LABEL = { high: 'High priority', medium: 'Medium priority', low: 'Low priority' };
const PRIORITY_SUGGEST_LABEL = { high: 'High', medium: 'Medium', low: 'Low' };

// Screenshot timing: start rendering shortly after the card opens; at submit wait this long at most.
const PRECAPTURE_DELAY_MS = 1000;
const SUBMIT_CAPTURE_WAIT_MS = 1500;

class CommentCard {
  // options.renderMode: 'url' (default) | 'html' — auth-redirect render-mode
  // plan. 'html' means the project's creation-time/re-check render already
  // detected an auth-wall or redirect for this project's URL, so
  // captureScreenshot() should skip the URL-navigation attempt entirely and
  // go straight to DOM serialization (see screenshot.js). Undefined/'url'
  // preserves today's URL-first behavior unchanged.
  // options.placeholderText / options.submitButtonText: per-project custom
  // widget copy (widget-copy plan) — undefined/empty falls back to
  // CONFIG.DEFAULTS at render time, applied via imperative DOM property
  // assignment only (never string-interpolated into innerHTML — see the XSS
  // fix in _createCard()/_renderBubbleContent()).
  // options.screenshotMode: 'auto' (default) | 'local' — user-set override,
  // independent of renderMode above. 'local' means captureScreenshot() skips
  // the server-side renderer entirely (both URL-navigation and DOM
  // serialization) and captures via the browser's own getDisplayMedia
  // instead — for projects whose page the renderer can never reach.
  // options.anchorEl / options.anchorBasis: when present, the comment's stored
  // position is measured against that element instead of the document — see
  // utils/anchorCoords.js. Set by alwaysOn surfaces (Tapko's canvas page).
  constructor(target, coordinates, apiClient, shadowRoot = document.body, pinManager = null, options = {}) {
    const {
      renderMode = 'url',
      screenshotMode = 'auto',
      placeholderText,
      submitButtonText,
      showBranding = false,
      maxRecordingSeconds,
      anchorEl = null,
      anchorBasis = 0,
      surface = null
    } = options;
    this.target = target;
    this.coordinates = coordinates;
    this.apiClient = apiClient;
    this.shadowRoot = shadowRoot;
    this.pinManager = pinManager; // NEW: Pin manager for persistent pins
    // An anchored surface (Tapko's canvas page) is never publicly renderable:
    // URL navigation would load the auth-gated canvas page and capture a blank
    // white screen. Always serialize the live DOM instead.
    this.renderMode = anchorEl ? 'html' : renderMode;
    this.screenshotMode = screenshotMode;
    this.placeholderText = placeholderText;
    this.submitButtonText = submitButtonText;
    this.showBranding = showBranding === true;
    this.anchorEl = anchorEl;
    this.anchorBasis = anchorBasis;
    this.surface = surface;
    this.feedbackWidget = null; // NEW: Feedback widget reference for hiding during screenshot
    this.card = null;
    this.pinMarker = null;
    this.draftPinId = null; // NEW: Track draft pin ID
    // Plan cap in seconds. 0 = no recording on this plan; absent (old backend) = default 60 s.
    this.recordingEnabled = maxRecordingSeconds !== 0;
    this.recordingManager = new RecordingManager(
      Number.isFinite(maxRecordingSeconds) && maxRecordingSeconds > 0 ? maxRecordingSeconds * 1000 : undefined
    );
    this.selectedEmoji = null;
    this.isSubmitting = false;
    this.isMinimized = false;
    this.drawingData = null;
    this.screenshot = null;  // For backward compatibility (will be set to merged or unmerged)
    this.thumbnail = null;
    this.screenshotMetadata = null;
    // NEW: Separate storage for unmerged screenshot and annotation data
    this.screenshotDataURL = null;  // Unmerged screenshot for editing
    this.annotationData = null;     // {paths, strokeColor, strokeWidth}

    // Priority "/" in-progress suggestion dropdown state (see
    // _updatePriorityDropdown / _renderPriorityDropdown).
    this._priorityDropdownOpen = false;
    this._priorityDropdownMatches = [];
    this._priorityDropdownHighlight = -1;

    // Attached screen recording: { blob, duration } (RecordingManager.onStop)
    this.recording = null;

    // Callbacks
    this.onDrawRequested = null;
    this.screenshotProvider = null; // NEW: Callback to get current screenshot from background
    this.onSuccess = null; // NEW: Callback for successful submission

    // Scroll handler
    this.scrollHandler = null;

    // Screenshot pre-capture (URL render mode): started ~1s after open or on
    // the first keystroke so submit rarely has to wait for the renderer.
    this._precapture = null;      // { params, ctrl, promise }
    this._precaptureTimer = null;

    // Store initial offset from element (click position relative to element)
    const targetRect = target.getBoundingClientRect();
    this.clickOffsetX = coordinates.x - targetRect.left;
    this.clickOffsetY = coordinates.y - targetRect.top;

    this._init();
  }

  /**
   * Initialize comment card
   */
  _init() {
    this._createPinMarker();
    this.card = this._createCard();
    this._positionCard();
    this._attachEventListeners();
    this._setupScrollListener();
    this._show();
    this._precaptureTimer = setTimeout(() => this._startPrecapture(), PRECAPTURE_DELAY_MS);
  }

  /**
   * Create pin marker at tap location (draft pin - temporary)
   */
  _createPinMarker() {
    // Create draft pin with special styling
    this.pinMarker = createElement('div', `${CONFIG.CLASS_PREFIX}comment-pin ${CONFIG.CLASS_PREFIX}draft`);
    this.pinMarker.style.position = 'absolute';

    // Position at exact client location (shadow host is fixed/full-screen)
    this.pinMarker.style.left = `${this.coordinates.x}px`;
    this.pinMarker.style.top = `${this.coordinates.y}px`;
    this.pinMarker.style.zIndex = CONFIG.UI.zIndex;

    // Generate draft pin ID
    this.draftPinId = `draft-${Date.now()}`;

    // Append to shadow root
    this.shadowRoot.appendChild(this.pinMarker);
  }

  /**
   * Setup scroll listener to update positions
   */
  _setupScrollListener() {
    if (this.screenshotProvider) return; // Static background, no need to follow scroll

    this.scrollHandler = () => {
      this._updatePositions();
    };

    window.addEventListener('scroll', this.scrollHandler, { passive: true });
    window.addEventListener('resize', this.scrollHandler, { passive: true });
  }

  /**
   * Update pin and card positions on scroll
   */
  _updatePositions() {
    if (!this.target || !this.pinMarker) return;

    const targetRect = this.target.getBoundingClientRect();

    // Update pin marker position relative to viewport (shadow host is fixed)
    this.pinMarker.style.left = `${targetRect.left + this.clickOffsetX}px`;
    this.pinMarker.style.top = `${targetRect.top + this.clickOffsetY}px`;

    // Update card position if not minimized
    if (!this.isMinimized && this.card) {
      this._positionCard();
    }
  }

  /**
   * Create card DOM structure
   */
  _createCard() {
    const card = createElement('div', `${CONFIG.CLASS_PREFIX}comment-card-v2`);

    // placeholder/submit-button text are NOT interpolated here — custom
    // widget copy is untrusted per-project data and must be applied via
    // imperative DOM property assignment below, never string-interpolated
    // into innerHTML (sanitizeHTML() doesn't escape quotes, so interpolation
    // here would be exploitable stored XSS reaching every site visitor).
    card.innerHTML = `
      <div class="${CONFIG.CLASS_PREFIX}comment-bubble">
        <textarea
          class="${CONFIG.CLASS_PREFIX}comment-textarea"
          rows="3"
          maxlength="500"
        ></textarea>
        <ul class="${CONFIG.CLASS_PREFIX}priority-suggest" hidden role="listbox" aria-label="Priority suggestions"></ul>
        <div class="${CONFIG.CLASS_PREFIX}comment-command-row">
          <span class="${CONFIG.CLASS_PREFIX}priority-chip" hidden></span>
          <div class="${CONFIG.CLASS_PREFIX}comment-micro-label">Tip: /high /medium /low sets priority</div>
        </div>
        <div class="${CONFIG.CLASS_PREFIX}attach-row">
          <button type="button" class="${CONFIG.CLASS_PREFIX}btn-draw">${drawButtonInner(false)}</button>
          ${this.recordingEnabled && RecordingManager.isSupported() ? `<div class="${CONFIG.CLASS_PREFIX}record-row"></div>` : ''}
        </div>
        <div class="${CONFIG.CLASS_PREFIX}comment-actions">
          <button type="button" class="${CONFIG.CLASS_PREFIX}btn-cancel">Cancel</button>
          <button type="button" class="${CONFIG.CLASS_PREFIX}btn-submit"></button>
        </div>
      </div>
    `;

    this._applyWidgetCopy(card);

    // Append to shadow root
    this.shadowRoot.appendChild(card);
    return card;
  }

  /**
   * Apply custom widget copy (placeholder/submit-button text) via imperative
   * DOM property assignment. Shared by _createCard() and
   * _renderBubbleContent() so both render call sites stay in sync — a
   * previous version of this feature covered only the first, letting custom
   * copy silently revert to default after drawing/minimize-restore.
   */
  _applyWidgetCopy(root) {
    const textarea = root.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    if (textarea) {
      textarea.placeholder = this.placeholderText || CONFIG.DEFAULTS.commentPlaceholderText;
    }
    const submitBtn = root.querySelector(`.${CONFIG.CLASS_PREFIX}btn-submit`);
    if (submitBtn) {
      submitBtn.textContent = this.submitButtonText || CONFIG.DEFAULTS.submitButtonText;
    }
    // Free-plan "Powered by tapko" link (backend sets showBranding only for Free owners).
    if (this.showBranding) {
      const link = createElement('a', `${CONFIG.CLASS_PREFIX}powered-by`);
      link.href = 'https://tapko.app/for/clients?utm_source=widget&utm_medium=powered_by';
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Powered by tapko';
      (root.querySelector(`.${CONFIG.CLASS_PREFIX}comment-bubble`) || root).appendChild(link);
    }
  }

  /**
   * Position card next to pin marker
   */
  _positionCard() {
    requestAnimationFrame(() => {
      const cardWidth = this.card.offsetWidth || CONFIG.UI.cardMinWidth;
      const cardHeight = this.card.offsetHeight || 150;

      const targetRect = this.target.getBoundingClientRect();

      // Calculate position relative to viewport (shadow host is fixed)
      const clickAbsoluteX = targetRect.left + this.clickOffsetX;
      const clickAbsoluteY = targetRect.top + this.clickOffsetY;

      // Position card next to click location
      let left = clickAbsoluteX + 10;
      let top = clickAbsoluteY;

      // Adjust if overflowing viewport
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;

      if (left + cardWidth > viewportWidth) {
        left = clickAbsoluteX - cardWidth - 10;
      }

      if (top + cardHeight > viewportHeight) {
        top = viewportHeight - cardHeight - 10;
      }

      if (left < 10) left = 10;
      if (top < 10) top = 10;

      this.card.style.position = 'absolute';
      this.card.style.left = `${left}px`;
      this.card.style.top = `${top}px`;
      this.card.style.zIndex = CONFIG.UI.zIndex;
    });
  }

  /**
   * Show card with animation
   */
  _show() {
    requestAnimationFrame(() => {
      if (this.pinMarker) {
        this.pinMarker.classList.add(`${CONFIG.CLASS_PREFIX}visible`);
      }
      if (this.card) {
        this.card.classList.add(`${CONFIG.CLASS_PREFIX}visible`);
        this._focusTextarea();
      }
    });
  }

  /**
   * Focus textarea
   */
  _focusTextarea() {
    const textarea = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    if (textarea) textarea.focus();
  }

  /**
   * Attach event listeners
   */
  _attachEventListeners() {
    // Cancel button
    const cancelBtn = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-cancel`);
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => {
        debugLogger.logUserAction('comment-card-cancel');
        this.close();
      });
    }

    // Submit button
    const submitBtn = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-submit`);
    if (submitBtn) {
      submitBtn.addEventListener('click', () => {
        debugLogger.logUserAction('comment-card-submit-click', { hasScreenshot: !!this.screenshot, hasAnnotation: !!this.annotationData });
        this.submit();
      });
    }

    this._renderRecordRow();

    // Draw button
    const drawBtn = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-draw`);
    if (drawBtn) {
      drawBtn.addEventListener('click', () => {
        debugLogger.logUserAction('comment-card-draw-click', { hasExistingScreenshot: !!this.screenshot });
        this._handleDrawClick();
      });
    }

    // Keyboard shortcuts
    const textarea = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    if (textarea) {
      // Prevent all keyboard events from bubbling to the document
      // This stops website keyboard shortcuts from interfering with typing
      textarea.addEventListener('keydown', (e) => {
        e.stopPropagation();

        // Enter/Esc/Tab belong to the IME while it is composing (CJK etc.).
        // 229 covers Safari, which sends the confirming Enter with
        // isComposing already false (#153).
        if (e.isComposing || e.keyCode === 229) return;

        // While the priority-suggestion dropdown is open, it owns Escape,
        // Tab/Enter, and the arrow keys — closing/accepting/navigating the
        // dropdown takes priority over the textarea's own shortcuts for the
        // same keys (dismissing the card, submitting, moving the caret).
        if (this._priorityDropdownOpen) {
          if (e.key === 'Escape') {
            e.preventDefault();
            this._closePriorityDropdown();
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            this._movePriorityDropdownHighlight(1);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            this._movePriorityDropdownHighlight(-1);
            return;
          }
          if (e.key === 'Tab' || e.key === 'Enter') {
            if (this._acceptPriorityDropdownHighlight()) {
              e.preventDefault();
              return;
            }
            // No highlighted match (empty suggestion list) — fall through
            // to default Tab/Enter behavior instead of swallowing the key.
          }
        }

        if (e.key === 'Escape') {
          this.requestEscape();
        } else if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this.submit();
        }
      });

      // Also stop propagation for keyup and keypress to be thorough
      textarea.addEventListener('keyup', (e) => {
        e.stopPropagation();
      });

      textarea.addEventListener('keypress', (e) => {
        e.stopPropagation();
      });

      // Live priority chip + in-progress suggestion dropdown: update on
      // every keystroke rather than waiting for submit, so typing "/"
      // shows immediate feedback before the full word "/high" is even
      // finished (matchInProgressCommand), and finishing it shows the
      // committed chip (detectPriorityCommand) — this listener never
      // mutates textarea.value itself.
      textarea.addEventListener('input', () => {
        this._startPrecapture();
        this._updatePriorityChip(textarea.value);
        this._updatePriorityDropdown(textarea.value, textarea.selectionStart);
      });

      // Clicking/arrow-keying the caret around should re-evaluate whether
      // it's still inside a "/"-command (e.g. clicking away from "/h"
      // should close the dropdown even though the text didn't change).
      textarea.addEventListener('click', () => {
        this._updatePriorityDropdown(textarea.value, textarea.selectionStart);
      });

      // Reflect any pre-existing text (e.g. after a re-render) immediately.
      this._updatePriorityChip(textarea.value);
      this._updatePriorityDropdown(textarea.value, textarea.selectionStart);
    }

    // Clicking a suggestion in the dropdown accepts it, same as Tab/Enter.
    const dropdown = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}priority-suggest`);
    if (dropdown) {
      dropdown.addEventListener('mousedown', (e) => {
        // mousedown (not click) so this fires before the textarea's blur,
        // otherwise the dropdown would already be closed by the time click
        // fires and the suggestion would be lost.
        const item = e.target.closest(`.${CONFIG.CLASS_PREFIX}priority-suggest-item`);
        if (!item) return;
        e.preventDefault();
        this._priorityDropdownHighlight = Number(item.dataset.index);
        this._acceptPriorityDropdownHighlight();
      });
    }
  }

  /**
   * Record row (only rendered when RecordingManager.isSupported()), drawn from
   * instance state so it survives _renderBubbleContent() re-renders.
   * States: idle (Record + Mic), recording (Stop + countdown), attached.
   */
  _renderRecordRow() {
    const row = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}record-row`);
    if (!row) return;
    const p = CONFIG.CLASS_PREFIX;
    const rm = this.recordingManager;
    const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

    if (rm.isRecording && rm.isPaused) {
      // The capture ended (page left). Resume continues into the same recording.
      row.innerHTML = `<span class="${p}rec-dot ${p}rec-dot-paused" aria-hidden="true"></span>
        <span class="${p}rec-title">Recording paused</span>
        <span class="${p}rec-time" aria-live="polite">${fmt(rm.getRemainingSeconds())} left</span>
        <button type="button" class="${p}pill-btn ${p}pill-primary" data-action="resume">Resume</button>
        <button type="button" class="${p}pill-btn" data-action="restart">Restart</button>
        <button type="button" class="${p}pill-btn" data-action="finish">Stop</button>`;
      const act = (name) => row.querySelector(`[data-action="${name}"]`);
      act('resume').addEventListener('click', async () => {
        await rm.resume();
        if (this.card) this._renderRecordRow();
      });
      act('restart').addEventListener('click', async () => {
        try { await rm.restartRecording(); } catch (error) { this._showError(error.message); }
        if (this.card) this._renderRecordRow();
      });
      act('finish').addEventListener('click', () => rm.stopRecording());
    } else if (rm.isRecording) {
      row.innerHTML = `<span class="${p}rec-dot" aria-hidden="true"></span>
        <span class="${p}rec-time" aria-live="polite">${fmt(rm.getRemainingSeconds())}</span>
        <button type="button" class="${p}btn-record ${p}recording" aria-label="Stop recording"><span class="${p}stop-square" aria-hidden="true"></span>Stop</button>`;
      row.querySelector('button').addEventListener('click', () => rm.stopRecording());
    } else if (this.recording) {
      row.innerHTML = `<div class="${p}record-attached-box" role="button" tabindex="0" title="Play recording" aria-label="Play recording preview">
          <span class="${p}record-attached-icon" aria-hidden="true">${PLAY_ICON}</span>
          <span class="${p}record-attached"><b class="${p}record-attached-title">Recording attached</b><span class="${p}record-attached-time">${fmt(Math.round(this.recording.duration / 1000))} · click to preview</span></span>
          <button type="button" class="${p}remove-recording" title="Remove recording" aria-label="Remove recording">✕</button>
        </div>`;
      const box = row.querySelector(`.${p}record-attached-box`);
      box.addEventListener('click', () => this._openRecordingPreview());
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this._openRecordingPreview(); }
      });
      row.querySelector('button').addEventListener('click', (e) => {
        e.stopPropagation(); // the ✕ sits inside the clickable box
        this._closeRecordingPreview();
        this.recording = null;
        this._renderRecordRow();
      });
    } else {
      // Voice is on by default; the browser asks for the mic once, and a denied mic records without narration.
      row.innerHTML = `<button type="button" class="${p}btn-record">${RECORD_ICON}Record screen</button>`;
      row.querySelector('button').addEventListener('click', () => this._startRecording(true));
    }

    // While recording the card shrinks to a fixed top-right bar (Stop + timer).
    // The rest of the card stays in the DOM, hidden, so typed text survives.
    this.card.classList.toggle(`${p}record-mini`, rm.isRecording);
    this.card.classList.toggle(`${p}record-paused`, rm.isRecording && rm.isPaused);
    row.parentElement.classList.toggle(`${p}has-recording`, !!this.recording && !rm.isRecording);

    // Draw starts its own capture; never run both at once.
    const drawBtn = this.card.querySelector(`.${p}btn-draw`);
    if (drawBtn) drawBtn.disabled = rm.isRecording;
  }

  /**
   * Play the attached recording in a centred overlay (half the screen), with a
   * close button. Esc closes it first, before the widget's own Esc handling.
   */
  _openRecordingPreview() {
    if (!this.recording || this._recordingPreview) return;
    const p = CONFIG.CLASS_PREFIX;
    const url = URL.createObjectURL(this.recording.blob);
    const overlay = createElement('div', `${p}recording-preview`);
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Recording preview');
    overlay.innerHTML = `<div class="${p}recording-preview-frame">
        <button type="button" class="${p}recording-preview-close" aria-label="Close preview">✕</button>
        <video controls playsinline></video>
      </div>`;
    const video = overlay.querySelector('video');
    video.src = url;
    // Start playback only once metadata is settled. Autoplaying while the duration seek below
    // is in flight can leave the audio renderer broken (audio drops out on the first play).
    const play = () => video.play().catch(() => {});
    video.addEventListener('loadedmetadata', () => {
      // MediaRecorder webm has no duration header: seek to the end once so the seek bar works.
      if (video.duration === Infinity) {
        video.addEventListener('durationchange', () => {
          video.addEventListener('seeked', play, { once: true });
          video.currentTime = 0;
        }, { once: true });
        video.currentTime = 1e101;
      } else {
        play();
      }
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) this._closeRecordingPreview(); });
    overlay.querySelector(`.${p}recording-preview-close`).addEventListener('click', () => this._closeRecordingPreview());
    // Capture phase on window: runs before the widget's document-level Esc handler.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      e.preventDefault();
      this._closeRecordingPreview();
    };
    window.addEventListener('keydown', onKey, true);
    this.shadowRoot.appendChild(overlay);
    this._recordingPreview = { overlay, url, onKey };
    overlay.querySelector(`.${p}recording-preview-close`).focus();
  }

  _closeRecordingPreview() {
    const preview = this._recordingPreview;
    if (!preview) return;
    this._recordingPreview = null;
    window.removeEventListener('keydown', preview.onKey, true);
    const video = preview.overlay.querySelector('video');
    if (video) { video.pause(); video.removeAttribute('src'); }
    preview.overlay.remove();
    URL.revokeObjectURL(preview.url);
  }

  async _startRecording(withMic) {
    const rm = this.recordingManager;
    rm.onTick = (remaining) => {
      const time = this.card && this.card.querySelector(`.${CONFIG.CLASS_PREFIX}rec-time`);
      if (time) time.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
    };
    rm.onPause = () => { if (this.card) this._renderRecordRow(); };
    rm.onStop = async (result) => {
      // Give the webm a real duration (MediaRecorder leaves it out), so the preview,
      // the dashboard and downloads all know the length without seek tricks.
      const blob = await withWebmDuration(result.blob, result.duration);
      if (!this.card) return; // card closed while this ran
      this.recording = { ...result, blob, size: blob.size };
      this._renderRecordRow();
    };
    // Redraw the row on every end, including ones that hand over no recording
    // (capture ended by leaving the page), so it never keeps saying "recording".
    if (!this._onRecordingEnded) {
      this._onRecordingEnded = () => { if (this.card) this._renderRecordRow(); };
      window.addEventListener(CONFIG.EVENTS.RECORDING_ENDED, this._onRecordingEnded);
    }
    debugLogger.logUserAction('comment-card-record-click', { withMic });
    try {
      if (await rm.startRecording({ withMic })) this._renderRecordRow();
    } catch (error) {
      this._showError(error.message);
    }
  }

  /**
   * Show/hide the live priority chip based on the current textarea value.
   * Shared by both render sites via _attachEventListeners().
   */
  _updatePriorityChip(text) {
    const chip = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}priority-chip`);
    if (!chip) return;

    const label = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-micro-label`);
    const priority = detectPriorityCommand(text);
    if (priority) {
      chip.textContent = PRIORITY_CHIP_LABEL[priority];
      chip.className = `${CONFIG.CLASS_PREFIX}priority-chip ${CONFIG.CLASS_PREFIX}priority-chip--${priority}`;
      chip.hidden = false;
      if (label) label.hidden = true;
    } else {
      chip.hidden = true;
      if (label) label.hidden = false;
    }
  }

  /**
   * Show/hide/populate the "/" in-progress suggestion dropdown based on the
   * current textarea value and caret position. This is the mid-typing
   * feedback loop: /, /h, /hi all show something before the word is
   * finished, instead of the visitor typing blind until /high completes
   * and the chip (a separate, later signal) finally appears.
   */
  _updatePriorityDropdown(text, caretIndex) {
    const dropdown = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}priority-suggest`);
    if (!dropdown) return;

    const matches = matchInProgressCommand(text, caretIndex);
    if (matches === null) {
      this._closePriorityDropdown();
      return;
    }

    this._priorityDropdownOpen = true;
    this._priorityDropdownMatches = matches;
    this._priorityDropdownHighlight = matches.length > 0 ? 0 : -1;
    this._renderPriorityDropdown();
  }

  /**
   * Renders the dropdown's <li> items from current state and reflects the
   * highlighted index — split from _updatePriorityDropdown so arrow-key
   * navigation (which doesn't change the match list, only the highlight)
   * can re-render cheaply without re-running matchInProgressCommand.
   */
  _renderPriorityDropdown() {
    const dropdown = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}priority-suggest`);
    if (!dropdown) return;

    if (this._priorityDropdownMatches.length === 0) {
      dropdown.innerHTML = `<li class="${CONFIG.CLASS_PREFIX}priority-suggest-empty">No matching priority</li>`;
      dropdown.hidden = false;
      return;
    }

    dropdown.innerHTML = this._priorityDropdownMatches
      .map((priority, index) => `
        <li
          class="${CONFIG.CLASS_PREFIX}priority-suggest-item ${CONFIG.CLASS_PREFIX}priority-suggest-item--${priority}${index === this._priorityDropdownHighlight ? ` ${CONFIG.CLASS_PREFIX}priority-suggest-item--active` : ''}"
          data-index="${index}"
          role="option"
          aria-selected="${index === this._priorityDropdownHighlight}"
        >${sanitizeHTML(PRIORITY_SUGGEST_LABEL[priority])}</li>
      `)
      .join('');
    dropdown.hidden = false;
  }

  /**
   * Moves the highlighted suggestion by `delta` (1 = down, -1 = up),
   * wrapping around the ends — lets the user reach any of the (at most 3)
   * suggestions via arrow keys without typing more letters.
   */
  _movePriorityDropdownHighlight(delta) {
    const count = this._priorityDropdownMatches.length;
    if (count === 0) return;
    this._priorityDropdownHighlight = (this._priorityDropdownHighlight + delta + count) % count;
    this._renderPriorityDropdown();
  }

  /**
   * Commits the currently-highlighted suggestion into the textarea (e.g.
   * "/h" -> "/high"), closes the dropdown, and refreshes the chip so the
   * committed state is visible immediately. Returns false without mutating
   * anything if there's no highlighted match (empty "no match" state) —
   * callers use this to decide whether to preventDefault the key that
   * triggered acceptance.
   */
  _acceptPriorityDropdownHighlight() {
    const priority = this._priorityDropdownMatches[this._priorityDropdownHighlight];
    if (!priority) return false;

    const textarea = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    if (!textarea) return false;

    const { text, caretIndex } = completeInProgressCommand(textarea.value, textarea.selectionStart, priority);
    textarea.value = text;
    textarea.setSelectionRange(caretIndex, caretIndex);

    this._closePriorityDropdown();
    this._updatePriorityChip(textarea.value);
    return true;
  }

  /**
   * Hides the dropdown and clears its state. Safe to call when already
   * closed (e.g. every keystroke that isn't inside a "/"-command).
   */
  _closePriorityDropdown() {
    this._priorityDropdownOpen = false;
    this._priorityDropdownMatches = [];
    this._priorityDropdownHighlight = -1;
    const dropdown = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}priority-suggest`);
    if (dropdown) {
      dropdown.hidden = true;
      dropdown.innerHTML = '';
    }
  }

  /**
   * Handle draw button click
   * NEW: Captures screenshot FIRST, then enters drawing mode
   */
  async _handleDrawClick() {
    debugLogger.startOperation('Handle draw click');
    debugLogger.logMemory('At start of draw click');

    // Get draw button for loading state
    const drawBtn = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-draw`);

    // If we don't have a screenshot yet, capture it first
    if (!this.screenshot && this.onDrawRequested) {
      try {
        debugLogger.info('No existing screenshot, will capture new one');

        // Show loading state on button
        if (drawBtn) {
          drawBtn.disabled = true;
          drawBtn.innerHTML = `
            <svg viewBox="0 0 24 24" class="${CONFIG.CLASS_PREFIX}spinner">
              <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" opacity="0.25"/>
              <path d="M12 2 A10 10 0 0 1 22 12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>
            </svg>
            Capturing screenshot...
          `;
        }

        // First, scroll pin to center if it's not visible
        await this._scrollPinToCenter();

        // Hide card and pin marker temporarily for clean screenshot
        this.card.style.display = 'none';
        this.pinMarker.style.display = 'none';

        // Hide old history pins and view all feedbacks button during screenshot
        if (this.pinManager) {
          this.pinManager.hide();
        }
        if (this.feedbackWidget) {
          this.feedbackWidget.hide();
        }

        await new Promise(resolve => setTimeout(resolve, 50));

        try {
          debugLogger.info('Calling captureViewportScreenshot');
          // Capture screenshot of current viewport
          this._abortPrecapture(); // Draw takes its own capture
          const screenshotData = await captureScreenshot({ shadowRoot: this.shadowRoot, renderMode: this.renderMode, screenshotMode: this.screenshotMode });
          // Every capture path can fail (renderer down, payload too large, no
          // renderer on HiDPI) and return null — nothing to draw on.
          if (!screenshotData) throw new Error('No screenshot available');
          debugLogger.info('Screenshot capture returned', {
            hasDataURL: !!screenshotData.dataURL,
            dataURLLength: screenshotData.dataURL?.length
          });

          // Restore card and pin marker visibility
          this.card.style.display = '';
          this.pinMarker.style.display = '';

          // Restore old history pins and view all feedbacks button
          if (this.pinManager) {
            this.pinManager.show();
          }
          if (this.feedbackWidget) {
            this.feedbackWidget.show();
          }

          // Show processing message
          if (drawBtn) {
            drawBtn.disabled = true;
            drawBtn.innerHTML = `
              <svg viewBox="0 0 24 24" class="${CONFIG.CLASS_PREFIX}spinner">
                <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2" fill="none" opacity="0.25"/>
                <path d="M12 2 A10 10 0 0 1 22 12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>
              </svg>
              Processing screenshot...
            `;
          }

          // Resize screenshot to safe dimensions BEFORE passing to drawing canvas
          debugLogger.info('Calling _resizeScreenshotForAnnotation');
          const resizedScreenshot = await this._resizeScreenshotForAnnotation(screenshotData.dataURL);
          debugLogger.info('Resize completed', { resizedLength: resizedScreenshot.length });

          // Reset button
          if (drawBtn) {
            drawBtn.disabled = false;
            drawBtn.innerHTML = `
              ${drawButtonInner(!!this.annotationData)}
            `;
          }

          // Minimize card
          this.minimize();

          // Pass resized screenshot to drawing mode (with existing annotations if any)
          console.log('[Tapko CommentCard] Opening drawing mode with existing annotations:', this.annotationData);
          debugLogger.info('Opening drawing mode', {
            hasExistingAnnotations: !!this.annotationData,
            screenshotLength: resizedScreenshot.length
          });
          debugLogger.endOperation('Handle draw click', { success: true });
          this.onDrawRequested((drawingData) => {
            // Handle Done callback (NEW: receives unmerged data when user clicks Done)
            if (drawingData) {
              this.screenshotDataURL = drawingData.screenshotDataURL;  // Unmerged screenshot
              this.annotationData = drawingData.annotationData;        // Annotation data
              this.thumbnail = drawingData.thumbnail;                  // Merged preview
              this.screenshotMetadata = drawingData.metadata;

              console.log('[Tapko CommentCard] Annotation data saved after Done:', {
                hasAnnotations: this.annotationData?.hasAnnotations,
                pathCount: this.annotationData?.paths?.length
              });

              // For backward compatibility, set screenshot to unmerged
              this.screenshot = drawingData.screenshotDataURL;
              this.drawingData = drawingData.screenshotDataURL;
            }
            this.restore();
          }, { dataURL: resizedScreenshot, metadata: screenshotData.metadata }, this.annotationData);
        } catch (screenshotError) {
          // Restore visibility even on error
          this.card.style.display = '';
          this.pinMarker.style.display = '';

          // Restore old history pins and view all feedbacks button even on error
          if (this.pinManager) {
            this.pinManager.show();
          }
          if (this.feedbackWidget) {
            this.feedbackWidget.show();
          }

          throw screenshotError;
        }

      } catch (error) {
        debugLogger.error('Screenshot capture failed in _handleDrawClick', {
          error: error.message,
          stack: error.stack
        });
        console.error('[Tapko] Screenshot capture failed:', error);

        // Reset button on error
        if (drawBtn) {
          drawBtn.disabled = false;
          drawBtn.innerHTML = `
            ${drawButtonInner(false)}
          `;
        }

        debugLogger.endOperation('Handle draw click', { success: false, error: error.message });

        // Inline error, not alert(): a native dialog blocks the host page.
        this._showError("Couldn't capture a screenshot to draw on. You can still send your comment.");
      }
    } else if (this.onDrawRequested) {
      // Edit existing drawing - pass existing screenshot and annotation data
      console.log('[Tapko CommentCard] Reopening drawing mode with annotations:', {
        hasScreenshot: !!this.screenshotDataURL,
        hasAnnotationData: !!this.annotationData,
        pathCount: this.annotationData?.paths?.length,
        annotationData: this.annotationData
      });
      this.minimize();
      this.onDrawRequested((drawingData) => {
        if (drawingData) {
          this.screenshotDataURL = drawingData.screenshotDataURL;  // Unmerged screenshot
          this.annotationData = drawingData.annotationData;        // Annotation data
          this.thumbnail = drawingData.thumbnail;                  // Merged preview
          this.screenshotMetadata = drawingData.metadata;

          console.log('[Tapko CommentCard] Annotation data updated after reopen Done:', {
            hasAnnotations: this.annotationData?.hasAnnotations,
            pathCount: this.annotationData?.paths?.length
          });

          // For backward compatibility
          this.screenshot = drawingData.screenshotDataURL;
          this.drawingData = drawingData.screenshotDataURL;
        }
        this.restore();
      }, { dataURL: this.screenshotDataURL || this.screenshot, metadata: this.screenshotMetadata }, this.annotationData);
    }
  }

  /**
   * Minimize card to floating pill
   */
  minimize() {
    if (this.isMinimized) return;

    this.isMinimized = true;
    this.card.classList.add(`${CONFIG.CLASS_PREFIX}minimized`);
    this.card.style.display = 'none';
  }

  /**
   * Restore card from minimized state
   */
  restore() {
    if (!this.isMinimized) return;

    this.isMinimized = false;
    this.card.classList.remove(`${CONFIG.CLASS_PREFIX}minimized`);
    this.card.style.display = '';

    // Re-render bubble content
    this._renderBubbleContent();

    this._focusTextarea();
  }

  /**
   * Render or re-render the bubble content
   */
  _renderBubbleContent() {
    const bubble = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-bubble`);
    if (!bubble) return;

    const currentText = this._getCurrentText();

    // Build screenshot preview HTML if available
    let screenshotPreviewHTML = '';
    if (this.thumbnail && this.screenshotMetadata) {
      const meta = this.screenshotMetadata;
      screenshotPreviewHTML = `
        <div class="${CONFIG.CLASS_PREFIX}screenshot-preview">
          <img src="${this.thumbnail}" alt="Screenshot" />
          <span class="${CONFIG.CLASS_PREFIX}screenshot-info">
            Viewport: ${meta.viewportWidth}×${meta.viewportHeight} at scroll (${meta.scrollX}, ${meta.scrollY})
          </span>
          <button type="button" class="${CONFIG.CLASS_PREFIX}remove-screenshot" title="Remove screenshot">
            <svg viewBox="0 0 24 24" width="14" height="14">
              <path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            </svg>
          </button>
        </div>
      `;
    }

    // currentText (the visitor's own in-progress comment) and the custom
    // placeholder/submit-button copy are NOT interpolated into innerHTML —
    // all three are untrusted-origin strings (visitor input or per-project
    // settings) and must be applied via imperative DOM property assignment
    // below. Previously currentText WAS interpolated here
    // (`>${currentText}</textarea>`), which let a comment containing
    // `</textarea><img src=x onerror=...>` break out of the textarea and
    // execute — fixed as part of this same render-path rewrite.
    bubble.innerHTML = `
      <textarea
        class="${CONFIG.CLASS_PREFIX}comment-textarea"
        rows="3"
        maxlength="500"
      ></textarea>
      <ul class="${CONFIG.CLASS_PREFIX}priority-suggest" hidden role="listbox" aria-label="Priority suggestions"></ul>
      <div class="${CONFIG.CLASS_PREFIX}comment-command-row">
        <span class="${CONFIG.CLASS_PREFIX}priority-chip" hidden></span>
        <div class="${CONFIG.CLASS_PREFIX}comment-micro-label">Tip: /high /medium /low sets priority</div>
      </div>
      ${screenshotPreviewHTML}
      <div class="${CONFIG.CLASS_PREFIX}attach-row">
        ${!this.screenshotProvider ? `<button type="button" class="${CONFIG.CLASS_PREFIX}btn-draw">${drawButtonInner(!!this.drawingData)}</button>` : ''}
        ${this.recordingEnabled && RecordingManager.isSupported() ? `<div class="${CONFIG.CLASS_PREFIX}record-row"></div>` : ''}
      </div>
      <div class="${CONFIG.CLASS_PREFIX}comment-actions">
        <button type="button" class="${CONFIG.CLASS_PREFIX}btn-cancel">Cancel</button>
        <button type="button" class="${CONFIG.CLASS_PREFIX}btn-submit"></button>
      </div>
    `;

    bubble.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`).value = currentText;
    this._applyWidgetCopy(bubble);

    // Re-attach events
    this._attachEventListeners();

    // Attach remove screenshot button event if present
    if (this.thumbnail) {
      const removeBtn = bubble.querySelector(`.${CONFIG.CLASS_PREFIX}remove-screenshot`);
      if (removeBtn) {
        removeBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.drawingData = null;
          this.screenshot = null;
          this.thumbnail = null;
          this.screenshotMetadata = null;
          this._renderBubbleContent(); // Re-render without screenshot
        });
      }

      // Add click handler on thumbnail to edit annotations
      const thumbnailImg = bubble.querySelector(`.${CONFIG.CLASS_PREFIX}screenshot-preview img`);
      if (thumbnailImg) {
        thumbnailImg.style.cursor = 'pointer';
        thumbnailImg.addEventListener('click', () => {
          // Open drawing canvas with existing annotations (same as "Edit annotations" button)
          this._handleDrawClick();
        });
      }
    }
  }

  /**
   * Show fullscreen screenshot preview
   */
  _showFullscreenScreenshot() {
    if (!this.screenshot) return;

    // Create fullscreen overlay
    const overlay = createElement('div', `${CONFIG.CLASS_PREFIX}screenshot-fullscreen`);
    overlay.innerHTML = `
      <div class="${CONFIG.CLASS_PREFIX}screenshot-fullscreen-content">
        <button class="${CONFIG.CLASS_PREFIX}screenshot-close" aria-label="Close">
          <svg viewBox="0 0 24 24" width="24" height="24">
            <path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
        </button>
        <img src="${this.screenshot}" alt="Full screenshot" />
      </div>
    `;

    // Add to shadow root
    this.shadowRoot.appendChild(overlay);

    // Show with animation
    requestAnimationFrame(() => {
      overlay.classList.add(`${CONFIG.CLASS_PREFIX}visible`);
    });

    // Close handlers
    const closeBtn = overlay.querySelector(`.${CONFIG.CLASS_PREFIX}screenshot-close`);
    const closeFullscreen = () => {
      overlay.classList.remove(`${CONFIG.CLASS_PREFIX}visible`);
      setTimeout(() => {
        if (overlay.parentNode) {
          overlay.parentNode.removeChild(overlay);
        }
      }, 300);
    };

    closeBtn.addEventListener('click', closeFullscreen);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        closeFullscreen();
      }
    });

    // ESC key to close
    const handleEsc = (e) => {
      if (e.key === 'Escape') {
        closeFullscreen();
        document.removeEventListener('keydown', handleEsc);
      }
    };
    document.addEventListener('keydown', handleEsc);
  }

  /**
   * True when closing the card would throw work away: typed text, drawn
   * annotations, or an attached/active recording (#137).
   */
  hasDraft() {
    const hasText = this._getCurrentText().trim().length > 0;
    const hasAnnotations = !!(this.annotationData && (this.annotationData.hasAnnotations ?? this.annotationData.paths?.length));
    return hasText || hasAnnotations || !!this.recording || !!this.recordingManager?.isRecording;
  }

  /**
   * Esc on the card. An empty card closes at once; a card with a draft shows
   * an inline hint first and discards only on a second Esc within 2 s.
   * Returns true when the card was closed.
   */
  requestEscape() {
    if (!this.hasDraft()) {
      this.close();
      return true;
    }
    if (this._discardArmed) {
      this.close();
      return true;
    }
    this._discardArmed = true;
    const label = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-micro-label`);
    const original = label ? label.textContent : '';
    if (label) label.textContent = 'Discard comment? Esc again to discard';
    this._discardTimer = setTimeout(() => {
      this._discardArmed = false;
      this._discardTimer = null;
      const l = this.card && this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-micro-label`);
      if (l) l.textContent = original;
    }, 2000);
    return false;
  }

  /**
   * A tap elsewhere while this card holds a draft: keep the card, shake it
   * briefly and put focus back in the textarea (#137).
   */
  nudge() {
    if (typeof this.card.animate === 'function') {
      this.card.animate(
        [{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(0)' }],
        { duration: 200 }
      );
    }
    this._focusTextarea();
  }

  /**
   * Get current textarea text
   */
  _getCurrentText() {
    const textarea = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    return textarea ? textarea.value : '';
  }

  /**
   * Set draw request callback
   */
  /**
   * Set draw request callback
   */
  /**
   * The position fields this comment contributes to feedback.context.
   *
   * Anchored cards emit xPct/yPx/canvasHeight (a fraction of the anchor's width
   * plus pixels down a fixed basis) instead of commentPosition's document
   * pixels, because the anchor is an image scaled to fit the window: a document
   * pixel means a different point on it in every window size. Same field names
   * the canvas page used before the widget took this over, so existing pins
   * keep rendering.
   * @private
   */
  _positionContext() {
    if (this.anchorEl) {
      const coords = toAnchorCoords(
        this.anchorEl,
        this.coordinates.x,
        this.coordinates.y,
        this.anchorBasis
      );
      // No layout on the anchor means no honest position to record. The comment
      // still submits — losing someone's text over a geometry failure is worse
      // than a comment that lands in the list without a pin.
      if (!coords) return {};
      return {
        surface: this.surface || 'canvas',
        xPct: coords.xPct,
        yPx: coords.yPx,
        canvasHeight: coords.basis
      };
    }

    return {
      commentPosition: {
        x: this.coordinates.x + (window.pageXOffset || document.documentElement.scrollLeft),
        y: this.coordinates.y + (window.pageYOffset || document.documentElement.scrollTop)
      }
    };
  }

  setDrawCallback(callback) {
    this.onDrawRequested = callback;
  }

  /**
   * Set success callback
   */
  setOnSuccess(callback) {
    this.onSuccess = callback;
  }

  /**
   * Set screenshot provider callback
   */
  setScreenshotProvider(callback) {
    this.screenshotProvider = callback;
    this._renderBubbleContent();
  }

  /**
   * Set feedback widget reference for hiding during screenshots
   */
  setFeedbackWidget(feedbackWidget) {
    this.feedbackWidget = feedbackWidget;
  }

  /**
   * Submit comment
   */
  async submit() {
    const timingStart = performance.now();
    console.log('[Tapko] ========== QUEUED SUBMIT STARTED ==========');

    if (this.isSubmitting) return;

    const textarea = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-textarea`);
    const rawText = textarea ? textarea.value.trim() : '';

    // Parse an inline /high /medium /low command out of the text before
    // anything else touches it (title generation truncates the raw text,
    // so this must happen first or the token could leak into the title).
    const { priority, text } = parsePriorityCommand(rawText);
    this.priority = priority;

    // Validate input
    if (this.recordingManager.isRecording) {
      this._showError('Stop the recording first');
      return;
    }
    if (!text && !this.drawingData && !this.recording) {
      this._showError('Please enter a comment or add a drawing');
      return;
    }

    this.isSubmitting = true;

    try {
      // Check if queue is available (IndexedDB supported)
      const useQueue = window.Tapko?.queueManager?.initialized;

      if (useQueue) {
        // NEW QUEUED FLOW - Instant submission with background sync
        await this._submitQueued(text, textarea);
      } else {
        // LEGACY SYNCHRONOUS FLOW - Fallback for unsupported browsers
        console.warn('[Tapko] Queue not available, using legacy synchronous submission');
        this._abortPrecapture();
        await this._submitLegacy(text, textarea, timingStart);
      }

    } catch (error) {
      console.error('[Tapko] Submit error:', error);
      // Bring the card back so the error is visible
      if (this.card) this.card.style.display = '';
      this.pinMarker?.classList.remove(`${CONFIG.CLASS_PREFIX}saving`);
      this._showError('Failed to submit comment. Please try again.');
      this.isSubmitting = false;
    }
  }

  /**
   * NEW: Queued submission flow - instant with background sync
   */
  async _submitQueued(text, textarea) {
    console.log('[Tapko] Using queued submission flow...');
    const submitStart = performance.now();

    // Snapshot pin/card geometry and typed text BEFORE the loading state
    // replaces the card contents (used to composite the overlay later).
    const widgetOverlay = this._precaptureEligible() ? this._buildWidgetOverlay() : null;
    // The card is hidden right below (fast commenting), so any overlay built
    // later from live DOM would read a 0x0 rect and no text: an empty bubble.
    this._submittedCard = this._snapshotCard();

    // DOM-capture path (renderMode html, live canvas, URL capture failed here):
    // snapshot the page NOW, before the first await. The blocking capture
    // below waits on the loading state, rAF and a settle delay before it reads
    // scroll and layout, so a user who scrolls right after Submit got the
    // section they scrolled to (#125). Skipped when the pin is off screen:
    // that capture scrolls the pin into view first.
    let submitSnapshot = null;
    if (this._domCaptureAtSubmit(widgetOverlay)) {
      submitSnapshot = { snapshot: _snapshotDOM(), widgetOverlay: this._buildWidgetOverlay() };
      submitSnapshot.snapshot.catch(() => {});
    }

    // Close the card instantly; the draft pin shows a "saving" ring while the
    // screenshot/queue work finishes (no blocking text).
    this.card.style.display = 'none';
    this.pinMarker?.classList.add(`${CONFIG.CLASS_PREFIX}saving`);

    // 1. Screenshot: use an existing one, otherwise wait at most
    //    SUBMIT_CAPTURE_WAIT_MS for the pre-capture; if it is not ready the
    //    queue worker finishes it in the background (deferred).
    let deferred = null; // { captureParams, capturePromise }
    let captureOutcome = 'existing';
    if (!this.screenshot && !this._recordingReplacesCapture()) {
      if (this.screenshotProvider) {
        // Use external provider (integrated flow)
        const data = await this.screenshotProvider();
        if (data) {
          this.screenshot = data.finalScreenshot;
          this.thumbnail = data.thumbnail;
          this.screenshotMetadata = data.metadata;
        }
      } else if (widgetOverlay) {
        const res = await this._awaitPrecapture(widgetOverlay);
        captureOutcome = res.outcome;
        deferred = res.deferred;
      }
      if (!this.screenshot && !deferred && !this.screenshotProvider) {
        // DOM mode, pre-capture invalid/failed, or pin off-screen: blocking capture (time-budgeted).
        captureOutcome = captureOutcome === 'existing' ? 'blocking' : `${captureOutcome}+blocking`;
        // A submit-time snapshot is only valid on the DOM path it was taken
        // for; a pre-capture that failed or went stale here re-snapshots.
        await this._captureScreenshot(textarea, captureOutcome === 'blocking' ? submitSnapshot : null);
      }
    }
    const captureMs = performance.now() - submitStart;

    // 2. Prepare screenshot blob (UNMERGED)
    let screenshotBlob = null;
    if (this.screenshotDataURL || this.screenshot) {
      // Prefer screenshotDataURL (unmerged), fallback to screenshot for backward compat
      const dataURL = this.screenshotDataURL || this.screenshot;
      screenshotBlob = dataURLToBlob(dataURL);
      console.log('[Tapko Queue] Screenshot blob prepared (unmerged):', screenshotBlob.size, 'bytes');
    }

    // 3. Prepare logs blob
    const logsBlob = logManager.getLogsAsTextBlob();
    console.log('[Tapko Queue] Logs blob prepared:', logsBlob.size, 'bytes');

    // 3b. Prepare network logs blob
    const networkLogsBlob = networkLogManager.getNetworkLogsAsJsonBlob();
    console.log('[Tapko Queue] Network logs blob prepared:', networkLogsBlob.size, 'bytes');

    // 4. Prepare context
    const feedbackPosition = getFeedbackPosition(this.target);
    const browserInfo = getBrowserInfo();
    const breakpoint = getCurrentBreakpoint();

    const feedbackData = {
      title: this._generateFeedbackTitle(text),
      description: text, // raw; every render path escapes (PinManager, QueueViewerModal, _showQueued)
      screenshot: screenshotBlob,              // Unmerged screenshot blob
      ...(deferred ? { captureParams: deferred.captureParams } : {}),
      annotationData: this.annotationData,     // NEW: Annotation data
      logs: logsBlob,
      networkLogs: networkLogsBlob,
      video: this.recording ? this.recording.blob : null,
      usage: this._usage(!!deferred),
      context: {
        pageUrl: window.location.href,
        userAgent: navigator.userAgent,
        timestamp: new Date().toISOString(),
        viewport: this.screenshotMetadata ? {
          width: this.screenshotMetadata.viewportWidth,
          height: this.screenshotMetadata.viewportHeight,
          devicePixelRatio: this.screenshotMetadata.devicePixelRatio
        } : {
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1
        },
        browserInfo,
        breakpoint,
        feedbackPosition,
        ...this._positionContext()
      },
      idempotencyKey: `${this.apiClient.userId}-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      projectId: this.apiClient.projectId,
      userId: this.apiClient.userId,
      ...(this.priority ? { priority: this.priority } : {})
    };

    // 5. Add to queue (instant!)
    const queueId = await window.Tapko.queueManager.enqueue(
      feedbackData,
      deferred ? { capturePromise: deferred.capturePromise } : undefined
    );
    console.log('[Tapko Queue] Feedback queued successfully:', queueId);
    console.log(`[Tapko Timing] Submit to queued: ${(performance.now() - submitStart).toFixed(0)}ms (screenshot wait ${captureMs.toFixed(0)}ms, ${captureOutcome})`);

    // 8. Trigger success callback
    if (this.onSuccess) {
      setTimeout(() => this.onSuccess(), 1000); // Small delay to show success UI
    }

    // 9. Dispatch events
    dispatchCustomEvent('tapko:comment:queued', { queueId });
    dispatchCustomEvent(CONFIG.EVENTS.COMMENT_SUBMITTED, {
      queueId,
      hasText: !!text,
      hasEmoji: !!this.selectedEmoji,
      hasScreenshot: !!this.screenshot || !!deferred,
      hasDrawing: !!this.drawingData,
      hasRecording: !!this.recording,
      targetTag: this.target.tagName,
      commentLength: text.length,
      wasQueued: true
    });

    // 6. Queued bubble (card is hidden; kept so the escaped text render stays covered)
    this._showQueued();

    // 8. Close now: the real pin is already created by queue:added
    this.close(true);

    // 9. Trigger queue processing (async, non-blocking)
    setTimeout(() => {
      window.Tapko.queueManager.processQueue();
    }, 100);
  }

  /** URL render mode with a renderer, nothing captured yet, no external provider. */
  _precaptureEligible() {
    return !!CONFIG.API.rendererUrl &&
      !this.screenshotProvider &&
      this.renderMode !== 'html' &&
      this.screenshotMode !== 'local' &&
      !this.screenshot &&
      // Live canvas in view, or URL capture already failed here: the blocking
      // path goes straight to DOM capture (resn.co.nz: WebGL hero -> 422).
      !urlCaptureSkipReason(this.renderMode);
  }

  /**
   * Start rendering the page in the background while the user types. The
   * render is raw (no overlay), so it does not depend on the typed text; the
   * overlay is composited at submit time.
   */
  _startPrecapture() {
    clearTimeout(this._precaptureTimer);
    this._precaptureTimer = null;
    if (this._precapture || !this.card || !this._precaptureEligible()) return;

    const params = getRenderParams();
    const ctrl = new AbortController();
    const startedAt = performance.now();
    const promise = renderURLImage(params, ctrl.signal).then(
      image => {
        console.log(`[Tapko Timing] Pre-capture rendered in ${(performance.now() - startedAt).toFixed(0)}ms`);
        return { image };
      },
      error => ({ error })
    );
    this._precapture = { params, ctrl, promise };
  }

  /** Cancel an unfinished pre-capture (card cancelled/closed, Draw opened, legacy submit). */
  _abortPrecapture() {
    clearTimeout(this._precaptureTimer);
    this._precaptureTimer = null;
    const pre = this._precapture;
    this._precapture = null;
    if (pre) pre.ctrl.abort(new DOMException('Comment card closed', 'AbortError'));
  }

  /**
   * Resolve the screenshot for a queued submit without holding the card longer
   * than SUBMIT_CAPTURE_WAIT_MS.
   * @returns {{outcome: string, deferred: ?{captureParams: Object, capturePromise: Promise}}}
   */
  async _awaitPrecapture(widgetOverlay) {
    // A pre-capture is only valid if the page still looks like it did when it
    // started (scroll, viewport, URL) and the pin is still in view.
    if (this._precapture && (!renderParamsMatchPage(this._precapture.params) || !this._isPinVisible())) {
      this._abortPrecapture();
    }
    if (!this._precapture && !this._isPinVisible()) {
      return { outcome: 'pin-offscreen', deferred: null }; // blocking path scrolls the pin into view
    }
    if (!this._precapture) this._startPrecapture();

    // From here the pre-capture is handed off; submit owns it, cleanup must not abort it.
    const pre = this._precapture;
    this._precapture = null;

    const LATE = Symbol('late');
    const first = await Promise.race([
      pre.promise,
      new Promise(resolve => setTimeout(() => resolve(LATE), SUBMIT_CAPTURE_WAIT_MS))
    ]);

    if (first !== LATE) {
      if (first.error) {
        console.warn('[Tapko] Pre-capture failed:', first.error.message);
        markUrlCaptureFailed(first.error);
        this.renderMode = 'html'; // URL render is not working for this page: use the DOM fallback
        return { outcome: 'precapture-failed', deferred: null };
      }
      try {
        this.screenshot = await compositeWidgetOverlay(first.image, widgetOverlay);
        return { outcome: 'precapture-ready', deferred: null };
      } catch (e) {
        console.warn('[Tapko] Pre-capture overlay failed:', e.message);
        return { outcome: 'overlay-failed', deferred: null };
      }
    }

    // Not ready: let the queue worker finish it, close the card now. Snapshot
    // the DOM now so a failed render (422 flat frame, 5xx) still falls back to
    // what the user saw instead of submitting with no screenshot.
    const snapshot = _snapshotDOM();
    snapshot.catch(() => {});
    const capturePromise = pre.promise
      .then(res => {
        if (res.image) return compositeWidgetOverlay(res.image, widgetOverlay);
        console.warn('[Tapko] Deferred URL capture failed:', res.error?.message, '- falling back to DOM serialization');
        markUrlCaptureFailed(res.error);
        return captureDOMScreenshot({ snapshot, widgetOverlay }).then(r => r?.dataURL || null);
      })
      .catch(() => null);
    return {
      outcome: 'deferred',
      deferred: { captureParams: { ...pre.params, widgetOverlay }, capturePromise }
    };
  }

  /**
   * LEGACY: Original synchronous submission flow
   */
  async _submitLegacy(text, textarea, timingStart) {
    console.log('[Tapko Timing] ========== LEGACY SUBMIT STARTED ==========');

    // 0. Auto-capture screenshot if not already present
    const screenshotStart = performance.now();
    if (!this.screenshot && !this._recordingReplacesCapture()) {
      await this._captureScreenshot(textarea);
    }
    const screenshotEnd = performance.now();
    console.log(`[Tapko Timing] Screenshot capture: ${(screenshotEnd - screenshotStart).toFixed(2)}ms`);

    this._showLoading('Submitting...');

    // 1. Prepare assets
    const prepareStart = performance.now();
    const assets = {
      screenshot: null,
      logs: null
    };

    // 1a. Prepare screenshot if available (merge annotations if needed)
    if (this.screenshotDataURL || this.screenshot) {
      let screenshotBlob = dataURLToBlob(this.screenshotDataURL || this.screenshot);

      // Merge annotations if they exist
      if (this.annotationData && this.annotationData.paths && this.annotationData.paths.length > 0) {
        console.log('[Tapko Legacy] Merging', this.annotationData.paths.length, 'annotations...');
        screenshotBlob = await this._mergeAnnotationsHelper(screenshotBlob, this.annotationData);
      }

      const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.jpg`;
      assets.screenshot = { blob: screenshotBlob, fileName, type: 'image/jpeg', folder: 'screenshots' };
    }

    // 1b. Prepare logs
    const logsBlob = logManager.getLogsAsTextBlob();
    const logsFileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.txt`;
    assets.logs = { blob: logsBlob, fileName: logsFileName, type: 'text/plain', folder: 'logs' };

    // 1c. Prepare network logs
    const networkLogsBlob = networkLogManager.getNetworkLogsAsJsonBlob();
    const networkLogsFileName = `${Date.now()}-${Math.random().toString(36).substring(7)}-network.txt`;
    assets.networkLogs = { blob: networkLogsBlob, fileName: networkLogsFileName, type: 'text/plain', folder: 'logs' };

    // 1d. Screen recording
    if (this.recording) {
      assets.video = { blob: this.recording.blob, fileName: `${Date.now()}-${Math.random().toString(36).substring(7)}.webm`, type: 'video/webm', folder: 'recordings' };
    }

    const prepareEnd = performance.now();
    console.log(`[Tapko Timing] Asset preparation: ${(prepareEnd - prepareStart).toFixed(2)}ms`);

    // 2. Upload assets to S3 (in parallel for performance)
    const uploadStart = performance.now();
    const uploadedAssets = {};

    const uploadPromises = Object.entries(assets).map(async ([key, asset]) => {
      if (!asset) return null;

      try {
        const presigned = await this.apiClient.getPresignedUrl({
          folderName: asset.folder,
          fileName: asset.fileName,
          fileType: asset.type
        });

        if (!presigned || !presigned.success || !presigned.data) {
          return null;
        }

        await this.apiClient.uploadToS3(
          presigned.data.uploadUrl,
          asset.blob,
          asset.type
        );

        const uploadInfo = {
          key: presigned.data.key,
          url: presigned.data.url,
          bucket: presigned.data.bucket,
          mimeType: asset.type,
          ...(key === 'screenshot' && this.screenshotMetadata ? { metadata: this.screenshotMetadata } : {})
        };

        return { key, uploadInfo };
      } catch (e) {
        console.error(`[Tapko Upload] Failed to upload ${key}:`, e);
        return null;
      }
    });

    const uploadResults = await Promise.all(uploadPromises);
    uploadResults.forEach(result => {
      if (result && result.uploadInfo) {
        uploadedAssets[result.key] = result.uploadInfo;
      }
    });

    const uploadEnd = performance.now();
    console.log(`[Tapko Timing] Total upload time: ${(uploadEnd - uploadStart).toFixed(2)}ms`);

    // 3. Prepare final payload
    const feedbackPosition = getFeedbackPosition(this.target);
    const browserInfo = getBrowserInfo();
    const breakpoint = getCurrentBreakpoint();

    const payload = {
      title: this._generateFeedbackTitle(text),
      description: text, // raw; every render path escapes (PinManager, QueueViewerModal, _showQueued)
      assets: uploadedAssets,
      usage: this._usage(),
      context: {
        pageUrl: window.location.href,
        userAgent: navigator.userAgent,
        timestamp: new Date().toISOString(),
        viewport: this.screenshotMetadata ? {
          width: this.screenshotMetadata.viewportWidth,
          height: this.screenshotMetadata.viewportHeight,
          devicePixelRatio: this.screenshotMetadata.devicePixelRatio
        } : undefined,
        browserInfo,
        breakpoint,
        feedbackPosition,
        ...this._positionContext()
      },
      idempotencyKey: `${this.apiClient.userId}-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      projectId: this.apiClient.projectId,
      userId: this.apiClient.userId,
      ...(this.priority ? { priority: this.priority } : {})
    };

    // 4. Submit feedback
    const submitStart = performance.now();
    const response = await this.apiClient.submitFeedback(payload);
    const submitEnd = performance.now();
    console.log(`[Tapko Timing] Feedback API submission: ${(submitEnd - submitStart).toFixed(2)}ms`);

    // Show success state
    this._showSuccess(text || '(Drawing)');

    // Dispatch event
    dispatchCustomEvent(CONFIG.EVENTS.COMMENT_SUBMITTED, {
      feedbackId: response.feedbackId,
      data: payload,
      hasText: !!text,
      hasEmoji: !!this.selectedEmoji,
      hasScreenshot: !!this.screenshot,
      hasDrawing: !!this.drawingData,
      hasRecording: !!this.recording,
      targetTag: this.target.tagName,
      commentLength: text.length,
      wasQueued: false
    });

    const timingEnd = performance.now();
    console.log(`[Tapko Timing] ========== TOTAL SUBMIT TIME: ${(timingEnd - timingStart).toFixed(2)}ms ==========`);
  }

  /**
   * Check if pin marker is visible in the viewport
   */
  _isPinVisible() {
    if (!this.pinMarker) return true; // If no pin, consider it visible

    const pinRect = this.pinMarker.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Check if pin is within viewport bounds
    const isVisible = (
      pinRect.top >= 0 &&
      pinRect.left >= 0 &&
      pinRect.bottom <= viewportHeight &&
      pinRect.right <= viewportWidth
    );

    return isVisible;
  }

  /**
   * Scroll the pin marker to the center of the viewport
   * Only scrolls if pin is completely out of view
   */
  async _scrollPinToCenter() {
    if (!this.target || !this.pinMarker) return;

    // Check if pin is visible
    if (this._isPinVisible()) {
      console.log('[Tapko] Pin is visible, no scrolling needed');
      return;
    }

    console.log('[Tapko] Pin not visible, scrolling to center...');

    // Get the pin's absolute position on the page
    const targetRect = this.target.getBoundingClientRect();
    const pinAbsoluteX = targetRect.left + this.clickOffsetX + (window.pageXOffset || document.documentElement.scrollLeft);
    const pinAbsoluteY = targetRect.top + this.clickOffsetY + (window.pageYOffset || document.documentElement.scrollTop);

    // Calculate scroll position to center the pin
    const scrollX = pinAbsoluteX - (window.innerWidth / 2);
    const scrollY = pinAbsoluteY - (window.innerHeight / 2);

    // Smooth scroll to position
    window.scrollTo({
      left: scrollX,
      top: scrollY,
      behavior: 'smooth'
    });

    // Wait for scroll to complete (smooth scroll animation)
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  /**
   * Snapshot current pin and card geometry for canvas compositing.
   * Must be called while the shadow host is still visible.
   */
  _buildWidgetOverlay() {
    const overlay = {};

    // Pin centre in CSS viewport coordinates
    if (this.pinMarker) {
      const r = this.pinMarker.getBoundingClientRect();
      overlay.pinX = r.left + r.width / 2;
      overlay.pinY = r.top + r.height / 2;
    } else {
      overlay.pinX = this.coordinates.x;
      overlay.pinY = this.coordinates.y;
    }

    // Card hidden after submit: use the geometry/text frozen at submit time,
    // positioned relative to the live pin (it may have scrolled into view since).
    const sub = this._submittedCard;
    if (sub && this.card && this.card.style.display === 'none') {
      overlay.cardRect = { left: overlay.pinX + sub.dx, top: overlay.pinY + sub.dy, width: sub.width, height: sub.height };
      overlay.cardText = sub.text;
      return overlay;
    }

    // Card bounding rect
    if (this.card) {
      const r = this.card.getBoundingClientRect();
      overlay.cardRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    }

    // Comment text (trimmed, capped to avoid overflow)
    const textarea = this.card && this.card.querySelector('textarea');
    overlay.cardText = textarea ? textarea.value.trim().slice(0, 300) : '';

    return overlay;
  }

  /** Freeze card size/text and its offset from the pin, before the card is hidden. */
  _snapshotCard() {
    const o = this._buildWidgetOverlay();
    if (!o.cardRect) return null;
    return {
      dx: o.cardRect.left - o.pinX,
      dy: o.cardRect.top - o.pinY,
      width: o.cardRect.width,
      height: o.cardRect.height,
      text: o.cardText
    };
  }

  /**
   * Capture screenshot helper
   */
  /**
   * True when a queued submit will take the blocking DOM capture with the pin
   * already in view, so the page can be snapshotted at the moment of Submit.
   */
  _domCaptureAtSubmit(widgetOverlay) {
    if (widgetOverlay || this.screenshot || this.screenshotProvider || !CONFIG.API.rendererUrl) return false;
    // Local mode at DPR 1 tries getDisplayMedia first; a DOM snapshot would be wasted work.
    if (this.screenshotMode === 'local' && (window.devicePixelRatio || 1) <= 1) return false;
    return this._isPinVisible();
  }

  /**
   * @param {HTMLTextAreaElement} textarea
   * @param {?{snapshot: Promise, widgetOverlay: Object}} [atSubmit] - DOM
   *   snapshot and overlay geometry taken at the moment of Submit; used
   *   instead of re-reading the page after the waits below.
   */
  async _captureScreenshot(textarea, atSubmit = null) {
    this._showLoading('Capturing screenshot...');

    // First, scroll pin to center if it's not visible
    await this._scrollPinToCenter();

    // Set screenshot mode to clean up UI
    this.card.classList.add(`${CONFIG.CLASS_PREFIX}screenshot-mode`);

    // Hide old history pins and view all feedbacks button during screenshot
    if (this.pinManager) {
      this.pinManager.hide();
    }
    if (this.feedbackWidget) {
      this.feedbackWidget.hide();
    }

    // Handle text rendering for screenshot
    let textDiv = null;
    if (textarea) {
      textDiv = document.createElement('div');
      textDiv.className = textarea.className;
      textDiv.textContent = textarea.value;

      const style = window.getComputedStyle(textarea);
      textDiv.style.font = style.font;
      textDiv.style.lineHeight = style.lineHeight;
      textDiv.style.padding = style.padding;
      textDiv.style.minHeight = style.height;
      textDiv.style.whiteSpace = 'pre-wrap';
      textDiv.style.wordBreak = 'break-word';
      textDiv.style.color = style.color;

      textarea.parentNode.insertBefore(textDiv, textarea);
      textarea.style.display = 'none';
    }

    // Snapshot pin and card positions BEFORE the shadow host is hidden by captureViewportScreenshot.
    // These are passed as widgetOverlay so the canvas compositing step can paint them on top
    // of the captured frame without ever re-showing the shadow host (which caused GPU crashes).
    const widgetOverlay = atSubmit ? atSubmit.widgetOverlay : this._buildWidgetOverlay();

    await new Promise(resolve => requestAnimationFrame(resolve));
    await new Promise(resolve => setTimeout(resolve, 50));

    try {
      const screenshotData = await captureScreenshot({
        shadowRoot: this.shadowRoot,
        keepWidgetVisible: false,
        widgetOverlay,
        renderMode: this.renderMode,
        screenshotMode: this.screenshotMode,
        // The comment is sent either way, so say that on the skip link and
        // tell the user when it goes without a screenshot (#162).
        skipLabel: 'Send without screenshot',
        noScreenshotNotice: 'Sending without a screenshot.',
        ...(atSubmit ? { snapshot: atSubmit.snapshot } : {})
      });

      if (screenshotData) {
        this.screenshot = screenshotData.dataURL;
        this.screenshotMetadata = screenshotData.metadata;
        this.thumbnail = await generateThumbnail(this.screenshot);
      }
    } catch (e) {
      console.warn('[Tapko] Auto-screenshot failed:', e);
    } finally {
      this.card.classList.remove(`${CONFIG.CLASS_PREFIX}screenshot-mode`);

      // Restore old history pins and view all feedbacks button
      if (this.pinManager) {
        this.pinManager.show();
      }
      if (this.feedbackWidget) {
        this.feedbackWidget.show();
      }

      if (textDiv) {
        textDiv.remove();
        textarea.style.display = '';
      }
    }
  }

  /**
   * Resize screenshot to safe dimensions for annotation
   * This prevents browser crashes from overly large images
   */
  async _resizeScreenshotForAnnotation(dataURL) {
    debugLogger.startOperation('Resize screenshot for annotation');

    return new Promise((resolve, reject) => {
      const img = new Image();

      img.onload = () => {
        try {
          const maxDimension = 2048;
          const originalWidth = img.width;
          const originalHeight = img.height;

          if (originalWidth > maxDimension || originalHeight > maxDimension) {
            const scale = Math.min(maxDimension / originalWidth, maxDimension / originalHeight);
            const width = Math.floor(originalWidth * scale);
            const height = Math.floor(originalHeight * scale);

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;

            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            const resizedDataURL = canvas.toDataURL('image/jpeg', 0.9);

            // Clear handlers before nulling src to avoid spurious onerror fires
            img.onload = null;
            img.onerror = null;
            canvas.width = 0;
            canvas.height = 0;
            img.src = '';

            debugLogger.endOperation('Resize screenshot for annotation', { success: true });
            resolve(resizedDataURL);
          } else {
            // Clear handlers before nulling src to avoid spurious onerror fires
            img.onload = null;
            img.onerror = null;
            img.src = '';

            debugLogger.endOperation('Resize screenshot for annotation', { success: true, resized: false });
            resolve(dataURL);
          }
        } catch (error) {
          console.error('[Tapko] Resize failed:', error);
          debugLogger.endOperation('Resize screenshot for annotation', { success: false });
          reject(error);
        }
      };

      img.onerror = (err) => {
        console.error('[Tapko] Failed to load screenshot for resizing:', err);
        debugLogger.endOperation('Resize screenshot for annotation', { success: false });
        reject(new Error('Failed to load screenshot'));
      };

      img.src = dataURL;
    });
  }

  /**
   * Generate a feedback title from the text content
   */
  /**
   * A local capture would open a second getDisplayMedia prompt right after
   * the recording; the recording already shows the page, so skip it then.
   */
  _recordingReplacesCapture() {
    return !!this.recording && (this.screenshotMode === 'local' || !CONFIG.API.rendererUrl);
  }

  /**
   * What this feedback used. Sent to the backend for a GA4 usage event only;
   * the backend does not store it on the feedback record.
   */
  _usage(hasDeferredScreenshot = false) {
    return {
      hasAnnotation: !!(this.annotationData && this.annotationData.paths && this.annotationData.paths.length > 0),
      hasRecording: !!this.recording,
      hasScreenshot: !!this.screenshot || !!this.screenshotDataURL || hasDeferredScreenshot
    };
  }

  _generateFeedbackTitle(text) {
    if (!text) return this.recording ? 'Screen recording' : 'Drawing feedback';

    // Use first 50 characters as title
    const title = text.substring(0, 50);
    return title.length < text.length ? `${title}...` : title;
  }

  /**
   * Show loading state
   */
  _showLoading(text = 'Submitting...') {
    const submitBtn = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}btn-submit`);
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = text;
    }
  }

  /**
   * Show queued state (NEW for queued flow)
   */
  _showQueued() {
    const bubble = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-bubble`);
    const text = this._getCurrentText() || '(Drawing)';

    if (bubble) {
      bubble.innerHTML = `
        <div class="${CONFIG.CLASS_PREFIX}comment-queued">
          <div class="${CONFIG.CLASS_PREFIX}feedback-text">${sanitizeHTML(text)}</div>
          <div class="${CONFIG.CLASS_PREFIX}queued-status">
            <svg class="${CONFIG.CLASS_PREFIX}checkmark-icon" viewBox="0 0 52 52" width="52" height="52">
              <circle class="${CONFIG.CLASS_PREFIX}checkmark-circle" cx="26" cy="26" r="25" fill="none"/>
              <path class="${CONFIG.CLASS_PREFIX}checkmark-check" fill="none" d="M14.1 27.2l7.1 7.2 16.7-16.8"/>
            </svg>
          </div>
        </div>
      `;
    }
  }

  /**
   * Show success state
   */
  _showSuccess(text) {
    const bubble = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-bubble`);
    if (bubble) {
      bubble.innerHTML = `
        <div class="${CONFIG.CLASS_PREFIX}comment-success">
          <svg viewBox="0 0 24 24" width="24" height="24">
            <path d="M20 6L9 17l-5-5" stroke="#10b981" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <p>Got it. Your team will see this.</p>
        </div>
      `;
    }

    // Auto-close after 3 seconds
    setTimeout(() => this.close(true), 3000);
  }

  /**
   * Show error message
   */
  _showError(message) {
    let errorEl = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-error`);
    if (!errorEl) {
      errorEl = createElement('div', `${CONFIG.CLASS_PREFIX}comment-error`);
      const bubble = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-bubble`);
      bubble.appendChild(errorEl);
    }
    errorEl.textContent = message;

    // Auto-hide after 3 seconds
    setTimeout(() => {
      if (errorEl && errorEl.parentNode) {
        errorEl.remove();
      }
    }, 3000);
  }

  /**
   * Close comment card
   * @param {boolean} wasSubmitted - Whether the card was closed after a successful submit
   */
  close(wasSubmitted = false) {
    this._closeRecordingPreview();
    if (this._onRecordingEnded) {
      window.removeEventListener(CONFIG.EVENTS.RECORDING_ENDED, this._onRecordingEnded);
      this._onRecordingEnded = null;
    }
    // Stop recording if active
    if (this.recordingManager && this.recordingManager.isRecording) {
      this.recordingManager.cancelRecording();
    }

    // Cleanup
    this._cleanup();

    // Remove pin marker with animation
    if (this.pinMarker) {
      this.pinMarker.classList.remove(`${CONFIG.CLASS_PREFIX}visible`);
      setTimeout(() => {
        if (this.pinMarker && this.pinMarker.parentNode) {
          this.pinMarker.parentNode.removeChild(this.pinMarker);
        }
      }, 800);
    }

    // Remove card with animation
    removeElement(this.card, true);

    // Dispatch event
    dispatchCustomEvent(CONFIG.EVENTS.COMMENT_CLOSED, { wasSubmitted });
  }

  /**
   * Cleanup resources
   */
  _cleanup() {
    if (this._discardTimer) {
      clearTimeout(this._discardTimer);
      this._discardTimer = null;
    }
    this._abortPrecapture();
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
    }
    if (this.recordingManager) {
      this.recordingManager.destroy();
    }
    // Remove scroll listener
    if (this.scrollHandler) {
      window.removeEventListener('scroll', this.scrollHandler);
      window.removeEventListener('resize', this.scrollHandler);
      this.scrollHandler = null;
    }

    // Clean up screenshot data to prevent memory leaks
    this.screenshot = null;
    this.screenshotDataURL = null;
    this.thumbnail = null;
    this.screenshotMetadata = null;
    this.annotationData = null;
    this.drawingData = null;
  }

  /**
   * Destroy component
   */
  destroy() {
    this._cleanup();
    if (this.card && this.card.parentNode) {
      this.card.parentNode.removeChild(this.card);
    }
    if (this.pinMarker && this.pinMarker.parentNode) {
      this.pinMarker.parentNode.removeChild(this.pinMarker);
    }
    this.card = null;
    this.pinMarker = null;
    this.target = null;
  }

  /**
   * Prepare UI for screenshot capture
   */
  prepareForCapture() {
    if (this.card) {
      const actions = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-actions`);
      if (actions) actions.style.display = 'none';
      this.card.classList.add(`${CONFIG.CLASS_PREFIX}capture-mode`);
    }
    if (this.pinMarker) {
      // Pin should stay visible!
    }
  }

  /**
   * Restore UI after screenshot capture
   */
  restoreAfterCapture() {
    if (this.card) {
      const actions = this.card.querySelector(`.${CONFIG.CLASS_PREFIX}comment-actions`);
      if (actions) actions.style.display = '';
      this.card.classList.remove(`${CONFIG.CLASS_PREFIX}capture-mode`);
    }
  }

  /**
   * Merge annotations into screenshot (for legacy flow)
   * Returns a blob with annotations merged
   */
  async _mergeAnnotationsHelper(screenshotBlob, annotationData) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          canvas.width = img.width;
          canvas.height = img.height;

          // Draw screenshot
          ctx.drawImage(img, 0, 0);

          // Apply annotation settings
          ctx.strokeStyle = annotationData.strokeColor || '#ff0000';
          ctx.lineWidth = annotationData.strokeWidth || 2;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';

          // Scale annotation coords from drawing-canvas space → screenshot image space
          const scaleX = annotationData.canvasWidth ? img.width / annotationData.canvasWidth : 1;
          const scaleY = annotationData.canvasHeight ? img.height / annotationData.canvasHeight : 1;
          ctx.save();
          ctx.scale(scaleX, scaleY);

          // Draw each annotation
          annotationData.paths.forEach(item => {
            if (item.type === 'path' || Array.isArray(item)) {
              // Freehand path
              const path = item.type === 'path' ? item.data : item;
              if (path.length === 0) return;
              ctx.beginPath();
              ctx.moveTo(path[0].x, path[0].y);
              for (let i = 1; i < path.length; i++) {
                ctx.lineTo(path[i].x, path[i].y);
              }
              ctx.stroke();

            } else if (item.type === 'ellipse') {
              // Ellipse
              const centerX = (item.startX + item.endX) / 2;
              const centerY = (item.startY + item.endY) / 2;
              const radiusX = Math.abs(item.endX - item.startX) / 2;
              const radiusY = Math.abs(item.endY - item.startY) / 2;
              ctx.beginPath();
              ctx.ellipse(centerX, centerY, radiusX, radiusY, 0, 0, 2 * Math.PI);
              ctx.stroke();

            } else if (item.type === 'rectangle') {
              // Rectangle
              const width = item.endX - item.startX;
              const height = item.endY - item.startY;
              ctx.beginPath();
              ctx.rect(item.startX, item.startY, width, height);
              ctx.stroke();

            } else if (item.type === 'arrow') {
              // Arrow
              ctx.beginPath();
              ctx.moveTo(item.startX, item.startY);
              ctx.lineTo(item.endX, item.endY);
              ctx.stroke();

              // Draw arrowhead
              const angle = Math.atan2(item.endY - item.startY, item.endX - item.startX);
              const arrowLength = 15;
              const arrowAngle = Math.PI / 6;

              ctx.beginPath();
              ctx.moveTo(item.endX, item.endY);
              ctx.lineTo(
                item.endX - arrowLength * Math.cos(angle - arrowAngle),
                item.endY - arrowLength * Math.sin(angle - arrowAngle)
              );
              ctx.moveTo(item.endX, item.endY);
              ctx.lineTo(
                item.endX - arrowLength * Math.cos(angle + arrowAngle),
                item.endY - arrowLength * Math.sin(angle + arrowAngle)
              );
              ctx.stroke();

            } else if (item.type === 'text') {
              // Text
              ctx.font = '16px sans-serif';
              ctx.fillStyle = annotationData.strokeColor || '#ff0000';
              ctx.fillText(item.text, item.x, item.y);
            }
          });

          ctx.restore();

          // Convert to blob
          canvas.toBlob((blob) => {
            if (blob) {
              resolve(blob);
            } else {
              reject(new Error('Failed to create merged screenshot blob'));
            }
          }, 'image/jpeg', 0.85);
        };
        img.onerror = (err) => {
          reject(new Error('Failed to load screenshot image: ' + err));
        };
        img.src = e.target.result;
      };
      reader.onerror = (err) => {
        reject(new Error('Failed to read screenshot blob: ' + err));
      };
      reader.readAsDataURL(screenshotBlob);
    });
  }
}

export { CommentCard };
