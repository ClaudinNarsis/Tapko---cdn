import PinStorage from './PinStorage.js';
import { createElement } from '../utils/dom.js';
import { CONFIG, repliesLabel } from '../config.js';
import {
  getCurrentDeviceInfo,
  extractFeedbackDeviceInfo,
  calculateDeviceSimilarity,
  getHiddenFeedbackStats,
  formatHiddenFeedbackMessage
} from '../utils/deviceMatcher.js';
import { fromAnchorCoords, readAnchorCoords } from '../utils/anchorCoords.js';

/**
 * PinManager - Manages pin lifecycle (fetch, render, position, click)
 * Phase 1: Local browser only, coordinate-based positioning
 */
// Statuses meaning the feedback is done; their pins are not drawn.
const FINISHED_STATUSES = new Set(['resolved', 'closed']);

// Pins whose anchors are closer than this (viewport px) share one marker.
const GROUP_DISTANCE_PX = 16;

const STATUS_LABELS = {
  'pending': 'Pending',
  'needs_clarification': 'Needs Clarification',
  'in_progress': 'In Progress',
  'resolved': 'Resolved',
  'closed': 'Closed',
  'open': 'Open'
};

class PinManager {
  constructor(shadowRoot, apiClient, options = {}) {
    this.shadowRoot = shadowRoot;
    this.apiClient = apiClient;
    this.pinStorage = new PinStorage();
    this.pins = new Map(); // In-memory registry: id -> { data, element }
    this._groups = new Map(); // Overlapping pins: first pin's id -> member ids
    this._groupList = null; // Open group list, if any
    this.initialized = false;
    this.hiddenFeedbackStats = null; // Stats about hidden feedbacks
    this.currentDeviceInfo = null; // Current device info
    this.isPinsVisible = false; // Track whether pins should be visible
    // Anchored mode: pins are measured against one element rather than the
    // document. See utils/anchorCoords.js for why, and _isAnchored() for what
    // it switches off.
    this.anchorEl = options.anchorEl || null;
    this.anchorBasis = Number(options.anchorBasis) || 0;
    // When set, pins are selected by context.surface instead of pageUrl.
    this.surface = options.surface || null;
    // Called with a pin's queueId when the reviewer taps Retry on a "Not sent"
    // pin. Wired by the widget; absent in bare PinManager use.
    this.onRetry = options.onRetry || null;
  }

  /**
   * Mark a pin as never having reached the team ("Not sent"), or clear the
   * mark. The pin is created the moment a comment is queued, so without this a
   * comment that exhausted its retries looks exactly like a posted one.
   * @param {string} pinId
   * @param {boolean} notSent
   * @returns {boolean} true when the pin exists
   */
  setPinNotSent(pinId, notSent) {
    const pin = this.pins.get(pinId);
    if (!pin) return false;
    pin.data.notSent = !!notSent;
    this.updateAllPinPositions();
    return true;
  }

  /**
   * True when pins are positioned relative to a supplied anchor element.
   * @private
   */
  _isAnchored() {
    return !!this.anchorEl;
  }

  /**
   * Builds a pin's stored position from a feedback context, in whichever
   * coordinate system this manager is running in. One place, so the init path
   * and both queue-event paths in index.js cannot drift apart.
   * @param {Object} context - feedback.context
   * @returns {Object|null} position, or null when the context carries none
   */
  buildPosition(context) {
    if (!context) return null;

    if (this._isAnchored()) {
      const coords = readAnchorCoords(context);
      if (!coords) return null;
      return {
        xPct: coords.xPct,
        yPx: coords.yPx,
        basis: coords.basis || this.anchorBasis
      };
    }

    const commentPosition = context.commentPosition;
    if (!commentPosition || !commentPosition.x || !commentPosition.y) return null;

    return {
      documentX: commentPosition.x,
      documentY: commentPosition.y,
      viewportX: commentPosition.x,
      viewportY: commentPosition.y
    };
  }

