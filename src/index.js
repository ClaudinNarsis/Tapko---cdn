/**
 * Tapko Widget - Main Entry Point
 * CDN-served feedback widget with gesture-free, discoverable design
 *
 * Architecture:
 * - Floating Entry Button (always visible)
 * - Feedback Mode Overlay (4% tint, intercepts clicks)
 * - Single-tap comment creation
 * - Explicit drawing mode via button
 * - No hidden gestures
 *
 * Usage:
 *   <script src="https://cdn.tapko.com/tapko-widget.min.js"></script>
 *   <script>
 *     await Tapko.init({
 *       projectId: 'your-project-id',
 *       apiKey: 'your-api-key',
 *       userId: 'user-123'
 *     });
 *   </script>
 */

import { CONFIG } from './config.js';
import { APIClient } from './api/client.js';
import { FloatingEntryButton } from './components/FloatingEntryButton.js';
import { FeedbackModeOverlay } from './components/FeedbackModeOverlay.js';
import { CommentCard } from './components/CommentCard.js';
import { DrawingCanvas } from './components/DrawingCanvas.js';
import { FeedbackDisabledPopup } from './components/FeedbackDisabledPopup.js';
import { FeedbackWidget } from './components/FeedbackWidget.js';
import { dispatchCustomEvent, getUrlParam, resolveWidgetPosition } from './utils/dom.js';
import {
  shouldShowFirstCommentPrompt,
  shouldShowTapPrompt,
  rememberDismissal,
  rememberTapDismissal
} from './utils/firstCommentPrompt.js';
import { FirstCommentPrompt } from './components/FirstCommentPrompt.js';
import { TapAnywherePrompt } from './components/TapAnywherePrompt.js';
import { logManager } from './managers/LogManager.js';
import { networkLogManager } from './managers/NetworkLogManager.js';
import { analyticsManager } from './managers/AnalyticsManager.js';
import { PositionManager } from './managers/PositionManager.js';
import FeedbackQueueManager from './managers/FeedbackQueueManager.js';
import PinManager from './managers/PinManager.js';
import SyncStatusIndicator from './components/SyncStatusIndicator.js';
import QueueViewerModal from './components/QueueViewerModal.js';
import SyncLifecycleManager from './managers/SyncLifecycleManager.js';
import NetworkStatusManager from './managers/NetworkStatusManager.js';
import { ShadowStyleManager } from './utils/ShadowStyleManager.js';
import { ShadowEventBridge } from './utils/ShadowEventBridge.js';
import { installKeyboardShortcutGuard } from './utils/keyboardShortcutGuard.js';
import debugLogger from './utils/DebugLogger.js';

