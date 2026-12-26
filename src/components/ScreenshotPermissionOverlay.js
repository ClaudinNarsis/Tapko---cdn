/**
 * Screenshot Permission Overlay
 * Shows user-friendly message while browser prompts for screen capture permission,
 * or while the fallback DOM-capture + server render is in progress.
 */

export class ScreenshotPermissionOverlay {
  /** How long the capture runs before the skip link and Esc are offered. */
  static SKIP_DELAY_MS = 3000;
  /** How long the "no screenshot" notice stays up. */
  static NOTICE_MS = 3000;

  constructor(parentRoot) {
    this.parentRoot = parentRoot;
    this.overlay = null;
    this._onSkip = null;
    this._skipTimer = null;
    this._onKeyDown = null;
    this._noticeTimer = null;
  }

  show() {
    this.overlay = document.createElement('div');
    this.overlay.className = 'screenshot-permission-overlay';
    this.overlay.innerHTML = `
      <div class="screenshot-permission-content">
        <div class="screenshot-permission-icon">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect>
            <line x1="8" y1="21" x2="16" y2="21"></line>
            <line x1="12" y1="17" x2="12" y2="21"></line>
          </svg>
        </div>
        <h3 class="screenshot-permission-title">Screenshot Permission Needed</h3>
        <p class="screenshot-permission-description">
          We need to capture a screenshot of your current view to include with your feedback.
          This helps us understand and fix the issue you're reporting.
        </p>
        <p class="screenshot-permission-instruction">
          Please click <strong>"Allow"</strong> in the browser prompt to continue.
        </p>
        <div class="screenshot-permission-loader">
          <div class="spinner"></div>
          <span>Waiting for permission...</span>
        </div>
      </div>
    `;

    this.parentRoot.appendChild(this.overlay);
  }

  /**
   * Switch the overlay into "capturing via fallback" mode.
   * Called after getDisplayMedia is denied and the DOM-serialization path starts.
   * Blocks all interaction so the user can't click anything during the capture,
   * except the skip link (and Esc) that appear after SKIP_DELAY_MS (#162).
   *
   * @param {Object} [opts]
   * @param {Function} [opts.onSkip] - Called once when the user skips the capture.
   *   Without it, no skip link is offered.
   * @param {string} [opts.skipLabel] - Text of the skip link.
   */
  showCapturing({ onSkip = null, skipLabel = 'Skip screenshot' } = {}) {
    if (!this.overlay) {
      // Overlay wasn't shown yet (browser silently denied before the prompt appeared)
      this.show();
    }

    const content = this.overlay.querySelector('.screenshot-permission-content');
    if (!content) return;

    content.innerHTML = `
      <div class="screenshot-permission-icon screenshot-permission-icon--capturing">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"></circle>
          <path d="M8 12l3 3 5-5" stroke-linecap="round" stroke-linejoin="round"></path>
        </svg>
      </div>
      <h3 class="screenshot-permission-title">Capturing Screenshot…</h3>
      <p class="screenshot-permission-description">
        Please wait while we capture your screen. This may take a few seconds.
        Do not close or navigate away from this page.
      </p>
      <div class="screenshot-permission-loader" role="status" aria-live="polite">
        <div class="spinner"></div>
        <span class="screenshot-capturing-status">Preparing page…</span>
      </div>
      <button type="button" class="screenshot-capturing-skip" hidden></button>
    `;

    if (!onSkip) return;
    this._onSkip = onSkip;
    const skipBtn = content.querySelector('.screenshot-capturing-skip');
    skipBtn.textContent = skipLabel;
    skipBtn.addEventListener('click', () => this._skip());

    this._skipTimer = setTimeout(() => {
      this._skipTimer = null;
      if (!this.overlay) return;
      skipBtn.hidden = false;
      // Capture phase on window so the card's own Esc handling never sees it.
      this._onKeyDown = (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        this._skip();
      };
      window.addEventListener('keydown', this._onKeyDown, true);
    }, ScreenshotPermissionOverlay.SKIP_DELAY_MS);
  }

  /** Run the skip callback at most once, then show that the capture is being stopped. */
  _skip() {
    const cb = this._onSkip;
    if (!cb) return;
    this._onSkip = null;
    this._clearSkip();
    this.updateStatus('Skipping screenshot…');
    const btn = this.overlay?.querySelector('.screenshot-capturing-skip');
    if (btn) btn.hidden = true;
    cb();
  }

  _clearSkip() {
    if (this._skipTimer) {
      clearTimeout(this._skipTimer);
      this._skipTimer = null;
    }
    if (this._onKeyDown) {
      window.removeEventListener('keydown', this._onKeyDown, true);
      this._onKeyDown = null;
    }
  }

  /**
   * Replace the blocking overlay with a short, non-blocking notice that the
   * capture produced no screenshot, then remove it (#162).
   * @param {string} text
   */
  showNotice(text) {
    this._clearSkip();
    this._onSkip = null;
    if (!this.overlay) this.show();
    this.overlay.classList.add('screenshot-permission-overlay--notice');
    const content = this.overlay.querySelector('.screenshot-permission-content');
    if (content) {
      content.setAttribute('role', 'status');
      content.setAttribute('aria-live', 'polite');
      content.textContent = text;
    }
    this._noticeTimer = setTimeout(() => this.hide(), ScreenshotPermissionOverlay.NOTICE_MS);
  }

  /**
   * Update the status text shown below the spinner during fallback capture.
   * @param {string} text
   */
  updateStatus(text) {
    if (!this.overlay) return;
    const el = this.overlay.querySelector('.screenshot-capturing-status');
    if (el) el.textContent = text;
  }

  hide() {
    this._clearSkip();
    this._onSkip = null;
    if (this._noticeTimer) {
      clearTimeout(this._noticeTimer);
      this._noticeTimer = null;
    }
    if (this.overlay && this.overlay.parentNode) {
      this.overlay.parentNode.removeChild(this.overlay);
      this.overlay = null;
    }
  }

  destroy() {
    this.hide();
  }
}