  /**
   * Initialize PinManager on page load
   * Fetches feedbacks from backend and creates pins
   * @param {string} projectId - Project ID
   * @param {string} pageUrl - Current page URL
   */
  async init(projectId, pageUrl) {
    if (this.initialized) {
      console.log('[PinManager] Already initialized');
      return;
    }

    console.log('[PinManager] Initializing...');
    this._projectId = projectId;

    try {
      const normalizedUrl = this._normalizeUrl(pageUrl);

      // Get current device info for filtering
      this.currentDeviceInfo = getCurrentDeviceInfo();
      console.log('[PinManager] Current device:', this.currentDeviceInfo);

      // 1. Fetch all feedbacks from backend
      let backendFeedbacks = [];
      let currentRound = 1;

      try {
        const response = await this.apiClient.getFeedbacks({ projectId });
        if (response && response.data && response.data.feedbacks) {
          backendFeedbacks = response.data.feedbacks;
          // Absent from an older backend: 1 keeps every round visible.
          currentRound = response.data.currentRound || 1;
          this.currentRound = response.data.currentRound;
          console.log(`[PinManager] Fetched ${backendFeedbacks.length} feedbacks from backend`);
        }
      } catch (error) {
        console.error('[PinManager] Failed to fetch backend feedbacks:', error);
        this.initialized = true;
        return;
      }

      // 2. Select the feedbacks that belong on this surface.
      //
      // Normally that means "placed on this URL". A surface-scoped manager
      // matches context.surface instead, because the canvas page's own URL
      // (/canvas/<id>) is never where its pins were placed — they carry the
      // project's URL, the site the capture is OF.
      const feedbacksForPage = this.surface
        ? backendFeedbacks.filter(feedback => feedback.context?.surface === this.surface)
        : backendFeedbacks.filter(feedback => {
            const feedbackUrl = this._normalizeUrl(feedback.context?.pageUrl || '');
            return feedbackUrl === normalizedUrl;
          });

      console.log(`[PinManager] Found ${feedbacksForPage.length} feedbacks for current page`);

      // Finished work is not drawn. `resolved` and `closed` are the backend's
      // "done" statuses (the MCP list_feedback hides them by default too);
      // leaving them on the page buries what is still open and confuses
      // reviewers about what needs attention.
      // Earlier feedback rounds are not drawn either; they stay in the dashboard.
      // Feedback from before rounds has no `round` and counts as Round 1.
      const openFeedbacksForPage = feedbacksForPage.filter(
        feedback => !FINISHED_STATUSES.has(feedback.status)
          && (feedback.round || 1) >= currentRound
      );

      // 3. Filter feedbacks based on device compatibility.
      //
      // Skipped entirely when anchored. The filter scores a feedback's recorded
      // viewport against this browser's window, which is right for a live site
      // (a comment on the mobile layout means nothing on desktop) and wrong for
      // a fixed-size capture: the image is identical at every window size, so
      // every pin is valid at every window size. Leaving it on would hide
      // comments based on nothing but the viewer's window dimensions.
      const threshold = 80;
      const compatibleFeedbacks = this._isAnchored()
        ? openFeedbacksForPage
        : openFeedbacksForPage.filter(feedback => {
        const feedbackDeviceInfo = extractFeedbackDeviceInfo(feedback);
        const feedbackId = feedback.feedbackId || feedback.id;
        const comment = feedback.feedbackTitle || feedback.description || feedback.title || feedback.comment || feedback.message || 'No comment';

        // If no device info available, show the feedback (backward compatibility)
        if (!feedbackDeviceInfo) {
          console.log(`[PinManager] DEBUG - Feedback ${feedbackId}:`, {
            comment: comment.substring(0, 50) + (comment.length > 50 ? '...' : ''),
            score: 'N/A (no device info)',
            threshold: threshold,
            result: 'SHOWN (backward compatibility)'
          });
          return true;
        }

        // Calculate similarity score
        const score = calculateDeviceSimilarity(this.currentDeviceInfo, feedbackDeviceInfo);

        // Check if feedback should be shown on current device
        const shouldShow = score >= threshold;

        // Debug log for every feedback
        console.log(`[PinManager] DEBUG - Feedback ${feedbackId}:`, {
          comment: comment.substring(0, 50) + (comment.length > 50 ? '...' : ''),
          score: score,
          threshold: threshold,
          result: shouldShow ? 'SHOWN' : 'HIDDEN',
          feedbackDevice: feedbackDeviceInfo,
          currentDevice: this.currentDeviceInfo
        });

        return shouldShow;
      });

      console.log(`[PinManager] ${compatibleFeedbacks.length} feedbacks compatible with current device`);

      // Calculate stats for hidden feedbacks
      this.hiddenFeedbackStats = getHiddenFeedbackStats(openFeedbacksForPage, compatibleFeedbacks);
      console.log('[PinManager] Hidden feedback stats:', this.hiddenFeedbackStats);

      // 4. Create pins from compatible feedbacks with position data
      let pinsCreated = 0;
      let skippedNoPosition = 0;

      for (const feedback of compatibleFeedbacks) {
        // Validate feedback has required data (backend returns 'feedbackId', not 'id')
        const feedbackId = feedback.feedbackId || feedback.id;
        if (!feedbackId) {
          console.warn('[PinManager] Skipping feedback without ID:', feedback);
          continue;
        }

        // Check if feedback carries position data in this manager's coordinate
        // system (anchor-relative when anchored, document pixels otherwise).
        const position = this.buildPosition(feedback.context);

        if (!position) {
          console.log(`[PinManager] Skipping feedback ${feedbackId} - no position data`, {
            hasContext: !!feedback.context,
            anchored: this._isAnchored()
          });
          skippedNoPosition++;
          continue;
        }

        try {
          // Extract comment text - backend stores it in feedbackTitle
          const commentText = feedback.feedbackTitle
            || feedback.description
            || feedback.title
            || feedback.comment
            || feedback.message
            || 'No comment text';

          console.log(`[PinManager] Mapping feedback ${feedbackId}:`, {
            feedbackTitle: feedback.feedbackTitle,
            extractedText: commentText.substring(0, 50) + '...'
          });

          console.log(`[PinManager] Mapping feedback ${feedbackId}:`, {
            isOwner: feedback.isOwner,
            editedAt: feedback.editedAt,
            apiClientUserId: this.apiClient?.userId
          });

          const pinData = {
            id: feedbackId,
            projectId: projectId,
            pageUrl: normalizedUrl,
            position,
            comment: {
              text: commentText,
              createdAt: feedback.createdAt || new Date().toISOString()
            },
            status: feedback.status || 'pending',
            createdAt: feedback.createdAt || new Date().toISOString(),
            editedAt: feedback.editedAt || null,
            isOwner: feedback.isOwner === true,
            replyCount: Number(feedback.replyCount) || 0,
            createdInThisBrowser: false
          };

          // Save to IndexedDB
          await this.pinStorage.savePin(pinData);
          console.log(`[PinManager] Saved pin to IndexedDB:`, feedbackId);

          // Render immediately
          this.renderPin(pinData);
          console.log(`[PinManager] Rendered pin:`, feedbackId);

          pinsCreated++;
        } catch (error) {
          console.error(`[PinManager] Failed to create pin for feedback ${feedbackId}:`, error);
        }
      }

      console.log(`[PinManager] Created and rendered ${pinsCreated} pins`);

      this.initialized = true;
      console.log('[PinManager] Initialization complete');
    } catch (error) {
      console.error('[PinManager] Initialization failed:', error);
      this.initialized = true; // Mark as initialized even if failed
    }
  }