(function (window, document) {
  'use strict';

  // Expose CONFIG globally for DebugLogger
  window.TapkoConfig = CONFIG;

  // Prevent multiple initializations
  if (window[CONFIG.NAMESPACE]) {
    console.warn('[Tapko] Widget already initialized');
    return;
  }

  /**
   * Main Tapko Widget Class
   */
  class TapkoWidget {
    constructor() {
      this.config = { ...CONFIG.DEFAULTS };
      this.apiClient = null;
      this.isInitialized = false;
      this._isInitializing = false;
      this.isDisabled = false;
      this.projectData = null;

      // Initialize log capture immediately
      logManager.init();
      networkLogManager.init();

      // Initialize debug logger and check for crashes
      this._initializeDebugSystem();

      // Guard against host-page keyboard shortcuts (capture-phase listeners
      // on document/window that preventDefault() a key like "c" for their
      // own "compose"/"comment"/"create" shortcut) swallowing keystrokes
      // typed into the widget's own inputs before they ever reach them.
      // Registered here, at construction time, so it runs as early as
      // possible in the capture phase relative to any host-page listener
      // registered after the widget script loads.
      this._installKeyboardShortcutGuard();

      // Shadow DOM properties
      this.shadowHost = null;
      this.shadowRoot = null;
      this.shadowStyleManager = null;
      this.eventBridge = null;

      // V2 Components
      this.floatingButton = new FloatingEntryButton();
      this.feedbackOverlay = null;
      this.drawingCanvas = null;
      this.disabledPopup = new FeedbackDisabledPopup();
      this.firstCommentPrompt = new FirstCommentPrompt();
      this.tapAnywherePrompt = new TapAnywherePrompt();
      // True only for a page load that came from a Tapko onboarding link;
      // it gates the follow-up prompt so no ordinary visitor is coached.
      this.isGuidedFirstComment = false;
      this.feedbackWidget = null;

      // Queue system components (NEW)
      this.queueManager = null;
      this.syncIndicator = null;

      // Pin management (NEW - Phase 1)
      this.pinManager = null;
      this.queueViewer = null;
      this.lifecycleManager = null;
      this.networkManager = null;

      // State
      this.isInFeedbackMode = false;
      this.activeCard = null;
      this.escPressCount = 0;
      this.escTimeout = null;
    }

    /**
     * Initialize debug system and setup global error handlers
     */
    _initializeDebugSystem() {
      // Setup global error handler
      window.addEventListener('error', (event) => {
        debugLogger.error('Global error caught', {
          message: event.message,
          filename: event.filename,
          lineno: event.lineno,
          colno: event.colno,
          error: event.error?.message,
          stack: event.error?.stack
        });
      });

      // Setup unhandled promise rejection handler
      window.addEventListener('unhandledrejection', (event) => {
        debugLogger.error('Unhandled promise rejection', {
          reason: event.reason?.message || event.reason,
          promise: event.promise,
          stack: event.reason?.stack
        });
      });

      // Check for crash on initialization — do NOT auto-clear; let user download the report first
      const crashData = debugLogger.detectCrash();
      if (crashData.crashed) {
        console.warn('╔══════════════════════════════════════════════════════════╗');
        console.warn('║  [Tapko] CRASH DETECTED from previous session            ║');
        console.warn(`║  Crashed during: ${(crashData.operation?.name || 'unknown').padEnd(40)}║`);
        console.warn('║  Run: TapkoDebug.downloadCrashReport()  to download logs ║');
        console.warn('║  Run: TapkoDebug.clear()  to reset after downloading     ║');
        console.warn('╚══════════════════════════════════════════════════════════╝');
      }

      // Enable debug mode via URL parameter
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('tapko_debug') === 'true') {
        debugLogger.enableDebugMode();
        console.log('[Tapko Debug] Debug mode enabled via URL parameter');
      }

      debugLogger.info('Tapko widget initializing', {
        version: CONFIG.VERSION,
        url: window.location.href
      });

      // Expose debug utilities globally for easy access
      window.TapkoDebug = {
        // Download memory report
        downloadMemoryReport: () => {
          debugLogger.downloadMemoryReport();
        },

        // Download all logs
        downloadLogs: () => {
          debugLogger.downloadLogs(`tapko-logs-${Date.now()}.json`);
        },

        // View memory report in console
        viewMemoryReport: () => {
          const report = debugLogger.getMemoryReport();
          console.log('='.repeat(60));
          console.log('TAPKO MEMORY REPORT');
          console.log('='.repeat(60));
          console.log('Total Checkpoints:', report.totalCheckpoints);
          if (report.largestIncrease) {
            console.log('\nLARGEST MEMORY INCREASE:');
            console.log(`  From: ${report.largestIncrease.from}`);
            console.log(`  To: ${report.largestIncrease.to}`);
            console.log(`  Delta: ${report.largestIncrease.deltaFormatted} (${report.largestIncrease.percentChange}%)`);
          }
          console.log('\nAll deltas:');
          report.deltas.forEach(d => {
            console.log(`  ${d.from} → ${d.to}: ${d.deltaFormatted} (${d.percentChange}%)`);
          });
          console.log('\nFull report object:', report);
          return report;
        },

        // View all logs
        viewLogs: () => {
          const logs = debugLogger.getLogs();
          console.log('='.repeat(60));
          console.log(`TAPKO LOGS (${logs.length} entries)`);
          console.log('='.repeat(60));
          logs.forEach((log, i) => {
            console.log(`${i + 1}. [${log.level}] ${log.message}`, log.data || '');
          });
          return logs;
        },

        // Enable debug mode
        enable: () => {
          debugLogger.enableDebugMode();
          console.log('✅ Debug mode enabled. Reload page to start fresh logging.');
        },

        // Disable debug mode
        disable: () => {
          debugLogger.disableDebugMode();
          console.log('✅ Debug mode disabled.');
        },

        // Clear all debug data
        clear: () => {
          debugLogger.clearAll();
          localStorage.removeItem('tapko_memory_checkpoints');
          console.log('✅ All debug data cleared.');
        },

        // View captured network requests
        viewNetworkLogs: () => {
          const logs = networkLogManager.getNetworkLogs();
          console.log('='.repeat(60));
          console.log(`TAPKO NETWORK LOGS (${logs.length} entries)`);
          console.log('='.repeat(60));
          logs.forEach((entry, i) => {
            const status = entry.status != null ? `${entry.status} ${entry.statusText || ''}`.trim() : (entry.error || 'pending');
            console.log(`${i + 1}. [${entry.type.toUpperCase()}] [${entry.method}] ${entry.url} → ${status} (${entry.duration != null ? entry.duration + 'ms' : '-'})`);
          });
          return logs;
        },

        // Check crash status
        checkCrash: () => {
          const crash = debugLogger.detectCrash();
          if (crash.crashed) {
            console.log('🚨 CRASH DETECTED during:', crash.operation.name);
            console.log('Details:', crash);
          } else {
            console.log('✅ No crash detected');
          }
          return crash;
        },

        // Download full crash diagnostic report (memory timeline, user actions, step checkpoints)
        downloadCrashReport: () => {
          const summary = debugLogger.downloadCrashReport();
          return summary;
        },

        // View recent step checkpoints (nearest to crash)
        viewCheckpoints: () => {
          const checkpoints = debugLogger.getCrashCheckpoints();
          console.log('='.repeat(60));
          console.log(`TAPKO CRASH CHECKPOINTS (${checkpoints.length} entries)`);
          console.log('='.repeat(60));
          checkpoints.slice(-30).forEach((cp, i) => {
            const mem = cp.mem ? `| mem: ${cp.mem.usedMB}MB (${cp.mem.usedPct}%)` : '';
            console.log(`${i + 1}. [t+${cp.perf}ms] ${cp.name} ${mem}`, cp.data || '');
          });
          return checkpoints;
        },

        // View user actions (what the user did before crash)
        viewUserActions: () => {
          const actions = debugLogger.getUserActions();
          console.log('='.repeat(60));
          console.log(`TAPKO USER ACTIONS (${actions.length} entries)`);
          console.log('='.repeat(60));
          actions.forEach((a, i) => {
            const mem = a.mem ? `| mem: ${a.mem.usedMB}MB` : '';
            console.log(`${i + 1}. [${new Date(a.t).toLocaleTimeString()}] ${a.action} ${mem}`, a.detail || '');
          });
          return actions;
        },

        // View memory timeline
        viewMemoryTimeline: () => {
          const ticks = debugLogger.getMemoryTicks();
          console.log('='.repeat(60));
          console.log(`TAPKO MEMORY TIMELINE (${ticks.length} ticks, every 2s)`);
          console.log('='.repeat(60));
          ticks.forEach((t, i) => {
            if (t.memoryApiAvailable === false) {
              console.log(`${i + 1}. [${new Date(t.t).toLocaleTimeString()}] Memory API not available`);
            } else {
              console.log(`${i + 1}. [${new Date(t.t).toLocaleTimeString()}] ${t.usedMB}MB / ${t.limitMB}MB (${t.usedPct}%)`);
            }
          });
          return ticks;
        }
      };

      console.log('[Tapko Debug] Utilities available at window.TapkoDebug');
      console.log('  TapkoDebug.downloadCrashReport()  - ⭐ Download full crash diagnostic (use after crash)');
      console.log('  TapkoDebug.viewCheckpoints()      - View step-by-step checkpoints');
      console.log('  TapkoDebug.viewUserActions()      - View user actions before crash');
      console.log('  TapkoDebug.viewMemoryTimeline()   - View memory every 2s');
      console.log('  TapkoDebug.downloadMemoryReport() - Download memory analysis');
      console.log('  TapkoDebug.downloadLogs()         - Download all logs');
      console.log('  TapkoDebug.viewMemoryReport()     - View memory in console');
      console.log('  TapkoDebug.viewLogs()             - View all logs');
      console.log('  TapkoDebug.enable()               - Enable debug mode');
      console.log('  TapkoDebug.viewNetworkLogs()      - View captured network requests');
      console.log('  TapkoDebug.checkCrash()           - Check for crashes');
    }

    /**
     * Installs the window-capture-phase keyboard shortcut guard (see
     * utils/keyboardShortcutGuard.js) as early as possible — at
     * construction time, before this.shadowRoot even exists yet — so it
     * has the best chance of running ahead of a host page's own shortcut
     * listeners in window's capture-phase registration order.
     */
    _installKeyboardShortcutGuard() {
      installKeyboardShortcutGuard(window, () => this.shadowRoot);
    }

    /**
     * Create shadow DOM container and initialize isolation
     */
    _createShadowDOM() {
      // Create shadow host element
      this.shadowHost = document.createElement('div');
      this.shadowHost.id = 'tapko-widget-shadow-host';
      this.shadowHost.style.cssText = `
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
        z-index: ${CONFIG.UI.zIndex} !important;
      `;

      // Resolve the corner the persistent widget UI (entry button, view-all
      // button, hidden-warning, disabled-popup) anchors to. Set as a
      // data-attribute on the shadow host, not string-interpolated into any
      // style — widget.css's :host([data-position="..."]) selectors are the
      // only thing that reads this value, keeping the 4 valid corners as
      // fixed selectors we wrote, never a dynamically generated one.
      const widgetPosition = resolveWidgetPosition(this.projectData?.widgetSettings?.position);
      this.shadowHost.setAttribute('data-position', widgetPosition);

      // Attach shadow root (closed mode for encapsulation)
      this.shadowRoot = this.shadowHost.attachShadow({
        mode: 'closed',
        delegatesFocus: true  // Automatically manage focus
      });

      // Create style manager
      this.shadowStyleManager = new ShadowStyleManager(this.shadowRoot);

      // Create event bridge
      this.eventBridge = new ShadowEventBridge(this.shadowRoot, window);

      // Expose internally for components (not on public API)
      window.Tapko._internal = {
        shadowRoot: this.shadowRoot,
        shadowStyleManager: this.shadowStyleManager,
        eventBridge: this.eventBridge
      };

      // Append to body
      document.body.appendChild(this.shadowHost);

      console.log('[Tapko] Shadow DOM initialized');
    }

    /**
     * Initialize the widget
     */
    async init(options = {}) {
      if (this.isInitialized || this._isInitializing) {
        console.warn('[Tapko] Already initialized');
        return;
      }
      // Guard against concurrent init calls (race between explicit init and
      // session-restore DOMContentLoaded handler while async awaits are in flight)
      this._isInitializing = true;

      // Validate required options
      if (!options.projectId) {
        this._isInitializing = false;
        throw new Error('[Tapko] projectId is required');
      }

      // Merge config
      this.config = { ...this.config, ...options };

      // Initialize API client
      this.apiClient = new APIClient({
        projectId: this.config.projectId,
        apiKey: this.config.apiKey,
        userId: this.config.userId,
        baseUrl: this.config.apiUrl
      });

      // Fast path: skip API round-trip when restoring from session cache
      if (options._cachedProjectData) {
        this.projectData = options._cachedProjectData;
        this.isDisabled = options._isDisabled ?? false;
      } else {
        // Validate project before initializing
        try {
          const validation = await this.apiClient.validateProject();

          if (!validation.success || !validation.status.exists) {
            const error = new Error('[Tapko] Project not found. Please check your projectId.');
            dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
              message: error.message,
              type: 'PROJECT_NOT_FOUND',
              validation
            });
            throw error;
          }

          if (!validation.status.isCollectingFeedback) {
            console.warn('[Tapko] Project is not currently collecting feedback. Widget is disabled.');
            this.isDisabled = true;
            // dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
            //   message: 'Project is not collecting feedback',
            //   type: 'PROJECT_DISABLED',
            //   validation
            // });
            // Don't return, allow initialization in disabled state
          }

          this.projectData = validation.data;

          // Verify URL secret key if security is enabled
          const security = validation.data?.security;

          if (security && security.is_url_secret_enabled === true) {
              const SESSION_KEY = 'tapko_url_secret_validated';
              const urlSecretKey = getUrlParam('tapko_url_secret_key');
              const sessionValidated = sessionStorage.getItem(SESSION_KEY);

              console.log('[Tapko Security] URL secret key check initiated', {
                page: window.location.pathname,
                urlParamPresent: !!urlSecretKey,
                sessionAlreadyValidated: sessionValidated === 'true'
              });

              if (urlSecretKey) {
                // Validate against the expected key
                if (urlSecretKey !== security.url_secret_key) {
                  console.error('[Tapko Security] Invalid URL secret key provided');
                  // Clear any previously stored session validation since a wrong key was supplied
                  sessionStorage.removeItem(SESSION_KEY);
                  console.warn('[Tapko Security] Session validation cleared due to invalid key attempt');
                  const error = new Error('[Tapko] Invalid URL secret key.');
                  dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
                    message: error.message,
                    type: 'URL_SECRET_KEY_INVALID',
                    validation
                  });
                  throw error;
                }
                // Key is valid — persist for subsequent page navigations within this session
                sessionStorage.setItem(SESSION_KEY, 'true');
                console.log('[Tapko Security] URL secret key validated successfully — session marked as validated');
              } else if (sessionValidated === 'true') {
                // No URL param but session was already validated on a prior page
                console.log('[Tapko Security] No URL param on this page — access granted via session validation (set on a prior page)');
              } else {
                // No URL param and no prior session validation
                console.error('[Tapko Security] URL secret key is required but missing from URL parameters');
                const error = new Error('[Tapko] URL secret key is required but not provided in URL parameters.');
                dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
                  message: error.message,
                  type: 'URL_SECRET_KEY_MISSING',
                  validation
                });
                throw error;
              }
          }
        } catch (error) {
          // Re-throw critical errors that should stop initialization
          if (error.message.includes('Project not found') ||
              error.message.includes('URL secret key')) {
            this._isInitializing = false;
            throw error;
          }
          console.warn('[Tapko] Failed to validate project:', error.message);
        }
      }

      // Cache config + project data in sessionStorage so subsequent pages can auto-restore.
      //
      // An alwaysOn surface is never cached. Restore replays only the four
      // fields below, so a restored alwaysOn session would come back WITHOUT
      // alwaysOn or anchorEl — an ordinary widget with a floating button and
      // document-pixel coordinates, on a page built for neither. anchorEl is a
      // live DOM element and cannot be serialized here anyway, and such a host
      // mounts the widget itself once its anchor has painted, so there is
      // nothing for the restore path to do but get in its way.
      if (!this._isAlwaysOn()) {
        try {
          sessionStorage.setItem('tapko_session_config', JSON.stringify({
            projectId: this.config.projectId,
            apiKey: this.config.apiKey,
            userId: this.config.userId,
            projectData: this.projectData,
            isDisabled: this.isDisabled
          }));
        } catch (e) {
          // sessionStorage unavailable (private browsing restrictions etc.) — non-fatal
        }
      }

      // Create shadow DOM BEFORE injecting styles
      this._createShadowDOM();

      // Inject styles (now goes into shadow DOM)
      this._injectStyles();

      // Initialize analytics — only runs if caller passed measurementId in init options
      await analyticsManager.init(this.config.projectId, this.config.userId, this.config.measurementId);

      // Initialize queue system (NEW)
      await this._initializeQueueSystem();

      // Initialize pin manager (NEW - Phase 1)
      await this._initializePinManager();

      // alwaysOn surfaces (Tapko's own canvas page) have no entry button and no
      // way out: the whole page exists to be commented on, so a button that
      // toggles commenting would only ever be pressed once. Everywhere else the
      // button is the discoverable affordance and must stay.
      if (!this._isAlwaysOn()) {
        // Create floating entry button (pass shadow root)
        this.floatingButton.create(() => {
          if (this.positionManager?.wasDrag()) return; // click that ended a drag
          this._toggleFeedbackMode();
        }, this.shadowRoot);
        // Visitor drag/keyboard reposition (v2). dragEnabled:false is a kill switch.
        if (this.projectData?.widgetSettings?.dragEnabled !== false) {
          this.positionManager = new PositionManager({
            button: this.floatingButton.button,
            host: this.shadowHost,
            shadowRoot: this.shadowRoot,
            projectId: this.config.projectId,
            defaultCorner: resolveWidgetPosition(this.projectData?.widgetSettings?.position),
            track: (name) => analyticsManager.trackEvent(name),
          });
        }
        if (this.isDisabled) {
          this.floatingButton.setDisabled(true);
        }
        this.floatingButton.show();
      }

      // Setup ESC key handler
      this._setupEscapeHandler();

      this.isInitialized = true;
      this._isInitializing = false;

      // Dispatch initialized event
      dispatchCustomEvent(CONFIG.EVENTS.INITIALIZED, {
        version: CONFIG.VERSION,
        config: this.config,
        projectData: this.projectData,
        isDisabled: this.isDisabled,
        queueEnabled: this.queueManager?.initialized || false
      });

      console.log('[Tapko] Widget initialized', CONFIG.VERSION);

      // Guided first-comment entry — a link from Tapko's onboarding points
      // the owner at the entry button and asks them to press it. It does not
      // press it for them: the real interaction, the one their clients will
      // perform, begins with noticing that button, and an owner who never
      // performs it comes away thinking feedback mode is simply always on.
      // Non-fatal: a failure here must never break a page that only wanted
      // the widget present.
      // alwaysOn enters feedback mode itself, since nothing else will: there is
      // no entry button to press. Failure is non-fatal and leaves the canvas
      // readable, which is the more important half of the page.
      if (this._isAlwaysOn() && !this.isDisabled) {
        try {
          this._enterFeedbackMode();
        } catch (error) {
          console.warn('[Tapko] Could not enter always-on feedback mode:', error.message);
        }
      }

      // Both onboarding prompts coach the owner toward the entry button, so
      // they have nothing to point at on an alwaysOn surface.
      this.isGuidedFirstComment = !this._isAlwaysOn() && shouldShowFirstCommentPrompt(
        window.location.search,
        this.isDisabled,
        this._sessionStorage()
      );
      if (this.isGuidedFirstComment) {
        try {
          this.firstCommentPrompt.show(this.shadowRoot, () =>
            rememberDismissal(this._sessionStorage())
          );
        } catch (error) {
          console.warn('[Tapko] Could not show the first-comment prompt:', error.message);
        }
      }
    }

    /**
     * Inject widget styles into shadow DOM
     */
    _injectStyles() {
      if (!this.shadowStyleManager) {
        console.error('[Tapko] Shadow style manager not initialized');
        return;
      }

      // Inject main widget styles into shadow DOM
      this.shadowStyleManager.injectStyles(
        '__tapko_widget_styles',
        INJECTED_CSS  // Will be replaced by build process
      );
    }

    /**
     * Setup ESC key handler
     */
    _setupEscapeHandler() {
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          this._handleEscape();
        }
      });
    }

    /**
     * Handle ESC key press
     * First ESC closes active card, second ESC exits feedback mode
     */
    _handleEscape() {
      // Clear previous timeout
      if (this.escTimeout) {
        clearTimeout(this.escTimeout);
      }

      // Esc while recording stops it (keeping the recording) instead of
      // closing the card, which would cancel it.
      if (this.activeCard?.recordingManager?.isRecording) {
        this.activeCard.recordingManager.stopRecording();
        return;
      }

      // A card with a draft arms a discard hint first; the second Esc discards
      // (#137). Not counted toward the exit-feedback-mode presses.
      if (!this.drawingCanvas && this.activeCard?.hasDraft()) {
        if (this.activeCard.requestEscape()) this.activeCard = null;
        return;
      }

      this.escPressCount++;

      if (this.escPressCount === 1) {
        // First ESC: close the top layer. Drawing mode is opened from a card
        // and sits over it, so it goes first; closing the card underneath
        // left the full-screen drawing layer up, swallowing every later
        // click (no new comment card could open).
        if (this.drawingCanvas) {
          this._exitDrawingMode();
        } else if (this.activeCard) {
          this.activeCard.close();
          this.activeCard = null;
        }

        // Reset count after 1 second
        this.escTimeout = setTimeout(() => {
          this.escPressCount = 0;
        }, 1000);
      } else if (this.escPressCount === 2) {
        // Second ESC: exit feedback mode
        if (this.isInFeedbackMode) {
          this._exitFeedbackMode();
        }
        this.escPressCount = 0;
      }
    }

    /**
     * True when the host asked for an always-in-feedback-mode surface, where
     * there is no entry button and no exit. Used by Tapko's canvas page.
     */
    _isAlwaysOn() {
      return this.config.alwaysOn === true;
    }

    /**
     * The element pins and clicks are measured against, when the host supplied
     * one. Accepts an element or a selector string, resolved late (at init)
     * because a host framework may not have painted it when the script loads.
     * Returns null when absent or unresolvable, which puts the widget back on
     * its normal document-coordinate path.
     */
    _resolveAnchorEl() {
      const anchor = this.config.anchorEl;
      if (!anchor) return null;

      if (typeof anchor === 'string') {
        try {
          return document.querySelector(anchor);
        } catch (_) {
          console.warn('[Tapko] anchorEl is not a valid selector:', anchor);
          return null;
        }
      }

      return typeof anchor.getBoundingClientRect === 'function' ? anchor : null;
    }

    /**
     * sessionStorage, or null where the browser refuses it (private
     * browsing, blocked cookies) — merely reading the property can throw,
     * so every caller goes through here rather than touching it directly.
     */
    _sessionStorage() {
      try {
        return window.sessionStorage || null;
      } catch (_) {
        return null;
      }
    }

    /**
     * Toggle feedback mode
     */
    _toggleFeedbackMode() {
      if (this.isDisabled) {
        this.disabledPopup.show();
        return;
      }

      if (this.isInFeedbackMode) {
        this._exitFeedbackMode();
      } else {
        this._enterFeedbackMode();
      }
    }

    /**
     * Enter feedback mode
     */
    async _enterFeedbackMode() {
      if (this.isInFeedbackMode || this.isDisabled) return;

      debugLogger.logUserAction('enter-feedback-mode');
      debugLogger.checkpoint('enter-feedback-mode');
      this.isInFeedbackMode = true;

      // The prompt has been followed rather than rejected, so it is hidden
      // without recording a dismissal — a later page in the same session
      // can still show it if they never got as far as commenting.
      this.firstCommentPrompt.hide();

      // ...and hand over to the follow-up prompt. Feedback mode on its own
      // is a faint tint and a snackbar saying it is on; neither says that
      // the next move is to click the page, which is the step between
      // "installed" and "activated".
      if (shouldShowTapPrompt(this.isGuidedFirstComment, this._sessionStorage())) {
        try {
          this.tapAnywherePrompt.show(this.shadowRoot, () =>
            rememberTapDismissal(this._sessionStorage())
          );
        } catch (error) {
          console.warn('[Tapko] Could not show the tap prompt:', error.message);
        }
      }

      // Save original overflow but DON'T lock scroll - allow normal scrolling
      this._originalOverflow = document.body.style.overflow;

      // Hide floating button
      this.floatingButton.hide();

      // Show pins in feedback mode
      if (this.pinManager) {
        this.pinManager.show();
      }

      try {
        // Create feedback widget (view all feedback button)
        this.feedbackWidget = new FeedbackWidget();
        this.feedbackWidget.create(this.config.projectId, CONFIG.FEEDBACK_URL, this.shadowRoot, this.pinManager);

        // Create feedback overlay (shows glowing border and handles clicks)
        this.feedbackOverlay = new FeedbackModeOverlay();
        this.feedbackOverlay.create(
          (targetElement, coordinates) => {
            // User clicked on the page - create comment card
            this._createCommentCard(targetElement, coordinates);
          },
          () => {
            // User clicked exit - exit feedback mode
            this._exitFeedbackMode();
          },
          this.shadowRoot,
          { alwaysOn: this._isAlwaysOn() }
        );

        // Dispatch event
        dispatchCustomEvent(CONFIG.EVENTS.FEEDBACK_MODE_ENTERED);

        console.log('[Tapko] Entered feedback mode - click anywhere to add feedback');

      } catch (error) {
        console.error('[Tapko] Failed to enter feedback mode:', error);

        // Hide pins on error
        if (this.pinManager) {
          this.pinManager.hide();
        }

        // Clean up feedback widget if it was created
        if (this.feedbackWidget) {
          this.feedbackWidget.destroy();
          this.feedbackWidget = null;
        }

        // Clean up feedback overlay if it was created
        if (this.feedbackOverlay) {
          this.feedbackOverlay.destroy();
          this.feedbackOverlay = null;
        }

        // Reset state
        this.isInFeedbackMode = false;
        document.body.style.overflow = this._originalOverflow || '';
        this.floatingButton.show();

        // Notify user with a friendly error message
        alert('Failed to start feedback mode. Please try again.');

        // Dispatch error event
        dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
          message: error.message,
          stack: error.stack
        });
      }
    }

    /**
     * Exit feedback mode
     */
    _exitFeedbackMode() {
      if (!this.isInFeedbackMode) return;
      // No exit on an alwaysOn surface. ESC and the snackbar's exit button both
      // route here, and either one would leave the page with commenting off and
      // no button to turn it back on. Cards and drawing still close on ESC via
      // the first-press branch in _handleEscape.
      if (this._isAlwaysOn()) return;

      debugLogger.logUserAction('exit-feedback-mode');
      this.isInFeedbackMode = false;

      this.tapAnywherePrompt.hide();

      // Hide pins when exiting feedback mode
      if (this.pinManager) {
        this.pinManager.hide();
      }

      // Destroy feedback widget
      if (this.feedbackWidget) {
        this.feedbackWidget.destroy();
        this.feedbackWidget = null;
      }

      // Show floating button again
      this.floatingButton.show();

      // Restore scroll
      document.body.style.overflow = this._originalOverflow || '';

      // Close active card
      if (this.activeCard) {
        this.activeCard.close();
        this.activeCard = null;
      }

      // Exit drawing mode
      if (this.drawingCanvas) {
        this._exitDrawingMode();
      }

      // Destroy overlay
      if (this.feedbackOverlay) {
        this.feedbackOverlay.destroy();
        this.feedbackOverlay = null;
      }

      // Dispatch event
      dispatchCustomEvent(CONFIG.EVENTS.FEEDBACK_MODE_EXITED);

      console.log('[Tapko] Exited feedback mode');
    }

    /**
     * Create comment card at tapped location
     */
    _createCommentCard(element, coordinates) {
      if (!this.isInitialized || this.isDisabled) {
        return;
      }

      // A tap during a recording is page interaction, never a new comment:
      // replacing the card would cancel the recording.
      if (this.activeCard?.recordingManager?.isRecording) return;

      debugLogger.logUserAction('feedback-tap', { tag: element?.tagName, x: Math.round(coordinates?.x), y: Math.round(coordinates?.y) });

      // They have done the thing it asked for, so it goes away without being
      // recorded as a dismissal.
      this.tapAnywherePrompt.hide();
      debugLogger.checkpoint('comment-card-create');

      // A card holding a draft is never replaced by a stray tap (#137).
      if (this.activeCard?.hasDraft()) {
        this.activeCard.nudge();
        return;
      }

      // Close existing card
      if (this.activeCard) {
        this.activeCard.close();
      }

      try {
        // Create card in shadow root (pass pinManager for Phase 1)
        const anchorEl = this._resolveAnchorEl();

        const card = new CommentCard(element, coordinates, this.apiClient, this.shadowRoot, this.pinManager, {
          renderMode: this.projectData?.renderMode,
          screenshotMode: this.projectData?.screenshotMode,
          placeholderText: this.projectData?.widgetSettings?.placeholderText,
          submitButtonText: this.projectData?.widgetSettings?.submitButtonText,
          showBranding: this.projectData?.showBranding,
          maxRecordingSeconds: this.projectData?.maxRecordingSeconds,
          anchorEl,
          anchorBasis: this.config.anchorBasis,
          surface: this.config.surface,
        });

        // Set draw callback to enter drawing mode with screenshot and annotations.
        // On an anchored surface the "screenshot" is the anchor image itself
        // (CommentCard._captureFromAnchor), so Draw annotates the canvas rather
        // than a capture of the page displaying it.
        card.setDrawCallback((onComplete, screenshotData, existingAnnotations) => {
          this._enterDrawingMode(onComplete, screenshotData, existingAnnotations);
        });

        // Set feedback widget reference so it can be hidden during screenshot capture
        if (this.feedbackWidget) {
          card.setFeedbackWidget(this.feedbackWidget);
        }

        this.activeCard = card;

        // Remove from active when closed
        const originalClose = card.close.bind(card);
        card.close = (...args) => {
          originalClose(...args);
          if (this.activeCard === card) {
            this.activeCard = null;
          }
          // Restore snackbar when comment card is closed
          if (this.feedbackOverlay && this.feedbackOverlay.snackbar) {
            this.feedbackOverlay.snackbar.show('Feedback mode ON', {
              type: 'error',
              showExitButton: true,
              onExit: () => this._exitFeedbackMode()
            });
          }
        };

        dispatchCustomEvent(CONFIG.EVENTS.COMMENT_CREATED, {
          targetTag: element.tagName
        });
      } catch (error) {
        console.error('[Tapko] Error creating comment card:', error);
        dispatchCustomEvent(CONFIG.EVENTS.ERROR, {
          message: error.message,
          stack: error.stack
        });
      }
    }

    /**
     * Enter drawing mode with screenshot
     * @param {Function} onComplete - Callback when drawing is complete
     * @param {Object} screenshotData - Screenshot data (dataURL and metadata)
     */
    _enterDrawingMode(onComplete, screenshotData, existingAnnotations = null) {
      if (this.drawingCanvas) {
        this.drawingCanvas.destroy();
        this.drawingCanvas = null;
      }

      // Hide overlay and its snackbar while drawing
      if (this.feedbackOverlay) {
        this.feedbackOverlay.hide();
      }

      // Hide feedback widget while drawing
      if (this.feedbackWidget) {
        this.feedbackWidget.hide();
      }

      // Create drawing canvas with screenshot as background and existing annotations
      this.drawingCanvas = new DrawingCanvas();
      this.drawingCanvas.create(
        (drawingData) => {
          // Done callback (triggers when user clicks Done button)
          if (onComplete) {
            onComplete(drawingData);
          }
          this._exitDrawingMode();
        },
        () => {
          // Cancel/Exit callback - just exit drawing mode and restore comment card
          this._exitDrawingMode();
          if (this.activeCard) {
            this.activeCard.restore();
          }
        },
        this.shadowRoot,
        screenshotData,
        null,  // No onTap handler - user is annotating existing comment
        existingAnnotations  // NEW: Pass existing annotations for reopening
      );

      dispatchCustomEvent(CONFIG.EVENTS.DRAWING_STARTED);
    }

    /**
     * Exit drawing mode
     */
    _exitDrawingMode() {
      if (!this.drawingCanvas) return;

      // Restore overlay and feedback widget
      if (this.feedbackOverlay) {
        this.feedbackOverlay.show();
      }

      if (this.feedbackWidget) {
        this.feedbackWidget.show();
      }

      // Destroy canvas
      this.drawingCanvas.destroy();
      this.drawingCanvas = null;
    }

    /**
     * Programmatically enter feedback mode
     */
    enterFeedbackMode() {
      this._enterFeedbackMode();
    }

    /**
     * Programmatically exit feedback mode
     */
    exitFeedbackMode() {
      this._exitFeedbackMode();
    }

    /**
     * Close all active components
     */
    closeAll() {
      if (this.activeCard) {
        this.activeCard.close();
        this.activeCard = null;
      }
      if (this.isInFeedbackMode) {
        this._exitFeedbackMode();
      }
    }

    /**
     * Destroy widget and cleanup
     */
    destroy() {
      if (!this.isInitialized) return;

      // Exit feedback mode
      this._exitFeedbackMode();

      this.positionManager?.destroy();

      // Destroy floating button
      if (this.floatingButton) {
        this.floatingButton.destroy();
      }

      // Destroy disabled popup
      if (this.disabledPopup) {
        this.disabledPopup.destroy();
      }

      // Destroy the first-comment prompt
      if (this.firstCommentPrompt) {
        this.firstCommentPrompt.destroy();
      }

      // Destroy the follow-up tap prompt
      if (this.tapAnywherePrompt) {
        this.tapAnywherePrompt.destroy();
      }

      // Destroy feedback widget
      if (this.feedbackWidget) {
        this.feedbackWidget.destroy();
      }

      // Destroy analytics (NEW)
      analyticsManager.destroy();

      // Destroy queue system components (NEW)
      if (this.queueManager) {
        this.queueManager.destroy();
      }
      if (this.syncIndicator) {
        this.syncIndicator.destroy();
      }
      if (this.queueViewer) {
        this.queueViewer.destroy();
      }
      if (this.lifecycleManager) {
        this.lifecycleManager.destroy();
      }
      if (this.networkManager) {
        this.networkManager.destroy();
      }

      // Remove shadow host entirely (this removes all shadow DOM content)
      if (this.shadowHost && this.shadowHost.parentNode) {
        this.shadowHost.parentNode.removeChild(this.shadowHost);
      }

      // Clean up internal references
      if (window.Tapko._internal) {
        delete window.Tapko._internal;
      }

      this.shadowHost = null;
      this.shadowRoot = null;
      this.shadowStyleManager = null;
      this.eventBridge = null;

      // Clear session cache so subsequent pages don't auto-restore a destroyed widget
      try {
        sessionStorage.removeItem('tapko_session_config');
      } catch (e) { /* non-fatal */ }

      this.isInitialized = false;
      console.log('[Tapko] Widget destroyed');
    }

    /**
     * Get widget version
     */
    getVersion() {
      return CONFIG.VERSION;
    }

    /**
     * Check if widget is initialized
     */
    isReady() {
      return this.isInitialized;
    }

    /**
     * Get project status
     */
    getProjectStatus() {
      return {
        isInitialized: this.isInitialized,
        isDisabled: this.isDisabled,
        isInFeedbackMode: this.isInFeedbackMode,
        projectData: this.projectData
      };
    }

    /**
     * Initialize queue system (NEW)
     */
    async _initializeQueueSystem() {
      try {
        console.log('[Tapko] Initializing queue system...');

        // Create queue manager
        this.queueManager = new FeedbackQueueManager(this.apiClient, {
          maxRetries: 5,
          baseRetryDelay: 5000,
          maxRetryDelay: 120000,
          autoCleanup: true,
          completedRetentionDays: 1
        });

        // Initialize queue manager
        const initialized = await this.queueManager.init();

        if (initialized) {
          // Create UI components
          this.syncIndicator = new SyncStatusIndicator(this.queueManager);
          this.queueViewer = new QueueViewerModal(this.queueManager);
          this.lifecycleManager = new SyncLifecycleManager(this.queueManager, this.syncIndicator);
          this.networkManager = new NetworkStatusManager(this.queueManager, this.syncIndicator);

          console.log('[Tapko] Queue system initialized successfully');
        } else {
          console.warn('[Tapko] Queue system not available (IndexedDB not supported)');
        }
      } catch (error) {
        console.error('[Tapko] Failed to initialize queue system:', error);
      }
    }

    /**
     * Initialize pin manager (NEW - Phase 1)
     */
    async _initializePinManager() {
      try {
        console.log('[Tapko] Initializing pin manager...');

        // Create pin manager. The anchor, when present, replaces both the
        // document-coordinate positioning and the viewport-similarity filter —
        // see PinManager for why each is wrong against a fixed-size image.
        this.pinManager = new PinManager(this.shadowRoot, this.apiClient, {
          anchorEl: this._resolveAnchorEl(),
          anchorBasis: this.config.anchorBasis,
          surface: this.config.surface,
          onRetry: (queueId) => this.retryQueueItem(queueId)
        });

        // Initialize and fetch pins for current page
        await this.pinManager.init(this.config.projectId, window.location.href);

        // Setup scroll/resize handlers for pin position updates
        // Use requestAnimationFrame for smooth, synchronized updates
        let rafId = null;
        const updatePins = () => {
          if (rafId) {
            return; // Already scheduled
          }

          rafId = requestAnimationFrame(() => {
            if (this.pinManager) {
              this.pinManager.updateAllPinPositions();
            }
            rafId = null;
          });
        };

        window.addEventListener('scroll', updatePins, { passive: true });
        window.addEventListener('resize', updatePins, { passive: true });

        // Listen for feedback queued event to create pins immediately
        this.queueManager.on('queue:added', async ({ id, item }) => {
          console.log('[Tapko] Feedback queued, creating pin immediately:', id);

          const feedbackData = item.feedbackData;

          if (!feedbackData || !feedbackData.context) {
            console.warn('[Tapko] No context in feedback data, cannot create pin');
            return;
          }
          if (!this.pinManager.buildPosition(feedbackData.context)) {
            console.warn('[Tapko] No usable comment position in feedback data, cannot create pin');
            return;
          }

          try {
            // Create pin with queue ID immediately (will be updated with feedbackId later)
            const pinData = {
              id: id, // Use queue ID initially
              queueId: id, // Store queue ID for later updates
              projectId: feedbackData.projectId,
              pageUrl: feedbackData.context.pageUrl,
              position: this.pinManager.buildPosition(feedbackData.context),
              comment: {
                text: feedbackData.description || feedbackData.title || 'No comment text',
                createdAt: feedbackData.context.timestamp || new Date().toISOString()
              },
              createdAt: feedbackData.context.timestamp || new Date().toISOString(),
              createdInThisBrowser: true
            };

            await this.pinManager.createPin(pinData);
            console.log('[Tapko] Pin created immediately after queueing:', id);
          } catch (error) {
            console.error('[Tapko] Failed to create immediate pin:', error);
          }
        });

        // A comment that ran out of retries must not keep looking posted.
        this.queueManager.on('queue:item-failed', ({ id }) => {
          this.pinManager.setPinNotSent(id, true);
        });

        // Retry-all from the banner puts every "Not sent" pin back to normal.
        this.queueManager.on('queue:retry-all', () => {
          this.pinManager.getPins().forEach(({ data }) => {
            if (data.notSent) this.pinManager.setPinNotSent(data.id, false);
          });
        });

        // Failed comments survive in the browser queue across reloads, but the
        // backend has never heard of them, so init() cannot redraw their pins.
        await this._restoreFailedPins();

        // Listen for successful feedback submissions to update pins with backend feedbackId
        this.queueManager.on('queue:item-completed', async ({ id, feedbackId, feedbackData }) => {
          console.log('[Tapko] Queue item completed, updating pin with feedbackId:', { id, feedbackId });

          if (!feedbackId) {
            console.warn('[Tapko] No feedbackId provided, pin will keep queue ID');
            return;
          }

          try {
            // Update the existing pin with the real feedbackId from backend
            const existingPin = this.pinManager.getPins().get(id);
            if (existingPin) {
              // Remove old pin with queue ID
              await this.pinManager.removePin(id);

              // Create new pin with backend feedbackId
              const pinData = {
                id: feedbackId,
                queueId: id,
                projectId: feedbackData.projectId,
                pageUrl: feedbackData.context.pageUrl,
                position: this.pinManager.buildPosition(feedbackData.context),
                comment: {
                  text: feedbackData.description || feedbackData.title || 'No comment text',
                  createdAt: feedbackData.context.timestamp || new Date().toISOString()
                },
                createdAt: feedbackData.context.timestamp || new Date().toISOString(),
                createdInThisBrowser: true
              };

              await this.pinManager.createPin(pinData);
              console.log('[Tapko] Pin updated with backend feedbackId:', feedbackId);
            } else {
              console.warn('[Tapko] No existing pin found for queue ID:', id);
            }
          } catch (error) {
            console.error('[Tapko] Failed to update pin with feedbackId:', error);
          }
        });

        console.log('[Tapko] Pin manager initialized successfully');
      } catch (error) {
        console.error('[Tapko] Failed to initialize pin manager:', error);
      }
    }

    /**
     * Redraw "Not sent" pins for comments that failed in an earlier page load,
     * and show the failed banner again so the reviewer knows about them.
     */
    async _restoreFailedPins() {
      if (!this.queueManager || !this.pinManager) return;
      try {
        const failed = await this.queueManager.getAll({ status: 'failed' });
        if (!failed || failed.length === 0) return;

        const here = this.pinManager._normalizeUrl(window.location.href);
        for (const item of failed) {
          const feedbackData = item.feedbackData;
          const context = feedbackData && feedbackData.context;
          if (!context || this.pinManager.getPins().has(item.id)) continue;
          if (this.pinManager._normalizeUrl(context.pageUrl || '') !== here) continue;
          const position = this.pinManager.buildPosition(context);
          if (!position) continue;

          await this.pinManager.createPin({
            id: item.id,
            queueId: item.id,
            projectId: feedbackData.projectId,
            pageUrl: context.pageUrl,
            position,
            comment: {
              text: feedbackData.description || feedbackData.title || 'No comment text',
              createdAt: context.timestamp || new Date().toISOString()
            },
            createdAt: context.timestamp || new Date().toISOString(),
            createdInThisBrowser: true
          });
          this.pinManager.setPinNotSent(item.id, true);
        }

        if (this.syncIndicator) await this.syncIndicator.showFailed();
      } catch (error) {
        console.error('[Tapko] Failed to restore failed-comment pins:', error);
      }
    }

    /**
     * Show queue viewer modal (NEW)
     */
    showQueueViewer() {
      if (this.queueViewer) {
        this.queueViewer.open();
      }
    }

    /**
     * Close queue viewer modal (NEW)
     */
    closeQueueViewer() {
      if (this.queueViewer) {
        this.queueViewer.close();
      }
    }

    /**
     * Retry a specific queue item (NEW)
     */
    async retryQueueItem(itemId) {
      if (!this.queueManager) return;

      try {
        const item = await this.queueManager.getById(itemId);
        if (item) {
          item.attempts = 0;
          item.error = null;
          await this.queueManager.updateItem(itemId, item);
          await this.queueManager.updateStatus(itemId, 'pending');
          if (this.pinManager) this.pinManager.setPinNotSent(itemId, false);

          // Trigger processing
          setTimeout(() => this.queueManager.processQueue(), 500);
        }
      } catch (error) {
        console.error('[Tapko] Error retrying queue item:', error);
      }
    }

    /**
     * Remove a specific queue item (NEW)
     */
    async removeQueueItem(itemId) {
      if (!this.queueManager) return;

      try {
        await this.queueManager.remove(itemId);
      } catch (error) {
        console.error('[Tapko] Error removing queue item:', error);
      }
    }

    /**
     * Get queue statistics (NEW)
     */
    async getQueueStats() {
      if (!this.queueManager) {
        return { pending: 0, processing: 0, failed: 0, completed: 0 };
      }

      return await this.queueManager.getQueueStats();
    }

  }

  // Create global instance
  const tapko = new TapkoWidget();

  // Expose public API
  window[CONFIG.NAMESPACE] = {
    // Core methods
    init: tapko.init.bind(tapko),
    destroy: tapko.destroy.bind(tapko),

    // Feedback mode control
    enterFeedbackMode: tapko.enterFeedbackMode.bind(tapko),
    exitFeedbackMode: tapko.exitFeedbackMode.bind(tapko),

    // Utility methods
    closeAll: tapko.closeAll.bind(tapko),
    getVersion: tapko.getVersion.bind(tapko),
    isReady: tapko.isReady.bind(tapko),
    getProjectStatus: tapko.getProjectStatus.bind(tapko),

    // Queue system methods (NEW)
    showQueueViewer: tapko.showQueueViewer.bind(tapko),
    closeQueueViewer: tapko.closeQueueViewer.bind(tapko),
    retryQueueItem: tapko.retryQueueItem.bind(tapko),
    removeQueueItem: tapko.removeQueueItem.bind(tapko),
    getQueueStats: tapko.getQueueStats.bind(tapko),

    // Direct access to managers (for advanced usage)
    get queueManager() { return tapko.queueManager; },
    get syncIndicator() { return tapko.syncIndicator; },
    get queueViewer() { return tapko.queueViewer; },

    // Config (read-only)
    config: CONFIG,

    // Events enum
    events: CONFIG.EVENTS
  };

  // A host that calls Tapko.init() itself, with options this script cannot
  // reconstruct (alwaysOn, anchorEl), marks its script tag data-tapko-manual.
  // Auto-restore is suppressed for the whole document in that case: it replays
  // only projectId/userId/projectData/isDisabled, so on such a page it would
  // race the host's own mount and win with the WRONG configuration — an
  // ordinary widget, floating button and all, on a page built for neither.
  const isManualInit = () => !!document.querySelector('script[data-tapko-manual]');

  // Restores widget config cached by a prior page in this session/tab.
  // Shared by: no-snippet pages, SPA route changes, and bfcache restores.
  const restoreFromSession = () => {
    if (isManualInit()) return;
    try {
      const cached = sessionStorage.getItem('tapko_session_config');
      if (cached) {
        const { projectId, apiKey, userId, projectData, isDisabled } = JSON.parse(cached);
        if (projectId) {
          window[CONFIG.NAMESPACE].init({
            projectId, apiKey, userId,
            _cachedProjectData: projectData,
            _isDisabled: isDisabled
          }).catch(error => {
            console.error('[Tapko] Session restore failed:', error);
            sessionStorage.removeItem('tapko_session_config');
          });
        }
      }
    } catch (e) {
      sessionStorage.removeItem('tapko_session_config');
    }
  };

  // Auto-init if data attribute is present
  const autoInitScript = document.querySelector('script[data-tapko-project-id]');
  if (autoInitScript) {
    const projectId = autoInitScript.getAttribute('data-tapko-project-id');
    const apiKey = autoInitScript.getAttribute('data-tapko-api-key');
    const userId = autoInitScript.getAttribute('data-tapko-user-id');

    if (projectId) {
      window[CONFIG.NAMESPACE].init({ projectId, apiKey, userId }).catch(error => {
        console.error('[Tapko] Auto-init failed:', error);
      });
    }
  } else {
    // No snippet on this page — check if a prior page cached the config in this session.
    // Wait for DOMContentLoaded so document.body exists before init tries to appendChild.
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', restoreFromSession);
    } else {
      restoreFromSession();
    }
  }

  // Re-attach/refresh on SPA client-side route changes. The widget's shadow
  // host is position:fixed and survives framework re-renders, so it never
  // visually disappears — but pins are fetched once per document and
  // filtered by pageUrl, so without this they stay stuck on whichever route
  // the widget script first ran on. pushState/replaceState don't fire any
  // native event, so patch them once (covers every router — React Router,
  // Next.js, Vue Router, etc. — since they all go through the History API).
  const handleRouteChange = () => {
    if (!tapko.isInitialized) {
      restoreFromSession();
    } else if (tapko.pinManager) {
      tapko.pinManager.refreshForUrl(window.location.href).catch((error) => {
        console.error('[Tapko] Failed to refresh pins for new route:', error);
      });
    }
  };

  window.addEventListener('popstate', handleRouteChange);

  ['pushState', 'replaceState'].forEach((method) => {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      window.dispatchEvent(new Event('tapko:locationchange'));
      return result;
    };
  });
  window.addEventListener('tapko:locationchange', handleRouteChange);

  // Re-attach widget when browser restores a bfcache page (Back/Forward navigation)
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && !tapko.isInitialized) {
      restoreFromSession();
    }
  });

})(window, document);