  /**
   * Create and save a new pin
   * @param {Object} pinData - Pin data object
   * @returns {Promise<string>} - Pin ID
   */
  async createPin(pinData) {
    console.log('[PinManager] Creating pin:', pinData.id);

    // A pin created in this session is always owned by the current user.
    // isOwner is only set during init() via the backend response, so new pins
    // would show without Edit/Delete until the next page refresh without this.
    pinData.isOwner = !!this.apiClient.userId;
    pinData.editedAt = pinData.editedAt || null;

    try {
      // 1. Save to IndexedDB
      await this.pinStorage.savePin(pinData);

      // 2. Render immediately
      this.renderPin(pinData);

      console.log('[PinManager] Pin created successfully:', pinData.id, '| isOwner:', pinData.isOwner);
      return pinData.id;
    } catch (error) {
      console.error('[PinManager] Failed to create pin:', error);
      throw error;
    }
  }

  /**
   * Render a pin DOM element
   * @param {Object} pinData - Pin data object
   */
  renderPin(pinData) {
    // Check if pin already rendered
    if (this.pins.has(pinData.id)) {
      console.log('[PinManager] Pin already rendered:', pinData.id);
      return;
    }

    try {
      // Calculate position. Anchored pins return null until the anchor has
      // painted; render at 0,0 but hidden-until-positioned would flash a pin in
      // the corner, so fall back to a no-op and let the next frame place it.
      const position = this._calculatePinPosition(pinData) || { left: 0, top: 0 };

      // Create pin element
      const pinElement = createElement('div', `${CONFIG.CLASS_PREFIX}comment-pin`);
      pinElement.style.position = 'absolute';
      pinElement.style.left = `${position.left}px`;
      pinElement.style.top = `${position.top}px`;
      pinElement.style.zIndex = CONFIG.UI.zIndex;
      // Set display based on current visibility state
      pinElement.style.display = this.isPinsVisible ? 'block' : 'none';

      // Store pin ID as data attribute
      pinElement.setAttribute('data-pin-id', pinData.id);
      this._markReplies(pinElement, pinData.replyCount);

      // Add to shadow DOM
      this.shadowRoot.appendChild(pinElement);

      // Store reference
      this.pins.set(pinData.id, {
        data: pinData,
        element: pinElement
      });

      // Attach click handler
      this._attachPinClickHandler(pinElement, pinData);
      this.updateAllPinPositions();

      console.log('[PinManager] Pin rendered:', pinData.id, 'visible:', this.isPinsVisible);
    } catch (error) {
      console.error('[PinManager] Failed to render pin:', error);
    }
  }

  /** Count badge on a dot that has replies (drawn by CSS from data-replies). */
  _markReplies(element, count) {
    if (count > 0) {
      element.dataset.replies = count;
      element.title = repliesLabel(count);
    } else {
      delete element.dataset.replies;
      element.removeAttribute('title');
    }
  }

  /** The public board for this comment, where the replies can be read. */
  _boardUrl(pinData) {
    const origin = /\/dev(\/|$)/.test(CONFIG.API.baseUrl) ? 'https://dev.tapko.app' : 'https://tapko.app';
    return `${origin}/feedbacks/${encodeURIComponent(pinData.projectId)}?item=${encodeURIComponent(pinData.id)}`;
  }

  /**
   * Calculate pin position (coordinate-based for Phase 1)
   * @param {Object} pinData - Pin data object
   * @returns {Object} - {left, top} viewport coordinates
   * @private
   */
  _calculatePinPosition(pinData) {
    if (this._isAnchored()) {
      // Measured off the anchor's live rect, so resize and scroll are both
      // handled without this manager tracking either.
      return fromAnchorCoords(this.anchorEl, pinData.position);
    }

    const scrollX = window.pageXOffset || document.documentElement.scrollLeft || 0;
    const scrollY = window.pageYOffset || document.documentElement.scrollTop || 0;

    return {
      left: pinData.position.documentX - scrollX,
      top: pinData.position.documentY - scrollY
    };
  }

  /**
   * Update all pin positions (called on scroll/resize), then regroup the ones
   * that overlap at those positions.
   */
  updateAllPinPositions() {
    // Read every position before writing any, so anchored mode reflows once.
    const placed = [...this.pins].map(([id, pin]) => [id, this._calculatePinPosition(pin.data)]);

    placed.forEach(([id, position]) => {
      // Anchored positions are null until the anchor has layout (an image that
      // has not painted yet). Leaving the pin where it is beats moving it to
      // NaN, and the next scroll/resize frame will place it.
      if (!position) return;
      const { element } = this.pins.get(id);
      element.style.left = `${position.left}px`;
      element.style.top = `${position.top}px`;
    });

    this._groupPins(placed);
  }

  /**
   * Collapse overlapping pins into the first one, which gets a count. Distance
   * is measured from that first pin only, so a chain of close pins on a dense
   * page does not merge into one giant group.
   * @param {Array} placed - [pinId, {left, top}|null] in render order
   * @private
   */
  _groupPins(placed) {
    const groups = [];
    placed.forEach(([id, position]) => {
      const group = position && groups.find(g => g.position &&
        Math.hypot(g.position.left - position.left, g.position.top - position.top) <= GROUP_DISTANCE_PX);
      if (group) group.ids.push(id);
      else groups.push({ position, ids: [id] });
    });

    this._groups.clear();
    groups.forEach(({ ids }) => {
      const grouped = ids.length > 1;
      if (grouped) this._groups.set(ids[0], ids);
      // A failed comment must stay visible on the marker that hides it.
      const notSent = ids.some(id => this.pins.get(id).data.notSent);

      ids.forEach((id, index) => {
        const { element } = this.pins.get(id);
        const isMarker = grouped && index === 0;
        // A group marker stands for its members, so it carries their replies too.
        this._markReplies(element, (isMarker ? ids : [id])
          .reduce((sum, member) => sum + (this.pins.get(member).data.replyCount || 0), 0));
        element.style.display = this.isPinsVisible && index === 0 ? 'block' : 'none';
        element.classList.toggle(`${CONFIG.CLASS_PREFIX}pin-group`, isMarker);
        element.classList.toggle(`${CONFIG.CLASS_PREFIX}not-sent`, index === 0 && notSent);
        const count = isMarker ? String(ids.length) : '';
        if (element.textContent !== count) element.textContent = count;
        if (isMarker) {
          element.setAttribute('role', 'button');
          element.setAttribute('tabindex', '0');
          element.setAttribute('aria-label', `${ids.length} comments${notSent ? ', some not sent' : ''}`);
        } else {
          ['role', 'tabindex', 'aria-label'].forEach(name => element.removeAttribute(name));
        }
      });
    });

    // The list is a snapshot: close it once its group or a send state changes.
    const list = this._groupList;
    if (list && (!this.isPinsVisible || this._groupSignature(list.seedId) !== list.signature)) {
      list.close();
    }
  }

  /** Members and send states of a group, to tell when an open list is stale. */
  _groupSignature(seedId) {
    return String((this._groups.get(seedId) || []).map(id => `${id}:${!!this.pins.get(id).data.notSent}`));
  }

  /**
   * Attach click and keyboard handlers to a pin element
   * @param {HTMLElement} pinElement - Pin DOM element
   * @param {Object} pinData - Pin data object
   * @private
   */
  _attachPinClickHandler(pinElement, pinData) {
    const open = (event) => {
      event.stopPropagation();
      event.preventDefault();
      if (this._groups.has(pinData.id)) this.showPinGroup(pinData.id);
      else this.showPinDetail(pinData);
    };
    pinElement.addEventListener('click', open);
    // Only group markers are focusable, so this never fires for a single pin.
    pinElement.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') open(event);
    });
  }

  /**
   * Show the list of comments behind a group marker
   * @param {string} seedId - Id of the pin carrying the marker
   */
  showPinGroup(seedId) {
    const ids = this._groups.get(seedId);
    if (!ids) return;

    const prefix = CONFIG.CLASS_PREFIX;
    const items = ids.map(id => {
      const { data } = this.pins.get(id);
      return { data, ...this._statusInfo(data) };
    });

    const card = createElement('div', `${prefix}pin-detail ${prefix}pin-group-list`);
    card.innerHTML = `
      <div class="${prefix}pin-detail-header">
        <div class="${prefix}pin-detail-meta">
          <span class="${prefix}pin-detail-date">${ids.length} comments</span>
          <select class="${prefix}pin-group-filter" aria-label="Filter by status">
            <option value="">All statuses</option>
          </select>
        </div>
        <button class="${prefix}pin-detail-close" aria-label="Close">×</button>
      </div>
      <ul class="${prefix}pin-group-items"></ul>
    `;

    const filter = card.querySelector('select');
    new Map(items.map(item => [item.key, item.label])).forEach((label, key) => {
      filter.add(new Option(label, key));
    });

    const list = card.querySelector('ul');
    const rows = items.map(({ data, key, label }) => {
      const row = createElement('li');
      const button = createElement('button', `${prefix}pin-group-item`);
      button.type = 'button';
      const text = createElement('span', `${prefix}pin-group-text`);
      text.textContent = String(data.comment.text).trim().split('\n')[0];
      const status = createElement('span', `${prefix}pin-detail-status ${prefix}pin-detail-status-${key}`);
      status.textContent = label;
      const date = createElement('span', `${prefix}pin-detail-date`);
      date.textContent = new Date(data.comment.createdAt).toLocaleDateString();
      button.append(text, status, date);
      button.addEventListener('click', () => {
        this.showPinDetail(data, this.pins.get(seedId)?.data);
        this.shadowRoot.querySelector(`.${prefix}pin-detail-close`)?.focus();
      });
      row.appendChild(button);
      list.appendChild(row);
      return { row, key };
    });

    filter.addEventListener('change', () => {
      rows.forEach(({ row, key }) => { row.hidden = !!filter.value && key !== filter.value; });
    });

    const close = this._openPopup(card, this.pins.get(seedId).data);
    this._groupList = {
      seedId,
      signature: this._groupSignature(seedId),
      close: () => { this._groupList = null; close(); }
    };
    this.pins.get(seedId).element.setAttribute('aria-expanded', 'true');
    list.querySelector('button').focus();
  }

  /**
   * Show pin detail card/popup
   * @param {Object} pinData - Pin data object
   * @param {Object} anchorData - Pin to place the card beside (the group marker
   *   when opened from a group list)
   */
  showPinDetail(pinData, anchorData = pinData) {
    console.log('[PinManager] Showing pin detail:', pinData.id);
    this._openPopup(this._createPinDetailCard(pinData), anchorData);
  }

  /**
   * Put a card beside a pin, replacing any open one.
   * @param {HTMLElement} card
   * @param {Object} anchorData - Pin data to position against
   * @returns {Function} closes the card
   * @private
   */
  _openPopup(card, anchorData) {
    const existing = this.shadowRoot.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail`);
    if (existing) {
      if (existing._outsideClickHandler) {
        document.removeEventListener('click', existing._outsideClickHandler);
      }
      existing.remove();
    }
    this._groupList = null;
    this.pins.forEach(({ element }) => element.removeAttribute('aria-expanded'));

    this.shadowRoot.appendChild(card);

    // Position near the pin
    this._positionDetailCard(card, anchorData);

    const close = () => {
      card.remove();
      document.removeEventListener('click', close);
      this.pins.get(anchorData.id)?.element.removeAttribute('aria-expanded');
    };

    // Prevent clicks inside the card from reaching the document outside-click handler.
    // In shadow DOM, event.target is retargeted to the shadow host at the document level,
    // so card.contains(event.target) always returns false — the card would close
    // on every internal click without this stopPropagation guard.
    card.addEventListener('click', (e) => e.stopPropagation());

    // × and Escape hand focus back to the marker (single pins aren't focusable).
    const dismiss = () => {
      close();
      this.pins.get(anchorData.id)?.element.focus();
    };

    // Escape closes this card only, not feedback mode. The edit textarea has
    // its own Escape.
    card.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.target.tagName === 'TEXTAREA') return;
      e.stopPropagation();
      dismiss();
    });

    const closeBtn = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-close`);
    if (closeBtn) closeBtn.addEventListener('click', dismiss);

    // Close on outside click — only fires for clicks outside the card (due to stopPropagation above)
    card._outsideClickHandler = close;
    setTimeout(() => {
      if (card.isConnected) document.addEventListener('click', close);
    }, 100);

    return close;
  }

  /**
   * Status shown for a pin: class suffix and label ("Not sent" wins).
   * status comes from the API/cache, so only known values become a class name.
   * @private
   */
  _statusInfo(pinData) {
    if (pinData.notSent === true) return { key: 'not_sent', label: 'Not sent' };
    const status = String(pinData.status || 'pending');
    if (Object.prototype.hasOwnProperty.call(STATUS_LABELS, status)) {
      return { key: status, label: STATUS_LABELS[status] };
    }
    return { key: 'unknown', label: status.charAt(0).toUpperCase() + status.slice(1) };
  }

  /**
   * Create pin detail card DOM element
   * @param {Object} pinData - Pin data object
   * @returns {HTMLElement} - Detail card element
   * @private
   */
  _createPinDetailCard(pinData) {
    console.log('[PinManager] _createPinDetailCard:', {
      id: pinData.id,
      isOwner: pinData.isOwner,
      editedAt: pinData.editedAt,
      apiClientUserId: this.apiClient?.userId
    });

    const card = createElement('div', `${CONFIG.CLASS_PREFIX}pin-detail`);

    const createdDate = new Date(pinData.comment.createdAt).toLocaleDateString();
    const isNotSent = pinData.notSent === true;
    const { key: statusClass, label } = this._statusInfo(pinData);
    const statusLabel = this._escapeHTML(label);
    const editedBadge = pinData.editedAt
      ? `<span class="${CONFIG.CLASS_PREFIX}pin-detail-edited">Edited</span>`
      : '';

    const notSentActions = isNotSent ? `
      <div class="${CONFIG.CLASS_PREFIX}pin-detail-actions">
        <span class="${CONFIG.CLASS_PREFIX}pin-detail-not-sent-note">This comment didn't reach the team.</span>
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-retry" aria-label="Retry sending">Retry</button>
      </div>` : '';

    const ownerActions = (pinData.isOwner && !isNotSent) ? `
      <div class="${CONFIG.CLASS_PREFIX}pin-detail-actions">
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-edit" aria-label="Edit feedback">Edit</button>
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-delete" aria-label="Delete feedback">Delete</button>
      </div>` : '';

    card.innerHTML = `
      <div class="${CONFIG.CLASS_PREFIX}pin-detail-header">
        <div class="${CONFIG.CLASS_PREFIX}pin-detail-meta">
          <span class="${CONFIG.CLASS_PREFIX}pin-detail-date">${createdDate}</span>
          ${editedBadge}
          <span class="${CONFIG.CLASS_PREFIX}pin-detail-status ${CONFIG.CLASS_PREFIX}pin-detail-status-${statusClass}">${statusLabel}</span>
        </div>
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-close" aria-label="Close">×</button>
      </div>
      <div class="${CONFIG.CLASS_PREFIX}pin-detail-content">
        <p>${this._escapeHTML(pinData.comment.text)}</p>
        ${pinData.replyCount > 0 && pinData.projectId ? `<a class="${CONFIG.CLASS_PREFIX}pin-detail-replies" href="${this._escapeHTML(this._boardUrl(pinData))}" target="_blank" rel="noopener">${repliesLabel(Number(pinData.replyCount))} · View</a>` : ''}
      </div>
      ${ownerActions}${notSentActions}
    `;

    if (isNotSent) {
      const retryBtn = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-retry`);
      if (retryBtn) retryBtn.addEventListener('click', () => {
        const queueId = pinData.queueId || pinData.id;
        if (this.onRetry) this.onRetry(queueId);
        card.remove();
      });
    }

    if (pinData.isOwner && !isNotSent) {
      const editBtn = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edit`);
      const deleteBtn = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-delete`);
      console.log('[PinManager] Attaching owner action listeners:', { editBtnFound: !!editBtn, deleteBtnFound: !!deleteBtn });
      if (editBtn) editBtn.addEventListener('click', () => {
        console.log('[PinManager] Edit button clicked for pin:', pinData.id);
        this._handleEditClick(pinData, card);
      });
      if (deleteBtn) deleteBtn.addEventListener('click', () => {
        console.log('[PinManager] Delete button clicked for pin:', pinData.id);
        this._handleDeleteClick(pinData, card);
      });
    } else {
      console.log('[PinManager] Pin is not owned by current user — no edit/delete buttons');
    }

    return card;
  }

  /**
   * Handle delete button click — shows in-card confirm UI, pessimistic delete
   * @param {Object} pinData
   * @param {HTMLElement} card
   * @private
   */
  _handleDeleteClick(pinData, card) {
    console.log('[PinManager] _handleDeleteClick called:', {
      id: pinData.id,
      projectId: pinData.projectId,
      userId: this.apiClient?.userId
    });
    const actionsEl = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-actions`);
    console.log('[PinManager] actionsEl found:', !!actionsEl);
    if (!actionsEl) return;

    actionsEl.innerHTML = `
      <span class="${CONFIG.CLASS_PREFIX}pin-detail-confirm-text">Delete this feedback? This cannot be undone.</span>
      <button class="${CONFIG.CLASS_PREFIX}pin-detail-confirm-yes">Confirm</button>
      <button class="${CONFIG.CLASS_PREFIX}pin-detail-confirm-no">Cancel</button>
    `;

    actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-confirm-no`)
      .addEventListener('click', () => {
        actionsEl.innerHTML = `
          <button class="${CONFIG.CLASS_PREFIX}pin-detail-edit" aria-label="Edit feedback">Edit</button>
          <button class="${CONFIG.CLASS_PREFIX}pin-detail-delete" aria-label="Delete feedback">Delete</button>
        `;
        actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edit`)
          .addEventListener('click', () => this._handleEditClick(pinData, card));
        actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-delete`)
          .addEventListener('click', () => this._handleDeleteClick(pinData, card));
      });

    actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-confirm-yes`)
      .addEventListener('click', async () => {
        actionsEl.innerHTML = `<span class="${CONFIG.CLASS_PREFIX}pin-detail-loading">Deleting…</span>`;
        console.log('[PinManager] Delete confirmed — calling API:', {
          projectId: pinData.projectId,
          feedbackId: pinData.id,
          userId: this.apiClient?.userId
        });
        try {
          const result = await this.apiClient.deleteFeedback(pinData.projectId, pinData.id, this.apiClient.userId);
          console.log('[PinManager] Delete API success:', result);
          await this.removePin(pinData.id);
          card.remove();
        } catch (err) {
          console.error('[PinManager] Delete failed:', err);
          actionsEl.innerHTML = `
            <span class="${CONFIG.CLASS_PREFIX}pin-detail-error">Delete failed. Try again.</span>
            <button class="${CONFIG.CLASS_PREFIX}pin-detail-edit" aria-label="Edit feedback">Edit</button>
            <button class="${CONFIG.CLASS_PREFIX}pin-detail-delete" aria-label="Delete feedback">Delete</button>
          `;
          actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edit`)
            .addEventListener('click', () => this._handleEditClick(pinData, card));
          actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-delete`)
            .addEventListener('click', () => this._handleDeleteClick(pinData, card));
        }
      });
  }

  /**
   * Handle edit button click — inline textarea, save/cancel, updates pin on success
   * @param {Object} pinData
   * @param {HTMLElement} card
   * @param {string|null} initialText - pre-fill value for retry after failed save (never mutates pinData)
   * @private
   */
  _handleEditClick(pinData, card, initialText = null) {
    console.log('[PinManager] _handleEditClick called:', {
      id: pinData.id,
      projectId: pinData.projectId,
      userId: this.apiClient?.userId,
      initialText
    });
    const contentEl = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-content`);
    const actionsEl = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-actions`);
    console.log('[PinManager] contentEl found:', !!contentEl, '| actionsEl found:', !!actionsEl);
    if (!contentEl || !actionsEl) return;

    const savedText = pinData.comment.text;
    const startText = initialText !== null ? initialText : savedText;

    contentEl.innerHTML = `
      <textarea class="${CONFIG.CLASS_PREFIX}pin-detail-edit-textarea" rows="4">${this._escapeHTML(startText)}</textarea>
    `;

    actionsEl.innerHTML = `
      <button class="${CONFIG.CLASS_PREFIX}pin-detail-save">Save</button>
      <button class="${CONFIG.CLASS_PREFIX}pin-detail-cancel">Cancel</button>
    `;

    const textarea = contentEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edit-textarea`);
    textarea.focus();

    const restoreView = () => {
      contentEl.innerHTML = `<p>${this._escapeHTML(pinData.comment.text)}</p>`;
      actionsEl.innerHTML = `
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-edit" aria-label="Edit feedback">Edit</button>
        <button class="${CONFIG.CLASS_PREFIX}pin-detail-delete" aria-label="Delete feedback">Delete</button>
      `;
      actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edit`)
        .addEventListener('click', () => this._handleEditClick(pinData, card));
      actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-delete`)
        .addEventListener('click', () => this._handleDeleteClick(pinData, card));
    };

    textarea.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return; // IME owns the key
      if (e.key === 'Escape') restoreView();
    });

    actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-cancel`)
      .addEventListener('click', restoreView);

    actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-save`)
      .addEventListener('click', async () => {
        const newText = textarea.value.trim();
        if (!newText || newText === savedText) {
          restoreView();
          return;
        }

        actionsEl.innerHTML = `<span class="${CONFIG.CLASS_PREFIX}pin-detail-loading">Saving…</span>`;
        textarea.disabled = true;

        console.log('[PinManager] Saving edit — calling API:', {
          projectId: pinData.projectId,
          feedbackId: pinData.id,
          feedbackTitle: newText,
          userId: this.apiClient?.userId
        });
        try {
          const result = await this.apiClient.updateFeedback(pinData.projectId, pinData.id, {
            feedbackTitle: newText,
            userId: this.apiClient.userId
          });
          console.log('[PinManager] Update API success:', result);

          pinData.comment.text = newText;
          pinData.editedAt = Date.now();

          const metaEl = card.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-meta`);
          if (metaEl && !metaEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-edited`)) {
            const badge = document.createElement('span');
            badge.className = `${CONFIG.CLASS_PREFIX}pin-detail-edited`;
            badge.textContent = 'Edited';
            metaEl.insertBefore(badge, metaEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-status`));
          }

          const pinEntry = this.pins.get(pinData.id);
          if (pinEntry) pinEntry.data = pinData;

          restoreView();
        } catch (err) {
          console.error('[PinManager] Update failed:', err);
          // Re-enter edit mode pre-filled with what the user typed; pinData.comment.text is NOT mutated
          actionsEl.innerHTML = `
            <span class="${CONFIG.CLASS_PREFIX}pin-detail-error">Save failed — ${this._escapeHTML(err.message)}</span>
            <button class="${CONFIG.CLASS_PREFIX}pin-detail-save">Retry</button>
            <button class="${CONFIG.CLASS_PREFIX}pin-detail-cancel">Cancel</button>
          `;
          textarea.disabled = false;
          textarea.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) restoreView(); });
          actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-cancel`)
            .addEventListener('click', restoreView);
          actionsEl.querySelector(`.${CONFIG.CLASS_PREFIX}pin-detail-save`)
            .addEventListener('click', () => this._handleEditClick(pinData, card, textarea.value));
        }
      });
  }

  /**
   * Position detail card near the pin
   * @param {HTMLElement} card - Detail card element
   * @param {Object} pinData - Pin data object
   * @private
   */
  _positionDetailCard(card, pinData) {
    // A card can only be opened by clicking a rendered pin, so the anchor has
    // layout by now; the fallback is belt-and-braces against a 0-width anchor.
    const position = this._calculatePinPosition(pinData) || { left: 0, top: 0 };

    // Position to the right of the pin by default
    let left = position.left + 20;
    let top = position.top - 10;

    // Adjust if it would overflow viewport
    const cardRect = card.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    if (left + cardRect.width > viewportWidth - 20) {
      // Position to the left instead
      left = position.left - cardRect.width - 20;
    }

    if (left < 20) {
      left = 20;
    }

    if (top + cardRect.height > viewportHeight - 20) {
      top = viewportHeight - cardRect.height - 20;
    }

    if (top < 20) {
      top = 20;
    }

    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  /**
   * Escape HTML to prevent XSS
   * @param {string} text - Text to escape
   * @returns {string} - Escaped text
   * @private
   */
  _escapeHTML(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  /**
   * Remove a draft pin (for cancelled comments)
   * @param {string} pinId - Pin ID to remove
   */
  removeDraftPin(pinId) {
    const pin = this.pins.get(pinId);
    if (pin) {
      console.log('[PinManager] Removing draft pin:', pinId);
      pin.element.remove();
      this.pins.delete(pinId);
      this.updateAllPinPositions();
    }
  }

  /**
   * Remove a pin and delete from storage
   * @param {string} pinId - Pin ID to remove
   * @returns {Promise<boolean>}
   */
  async removePin(pinId) {
    try {
      // Remove from DOM
      const pin = this.pins.get(pinId);
      if (pin) {
        pin.element.remove();
        this.pins.delete(pinId);
        this.updateAllPinPositions();
      }

      // Delete from storage
      await this.pinStorage.deletePin(pinId);

      console.log('[PinManager] Pin removed:', pinId);
      return true;
    } catch (error) {
      console.error('[PinManager] Failed to remove pin:', error);
      return false;
    }
  }

  /**
   * Get all rendered pins
   * @returns {Map} - Map of pin IDs to pin objects
   */
  getPins() {
    return this.pins;
  }

  /**
   * Get count of rendered pins
   * @returns {number}
   */
  getCount() {
    return this.pins.size;
  }

  /**
   * Re-fetch and re-render pins for a new page URL without touching local
   * pin storage — used on SPA client-side route changes, where the widget
   * itself stays mounted but the pins belong to the previous route.
   * @param {string} pageUrl - New page URL
   */
  async refreshForUrl(pageUrl) {
    this.pins.forEach(({ element }) => element.remove());
    this.pins.clear();
    this.updateAllPinPositions();
    this.initialized = false;
    await this.init(this._projectId, pageUrl);
  }

  /**
   * Clear all pins (both DOM and storage)
   * @returns {Promise<boolean>}
   */
  async clearAll() {
    try {
      // Remove all from DOM
      this.pins.forEach(({ element }) => {
        element.remove();
      });
      this.pins.clear();
      this.updateAllPinPositions();

      // Clear storage
      await this.pinStorage.clearAll();

      console.log('[PinManager] All pins cleared');
      return true;
    } catch (error) {
      console.error('[PinManager] Failed to clear pins:', error);
      return false;
    }
  }

  /**
   * Show all pins (make visible)
   */
  show() {
    this.isPinsVisible = true;
    this.updateAllPinPositions();
    console.log('[PinManager] Pins shown');
  }

  /**
   * Hide all pins (make invisible)
   */
  hide() {
    this.isPinsVisible = false;
    this.updateAllPinPositions();
    console.log('[PinManager] Pins hidden');
  }

  /**
   * Get hidden feedback statistics
   * @returns {Object|null} - Hidden feedback stats or null if not initialized
   */
  getHiddenFeedbackStats() {
    return this.hiddenFeedbackStats;
  }

  /**
   * Get formatted message about hidden feedbacks
   * @returns {string} - Formatted message
   */
  getHiddenFeedbackMessage() {
    if (!this.hiddenFeedbackStats || this.hiddenFeedbackStats.total === 0) {
      return '';
    }
    return formatHiddenFeedbackMessage(this.hiddenFeedbackStats);
  }

  /**
   * Get current device info
   * @returns {Object|null} - Current device info
   */
  getCurrentDeviceInfo() {
    return this.currentDeviceInfo;
  }

  /**
   * Normalize URL (remove query params and hash)
   * @param {string} url - URL to normalize
   * @returns {string} - Normalized URL
   * @private
   */
  _normalizeUrl(url) {
    try {
      const urlObj = new URL(url);
      return `${urlObj.protocol}//${urlObj.host}${urlObj.pathname}`;
    } catch (error) {
      console.error('[PinManager] Invalid URL:', url);
      return url;
    }
  }
}

export default PinManager;
