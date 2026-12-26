/**
 * Screenshot Utilities
 * Captures viewport-only screenshots and generates thumbnails using dom-to-image
 *
 * IMPORTANT: This captures ONLY the visible viewport at the current scroll position,
 * NOT the entire page from top to bottom.
 *
 * Uses dom-to-image library for better CSS compatibility, especially with:
 * - External stylesheets (CORS-enabled)
 * - Modern CSS features (gradients, custom properties, etc.)
 * - WordPress and other CMS styling
 */

import { ScreenshotPermissionOverlay } from '../components/ScreenshotPermissionOverlay.js';
import debugLogger from './DebugLogger.js';
import { CONFIG } from '../config.js';

// CRITICAL MEMORY FIX: Rate limiter to prevent rapid consecutive captures
// This allows time for GPU memory to be released between captures
let lastCaptureTime = 0;
const MIN_CAPTURE_INTERVAL = 1000; // 1 second minimum between captures

/**
 * Load html-to-image library dynamically
 * Used only for internal widget content capture (drawing overlays)
 */
async function loadHtmlToImage() {
  if (window.htmlToImage) return window.htmlToImage;
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/dist/html-to-image.js';
    script.onload = () => resolve(window.htmlToImage);
    script.onerror = () => reject(new Error('Failed to load html-to-image'));
    document.head.appendChild(script);
  });
}

/**
 * Draw pin marker and comment card bubble onto an existing canvas context.
 * Called after the video frame is drawn so nothing touches the GPU compositor.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Object} overlay
 * @param {number} overlay.pinX   - Pin centre X in CSS viewport pixels
 * @param {number} overlay.pinY   - Pin centre Y in CSS viewport pixels
 * @param {Object} overlay.cardRect - {left, top, width, height} of the card in CSS pixels
 * @param {string} overlay.cardText - Comment text to render inside the card
 * @param {number} scale - CSS-pixel → video-pixel ratio (videoWidth / viewportWidth)
 */
function _drawWidgetOverlay(ctx, overlay, scale) {
  const { pinX, pinY, cardRect, cardText } = overlay;

  ctx.save();
  ctx.scale(scale, scale);

  // --- Pin dot (mirrors .dtc-comment-pin CSS) ---
  const PIN_RADIUS = 6;
  ctx.beginPath();
  ctx.arc(pinX, pinY, PIN_RADIUS, 0, Math.PI * 2);
  ctx.fillStyle = '#4f46e5';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  // Subtle drop shadow ring
  ctx.beginPath();
  ctx.arc(pinX, pinY, PIN_RADIUS + 3, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(79, 70, 229, 0.35)';
  ctx.lineWidth = 2;
  ctx.stroke();

  // --- Card bubble ---
  if (cardRect) {
    const { left, top, width, height } = cardRect;
    const RADIUS = 12;
    const PADDING = 12;

    // White rounded rect with shadow
    ctx.shadowColor = 'rgba(0,0,0,0.15)';
    ctx.shadowBlur = 12 / scale;
    ctx.shadowOffsetY = 4 / scale;
    ctx.beginPath();
    ctx.moveTo(left + RADIUS, top);
    ctx.lineTo(left + width - RADIUS, top);
    ctx.quadraticCurveTo(left + width, top, left + width, top + RADIUS);
    ctx.lineTo(left + width, top + height - RADIUS);
    ctx.quadraticCurveTo(left + width, top + height, left + width - RADIUS, top + height);
    ctx.lineTo(left + RADIUS, top + height);
    ctx.quadraticCurveTo(left, top + height, left, top + height - RADIUS);
    ctx.lineTo(left, top + RADIUS);
    ctx.quadraticCurveTo(left, top, left + RADIUS, top);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.shadowColor = 'transparent';

    // Border
    ctx.strokeStyle = '#e5e7eb';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Comment text
    if (cardText) {
      ctx.fillStyle = '#1f2937';
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textBaseline = 'top';

      // Word-wrap text within card width
      const maxLineWidth = width - PADDING * 2;
      const words = cardText.split(' ');
      let line = '';
      let lineY = top + PADDING;
      const lineHeight = 18;

      for (const word of words) {
        const test = line ? `${line} ${word}` : word;
        if (ctx.measureText(test).width > maxLineWidth && line) {
          ctx.fillText(line, left + PADDING, lineY);
          line = word;
          lineY += lineHeight;
          if (lineY + lineHeight > top + height - PADDING) break;
        } else {
          line = test;
        }
      }
      if (line) ctx.fillText(line, left + PADDING, lineY);
    }
  }

  ctx.restore();
}

/**
 * Capture viewport-only screenshot using Screen Capture API
 * This method bypasses CORS and gradient rendering issues
 * @param {Object} options - Screenshot options
 * @param {ShadowRoot} options.shadowRoot - Optional shadow root to show permission overlay in
 * @param {boolean} options.keepWidgetVisible - If true, keeps the widget visible in screenshot (for showing pin markers)
 */
async function captureViewportScreenshot(options = {}) {
  debugLogger.startOperation('Capture viewport screenshot');

  // Rate limit to prevent rapid consecutive captures (GPU memory needs time to be released)
  const now = Date.now();
  const timeSinceLastCapture = now - lastCaptureTime;

  if (timeSinceLastCapture < MIN_CAPTURE_INTERVAL && lastCaptureTime !== 0) {
    const waitTime = MIN_CAPTURE_INTERVAL - timeSinceLastCapture;
    await new Promise(resolve => setTimeout(resolve, waitTime));
  }

  lastCaptureTime = Date.now();

  // Check memory before attempting capture - delay if elevated
  if (performance.memory) {
    const memoryPercent = (performance.memory.usedJSHeapSize / performance.memory.jsHeapSizeLimit) * 100;

    if (memoryPercent > 1.2) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  const timingStart = performance.now();

  const { shadowRoot, keepWidgetVisible = false, widgetOverlay = null } = options;
  let permissionOverlay = null;

  try {
    // Get current viewport and scroll position
    const scrollX = window.pageXOffset || document.documentElement.scrollLeft;
    const scrollY = window.pageYOffset || document.documentElement.scrollTop;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const devicePixelRatio = window.devicePixelRatio || 1;

    // Cap maximum resolution to prevent GPU memory exhaustion (720p max)
    const MAX_WIDTH = 1280;
    const MAX_HEIGHT = 720;

    // On Retina/HiDPI displays getDisplayMedia allocates an IOSurface at physical pixels
    // (viewport * DPR), so a 1280×720 CSS constraint becomes 2560×1440 on DPR=2 — 4×
    // the GPU memory. Force constraints to physical-pixel budget by capping at DPR=1.
    const captureDPR = Math.min(devicePixelRatio, 1);
    let idealWidth  = Math.floor(viewportWidth  * captureDPR);
    let idealHeight = Math.floor(viewportHeight * captureDPR);

    // Scale down if viewport exceeds limits
    if (idealWidth > MAX_WIDTH || idealHeight > MAX_HEIGHT) {
      const scale = Math.min(MAX_WIDTH / idealWidth, MAX_HEIGHT / idealHeight);
      idealWidth  = Math.floor(idealWidth  * scale);
      idealHeight = Math.floor(idealHeight * scale);
    }

    // Get shadow host reference (we'll hide it after permission is granted)
    const shadowHost = document.getElementById('tapko-widget-shadow-host');
    const originalDisplay = shadowHost ? shadowHost.style.display : null;

    try {
      // Hide shadow host BEFORE getDisplayMedia and wait for the compositor to repaint.
      // With preferCurrentTab, Chrome grabs the tab's GPU compositor frame immediately
      // when getDisplayMedia resolves — if the widget is still composited at that moment
      // Chrome processes it at 2x DPR on HiDPI displays, crashing the GPU process.
      // Hiding first + awaiting two rAF cycles ensures the compositor has repainted
      // without the widget before the capture frame is grabbed.
      debugLogger.checkpoint('shadow-hide', { idealWidth, idealHeight, devicePixelRatio });
      if (shadowHost) shadowHost.style.display = 'none';

      // Freeze all CSS animations and transitions on the host page before capture.
      // Active animated layers each hold a composited IOSurface tile; pausing them
      // collapses that GPU memory pressure before Chrome allocates the capture buffer.
      document.body.style.setProperty('animation-play-state', 'paused', 'important');
      document.body.style.setProperty('transition', 'none', 'important');
      // Notify host page so it can pause canvas/WebGL rAF loops if desired.
      document.dispatchEvent(new CustomEvent('tapko:capture-start'));

      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => requestAnimationFrame(resolve));
      debugLogger.checkpoint('shadow-hide-raf-done');

      // Show permission overlay if shadowRoot is provided
      if (shadowRoot) {
        permissionOverlay = new ScreenshotPermissionOverlay(shadowRoot);
        permissionOverlay.show();
        debugLogger.checkpoint('permission-overlay-shown');
        // Small delay to ensure overlay is visible before permission prompt
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      debugLogger.checkpoint('getDisplayMedia-start');
      debugLogger.logUserAction('screenshot-permission-prompt-shown', { idealWidth, idealHeight });

      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          mediaSource: 'screen',
          width: { ideal: idealWidth, max: MAX_WIDTH },
          height: { ideal: idealHeight, max: MAX_HEIGHT }
        },
        audio: false,
        preferCurrentTab: true
      });

      debugLogger.checkpoint('getDisplayMedia-resolved');
      debugLogger.logUserAction('screenshot-permission-granted');

      // Permission granted! Hide the overlay
      if (permissionOverlay) {
        permissionOverlay.hide();
        permissionOverlay = null;
      }

      // Create video element to capture the stream
      const video = document.createElement('video');
      video.srcObject = stream;
      video.autoplay = true;
      video.playsInline = true;

      debugLogger.checkpoint('video-element-created');

      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = reject;
        setTimeout(() => reject(new Error('Video load timeout')), 5000);
      });

      debugLogger.checkpoint('video-metadata-loaded', {
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        dpr: devicePixelRatio,
        canvasAllocMB: ((video.videoWidth * video.videoHeight * 4) / 1024 / 1024).toFixed(1)
      });

      await new Promise(resolve => setTimeout(resolve, 100));

      debugLogger.checkpoint('canvas-create', { videoWidth: video.videoWidth, videoHeight: video.videoHeight });
      const canvas = document.createElement('canvas');

      debugLogger.checkpoint('canvas-size', { width: video.videoWidth, height: video.videoHeight, allocBytes: video.videoWidth * video.videoHeight * 4 });
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      debugLogger.checkpoint('canvas-context');
      const ctx = canvas.getContext('2d');

      debugLogger.checkpoint('canvas-drawImage');
      ctx.drawImage(video, 0, 0);

      // Composite pin and card on top of the captured frame without touching the GPU
      // compositor. The scale converts CSS viewport pixels → captured video pixels.
      if (widgetOverlay) {
        const scale = video.videoWidth / viewportWidth;
        _drawWidgetOverlay(ctx, widgetOverlay, scale);
        debugLogger.checkpoint('widget-overlay-drawn');
      }

      debugLogger.checkpoint('tracks-stop');
      stream.getTracks().forEach(track => track.stop());

      debugLogger.checkpoint('toDataURL-start');
      const dataURL = canvas.toDataURL('image/jpeg', 0.85);
      debugLogger.checkpoint('toDataURL-done', { dataURLLength: dataURL.length });

      // Clean up temporary objects to prevent memory leaks
      video.srcObject = null;
      video.src = '';
      video.load();
      canvas.width = 0;
      canvas.height = 0;

      const timingEnd = performance.now();
      console.log(`[Tapko] Screenshot captured in ${(timingEnd - timingStart).toFixed(0)}ms`);

      debugLogger.endOperation('Capture viewport screenshot', {
        success: true,
        duration: `${(timingEnd - timingStart).toFixed(2)}ms`
      });

      return {
        dataURL,
        metadata: {
          scrollX,
          scrollY,
          viewportWidth,
          viewportHeight,
          devicePixelRatio,
          timestamp: new Date().toISOString(),
          url: window.location.href,
          userAgent: navigator.userAgent,
          method: 'screen-capture-api'
        }
      };

    } catch (innerError) {
      // Hide overlay on error
      if (permissionOverlay) {
        permissionOverlay.hide();
        permissionOverlay = null;
      }
      throw innerError;
    } finally {
      if (shadowHost) shadowHost.style.display = originalDisplay;
      // Guarantee animation state is restored even if capture fails mid-way.
      document.body.style.removeProperty('animation-play-state');
      document.body.style.removeProperty('transition');
      document.dispatchEvent(new CustomEvent('tapko:capture-end'));
    }

  } catch (error) {
    debugLogger.error('Screenshot capture failed', {
      errorName: error.name,
      errorMessage: error.message,
      stack: error.stack
    });

    // Ensure overlay is hidden in case of any error
    if (permissionOverlay) {
      permissionOverlay.hide();
    }

    console.error('[Tapko] Screenshot capture failed:', error);

    debugLogger.endOperation('Capture viewport screenshot', {
      success: false,
      error: error.message
    });

    // Provide helpful error messages
    if (error.name === 'NotAllowedError') {
      throw new Error('Screenshot permission denied. Please allow screen capture when prompted.');
    } else if (error.name === 'NotSupportedError') {
      throw new Error('Screen capture not supported in this browser.');
    } else {
      throw new Error(`Failed to capture screenshot: ${error.message}`);
    }
  }
}


/**
 * Generate thumbnail from screenshot
 *
 * @param {string} screenshotDataURL - Base64 data URL of the screenshot
 * @param {number} maxWidth - Maximum width (default 25)
 * @param {number} maxHeight - Maximum height (default 25)
 * @returns {Promise<string>} Thumbnail data URL
 */
async function generateThumbnail(screenshotDataURL, maxWidth = 25, maxHeight = 25) {
  const timingStart = performance.now();
  return new Promise((resolve, reject) => {
    try {
      const img = new Image();

      img.onload = () => {
        let width = img.width;
        let height = img.height;

        if (width > maxWidth || height > maxHeight) {
          const aspectRatio = width / height;

          if (width > height) {
            width = maxWidth;
            height = maxWidth / aspectRatio;
          } else {
            height = maxHeight;
            width = maxHeight * aspectRatio;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);

        const thumbnailDataURL = canvas.toDataURL('image/png', 0.8);

        // Clean up to prevent memory leaks
        canvas.width = 0;
        canvas.height = 0;
        img.src = '';

        const timingEnd = performance.now();
        console.log(`[Tapko] Thumbnail generated in ${(timingEnd - timingStart).toFixed(0)}ms`);
        resolve(thumbnailDataURL);
      };

      img.onerror = () => {
        reject(new Error('Failed to load screenshot image for thumbnail generation'));
      };

      img.src = screenshotDataURL;
    } catch (error) {
      reject(new Error(`Thumbnail generation failed: ${error.message}`));
    }
  });
}

/**
 * Convert data URL to Blob
 */
function dataURLToBlob(dataURL) {
  const arr = dataURL.split(',');
  const mime = arr[0].match(/:(.*?);/)[1];
  const bstr = atob(arr[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);

  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }

  return new Blob([u8arr], { type: mime });
}

/**
 * Credentials mode for a snapshot asset fetch. Same-origin assets can sit
 * behind the page's own auth (session cookie, staging basic auth), and with
 * 'omit' they 401, stay un-inlined, and render broken. Only the page's own
 * origin gets credentials; every cross-origin asset stays 'omit'.
 */
function _credentialsFor(url) {
  try {
    return new URL(url, location.href).origin === location.origin ? 'same-origin' : 'omit';
  } catch {
    return 'omit';
  }
}

// Time budgets so a heavy page can never hold the user hostage during capture.
const RENDER_TIMEOUT_MS = 12000;   // renderer POST (URL and html modes)
const INLINE_BUDGET_MS = 5000;     // total DOM asset-inlining time
const INLINE_CONCURRENCY = 8;      // parallel asset fetches while inlining

let _inlineSignal = null;          // set only while a DOM capture is inlining
let _inlineActive = 0;
const _inlineWaiters = [];

function _startInlineBudget(signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    console.warn(`[Tapko] DOM inlining budget (${INLINE_BUDGET_MS}ms) hit, continuing with partial inlining`);
    ctrl.abort();
  }, INLINE_BUDGET_MS);
  // A cancelled capture (user skipped, #162) stops the asset fetches at once.
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  _inlineSignal = ctrl.signal;
  return () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    _inlineSignal = null;
  };
}

/** fetch() for snapshot assets: concurrency-capped, aborted when the inline budget expires. */
async function _assetFetch(url) {
  if (_inlineActive >= INLINE_CONCURRENCY) await new Promise(r => _inlineWaiters.push(r));
  _inlineActive++;
  try {
    const opts = { mode: 'cors', credentials: _credentialsFor(url) };
    if (_inlineSignal) opts.signal = _inlineSignal;
    return await fetch(url, opts);
  } finally {
    _inlineActive--;
    _inlineWaiters.shift()?.();
  }
}

/**
 * POST a render request with a hard timeout. Rejects with name 'TimeoutError'
 * on timeout, or the caller signal's reason (AbortError) when cancelled.
 */
async function _postRender(body, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new DOMException(`Renderer timed out after ${RENDER_TIMEOUT_MS}ms`, 'TimeoutError')),
    RENDER_TIMEOUT_MS
  );
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(CONFIG.API.rendererUrl + '/render', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Fetch a URL and return a base64 data-URI, or null on failure / size limit.
 */
async function _fetchAsDataURI(url, maxBytes = 512 * 1024) {
  try {
    const res = await _assetFetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size > maxBytes) return null;
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/**
 * Resolve every @import url(...) in a CSS string by fetching the imported
 * stylesheet and splicing its text in place, recursively (an @import'd file
 * can itself @import another). Without this, @font-face rules that a page
 * pulls in via `@import url('https://fonts.googleapis.com/...')` — common in
 * bundled/Tailwind CSS — are invisible to the <link>-only inlining below, so
 * the renderer never sees the font-family declaration at all and silently
 * falls back to a system font.
 */
async function _resolveCSSImports(css, baseUrl, depth = 0) {
  if (depth > 5) return css; // guard against pathological/circular @import chains
  // \s* not \s+ — Tailwind v4/Lightning CSS minifies to `@import"url"` with
  // no space before the quote (confirmed in production: Vite build output).
  const importPattern = /@import\s*(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])[^;]*;/g;
  const matches = [...css.matchAll(importPattern)];
  if (!matches.length) return css;
  const replacements = await Promise.allSettled(
    matches.map(async m => {
      const original = m[0];
      const href = m[1] || m[2];
      try {
        const absolute = new URL(href, baseUrl).href;
        const res = await _assetFetch(absolute);
        if (!res.ok) return { original, replacement: original };
        // url()s in the imported sheet are relative to IT, not to the importer.
        const importedCss = _absolutizeCSSUrls(await _resolveCSSImports(await res.text(), absolute, depth + 1), absolute);
        return { original, replacement: importedCss };
      } catch {
        return { original, replacement: original };
      }
    })
  );
  let result = css;
  for (const r of replacements) {
    if (r.status === 'fulfilled' && r.value.replacement !== r.value.original) {
      result = result.replace(r.value.original, r.value.replacement);
    }
  }
  return result;
}

const FONT_URL = /\.(woff2?|ttf|eot|otf)(\?.*)?$/i;
const FONT_MAX_BYTES = 400 * 1024;          // per font file
const FONT_BUDGET_BYTES = 2 * 1024 * 1024;  // all inlined fonts of one capture

/** Absolute URL for a CSS url() value, or null for data:/unparseable ones. */
function _absoluteCSSUrl(href, baseUrl) {
  if (!href || href.startsWith('data:') || href.startsWith('#')) return null;
  try { return new URL(href, baseUrl).href; } catch { return null; }
}

/** Rewrite every relative url() in a CSS string to an absolute one (no fetching). */
function _absolutizeCSSUrls(css, baseUrl) {
  return css.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (all, href) => {
    const abs = _absoluteCSSUrl(href.trim(), baseUrl);
    return abs ? `url("${abs}")` : all;
  });
}

/**
 * Font files this page actually fetched (resource timing), so only the faces
 * in use are inlined, not every unicode-range subset a font CSS declares.
 */
function _loadedFontUrls() {
  try {
    return new Set(performance.getEntriesByType('resource')
      .filter(e => FONT_URL.test(e.name) || /^https:\/\/fonts\.gstatic\.com\//.test(e.name))
      .map(e => e.name));
  } catch { return new Set(); }
}

/**
 * Inline all url() references inside a CSS string. Returns the modified CSS.
 * Every url() that is not inlined is made absolute: the renderer opens the
 * snapshot with <base href> = the page URL, so a url() relative to an external
 * stylesheet (../media/font.woff2) would resolve against the wrong path.
 *
 * Fonts: the renderer's origin (tapko-render.invalid) is cross-origin to the
 * site, and a font served without CORS headers for it is blocked, so the
 * render falls back to a system font (lusion.co, #127). With a `fonts`
 * context ({ loaded: Set, bytesLeft }), fonts the page loaded are inlined
 * from the visitor's browser (same origin, warm cache) up to a byte budget.
 */
async function _inlineCSSUrls(css, baseUrl, fonts = null) {
  css = await _resolveCSSImports(css, baseUrl);
  const urlPattern = /url\(\s*["']?([^"')]+)["']?\s*\)/g;
  const matches = [...css.matchAll(urlPattern)];
  const replacements = await Promise.allSettled(
    matches.map(async m => {
      const original = m[0];
      const absolute = _absoluteCSSUrl(m[1].trim(), baseUrl);
      if (!absolute) return { original, replacement: original };
      const keep = { original, replacement: `url("${absolute}")` };
      if (FONT_URL.test(absolute) || (fonts && fonts.loaded.has(absolute))) {
        if (!fonts || !fonts.loaded.has(absolute) || fonts.bytesLeft <= 0) return keep;
        const dataURI = await _fetchAsDataURI(absolute, Math.min(FONT_MAX_BYTES, fonts.bytesLeft));
        if (!dataURI) return keep;
        const b64 = dataURI.slice(dataURI.indexOf(',') + 1);
        const bytes = Math.floor(b64.length * 3 / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
        if (bytes > fonts.bytesLeft) return keep;
        fonts.bytesLeft -= bytes;
        const ext = (absolute.match(FONT_URL) || [])[1];
        const mime = ext ? `font/${ext.toLowerCase()}` : 'font/woff2';
        return { original, replacement: `url("${dataURI.replace(/^data:[^;,]*/, `data:${mime}`)}")` };
      }
      const dataURI = await _fetchAsDataURI(absolute);
      return dataURI ? { original, replacement: `url("${dataURI}")` } : keep;
    })
  );
  let result = css;
  for (const r of replacements) {
    if (r.status === 'fulfilled' && r.value.replacement !== r.value.original) {
      result = result.replace(r.value.original, r.value.replacement);
    }
  }
  return result;
}

/**
 * <style> blocks: resolve @import, then inline the fonts of each @font-face
 * rule (next/font and similar inject @font-face into <style> with page-relative
 * URLs). Other url()s stay as they are; the renderer fetches them via <base>.
 */
async function _inlineFontFaces(css, baseUrl, fonts) {
  css = await _resolveCSSImports(css, baseUrl);
  const blocks = [...new Set(css.match(/@font-face\s*\{[^}]*\}/g) || [])];
  const done = await Promise.all(blocks.map(b => _inlineCSSUrls(b, baseUrl, fonts).catch(() => b)));
  blocks.forEach((b, i) => { if (done[i] !== b) css = css.split(b).join(done[i]); });
  return css;
}

// ---------------------------------------------------------------------------
// Payload size utilities
// ---------------------------------------------------------------------------

/** Accurate UTF-8 byte count of a string (matches what the network sends). */
function _measureBytes(str) {
  return new TextEncoder().encode(str).length;
}

// Max serialized HTML size before triggering reduction (0.5 MB headroom below
// API Gateway's hard 6 MB limit, leaving room for the JSON envelope).
const PAYLOAD_LIMIT_BYTES = 5.5 * 1024 * 1024;

// ---------------------------------------------------------------------------
// DOM reduction helpers — all operate on the *cloned* node, never the live page
// ---------------------------------------------------------------------------

/**
 * Strip data-* attributes that no stylesheet selects on. Not all of them:
 * Vue scoped styles are `.door[data-v-f0db7165]{height:var(--height)}`, and
 * Radix/Tailwind state styles are `[data-state=open]`; with the attributes
 * gone those rules stop matching and sections collapse (santalarch.com: page
 * 15 000 px shorter, so every pinned section landed elsewhere).
 * data-tapko-* are our own snapshot stamps that later levels read.
 */
function _stripDataAttributes(rootEl) {
  // A stylesheet left as <link> (too big to inline) can select on any of them.
  if (rootEl.querySelector('link[rel="stylesheet"]')) return;
  const used = new Set();
  rootEl.querySelectorAll('style').forEach(st => {
    for (const m of (st.textContent || '').matchAll(/\[\s*(data-[\w-]+)/g)) used.add(m[1]);
  });
  rootEl.querySelectorAll('*').forEach(el => {
    [...el.attributes]
      .filter(a => a.name.startsWith('data-') && !a.name.startsWith('data-tapko-') && !used.has(a.name))
      .forEach(a => el.removeAttribute(a.name));
  });
}

/**
 * Remove elements that are provably hidden from the rendered output.
 * Limited to inline-style detection — the clone has no layout engine so
 * getComputedStyle() returns empty values on detached nodes.
 */
function _stripHiddenElements(rootEl) {
  // Not [aria-hidden]: that is an accessibility hint, not visibility. Sites mark
  // their decorative hero canvases/backgrounds with it (jjettas.com's WebGL
  // hero, grail-app.com's backdrop), and removing them blanked the capture.
  rootEl.querySelectorAll('[hidden]').forEach(el => el.remove());
  rootEl.querySelectorAll('[style]').forEach(el => {
    const s = el.getAttribute('style') || '';
    // (?<![\w-]): `backface-visibility: hidden` is not `visibility: hidden` (jjettas.com's hero wrapper).
    if (/(?<![\w-])display\s*:\s*none/i.test(s) || /(?<![\w-])visibility\s*:\s*hidden/i.test(s)) {
      el.remove();
    }
  });
}

/**
 * Remove <style> blocks that exceed maxBytes. Targets CSS frameworks and
 * base64-encoded web fonts embedded via @font-face.
 */
function _stripLargeStyleBlocks(rootEl, maxBytes = 100 * 1024) {
  rootEl.querySelectorAll('style').forEach(el => {
    if (_measureBytes(el.textContent) > maxBytes) el.remove();
  });
}

/**
 * Remove elements whose document-absolute top edge is further than
 * (scrollY + viewportHeight * (1 + buffer)) pixels from the top of the page.
 *
 * Only strips *below* the viewport — elements above can still affect layout
 * (floats, flex/grid parents, sticky headers, CSS custom properties on ancestors).
 * Elements far below the fold are outside the renderer's clip region and have
 * no influence on the visible area.
 *
 * Positions are read from the data-tapko-rect-top attribute stamped onto the
 * live DOM *before* cloning (where layout information is available).
 *
 * @param {Element} rootEl        - Cloned document root
 * @param {number}  scrollY       - Current vertical scroll offset (px)
 * @param {number}  viewportHeight - Current viewport height (px)
 * @param {number}  buffer        - Extra viewport-heights of content to keep below
 *                                  the fold (default 2 = keep 3× viewport heights)
 */
function _stripBelowViewport(rootEl, scrollY, viewportHeight, buffer = 2) {
  const cutoff = scrollY + viewportHeight * (1 + buffer);
  rootEl.querySelectorAll('body > *, body > * > *').forEach(el => {
    const top = parseFloat(el.getAttribute('data-tapko-rect-top') || 'NaN');
    if (!isNaN(top) && top > cutoff) el.remove();
  });
  // Clean up the temporary position attributes
  rootEl.querySelectorAll('[data-tapko-rect-top]').forEach(el =>
    el.removeAttribute('data-tapko-rect-top')
  );
}

/**
 * Re-serialise the (mutated) clone and return the minified HTML string.
 * Extracted so the reduction loop can re-measure after each pass.
 */
// No whitespace minification: whitespace between tags is layout. SplitText /
// GSAP markup is `<div class="word">a</div> <div class="word">b</div>`, and
// collapsing `>\s+<` to `><` glued every word together, so paragraphs
// rendered one word per line and pushed flex-centred headings out of place
// (bos.studiofreight.dev). Inline links/spans separated by a space broke the
// same way.
// The doctype is not part of documentElement, and without it the renderer
// lays the snapshot out in quirks mode (body height, line boxes around
// images, table font inheritance all differ).
function _serialiseClone(clone) {
  const doctype = document.doctype ? `<!DOCTYPE ${document.doctype.name}>` : '';
  // XMLSerializer escapes text nodes, but <style> is raw text for the HTML
  // parser the renderer uses: `.a > .b` would arrive as `.a &gt; .b`, silently
  // killing every child-combinator rule (resn.co.nz: `.background > div` sizes
  // the WebGL wrapper, which collapsed to 0x0 and clipped the canvas away).
  return doctype + new XMLSerializer().serializeToString(clone).replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/g,
    (_, open, css, close) => open + css.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&') + close
  );
}

// Elements whose start tag makes the HTML parser close an open <p>.
const P_CLOSERS = 'address,article,aside,blockquote,details,dialog,div,dl,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hgroup,hr,main,menu,nav,ol,p,pre,section,table,ul';
const P_BOX_PROPS = ['display', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'color', 'text-align', 'text-transform'];

/**
 * A DOM built by script can hold a block inside a <p> (GSAP SplitText wraps
 * every word of a paragraph in <div class="word">), which no HTML parse can
 * produce: the renderer's parser closes the <p> at the first <div>, so each
 * word becomes its own block or flex item and the paragraph renders one word
 * per line (bos.studiofreight.dev). Such a <p> becomes a <div> carrying the
 * <p>'s live box and type styles, since `p { ... }` rules no longer match it.
 * Must run before anything is removed from the clone so clone and live <p>
 * lists pair up by index.
 * ponytail: <p> only. Other parse-hostile nesting (a in a, div in tr) would
 * need the renderer to load the snapshot as XHTML instead.
 */
function _fixParagraphNesting(clone) {
  const liveParagraphs = document.querySelectorAll('p');
  clone.querySelectorAll('p').forEach((p, i) => {
    if (!p.querySelector(P_CLOSERS)) return;
    const div = document.createElement('div');
    for (const attr of p.attributes) div.setAttribute(attr.name, attr.value);
    const live = liveParagraphs[i];
    if (live) {
      const cs = getComputedStyle(live);
      const computed = P_BOX_PROPS.map(k => `${k}:${cs.getPropertyValue(k)}`).join(';');
      div.setAttribute('style', `${computed};${p.getAttribute('style') || ''}`);
    }
    div.append(...p.childNodes);
    p.replaceWith(div);
  });
}

/**
 * Apply DOM reduction strategies in order of ascending fidelity impact.
 * Each level is cumulative — level N applies everything from levels 1..N.
 *
 * Level 1 — zero visual impact:
 *   data-* attributes, aria-hidden/hidden/inline-display:none elements,
 *   elements > 3 viewport heights below the fold
 * Level 2 — no visible change in the viewport:
 *   inlined images that are not on screen (their layout box stays, the
 *   renderer clip never shows them), below-viewport buffer 2×
 * Level 3 — minor impact:
 *   every inlined image except canvas snapshots, <style> blocks > 100 KB,
 *   below-viewport buffer 1×
 * Level 4 — significant impact (unstyled render):
 *   all <style> blocks, below-viewport buffer 0
 * Images go before stylesheets: dropping the site's CSS was the first thing
 * that happened to every page over the limit (sweet-tape.com: 16 MB of
 * inlined images, rendered as unstyled HTML).
 *
 * @param {Element} clone         - The mutable document clone
 * @param {number}  scrollY       - Vertical scroll position at capture time
 * @param {number}  viewportHeight
 * @param {number}  level         - Reduction level 1–4
 * @returns {string} Re-serialised, minified HTML
 */
function _reducePayload(clone, scrollY, viewportHeight, level) {
  if (level >= 1) {
    _stripDataAttributes(clone);
    _stripHiddenElements(clone);
    _stripBelowViewport(clone, scrollY, viewportHeight, 2);
  }
  if (level >= 2) {
    _stripBelowViewport(clone, scrollY, viewportHeight, 1);
    clone.querySelectorAll('img[src^="data:"]:not([data-tapko-inview])').forEach(img => img.removeAttribute('src'));
  }
  if (level >= 3) {
    clone.querySelectorAll('img[src^="data:"]:not([data-tapko-canvas])').forEach(img => img.removeAttribute('src'));
    _stripLargeStyleBlocks(clone, 100 * 1024);
  }
  if (level >= 4) {
    _stripBelowViewport(clone, scrollY, viewportHeight, 0);
    clone.querySelectorAll('style').forEach(el => el.remove());
  }
  return _serialiseClone(clone);
}

const CANVAS_SNAPSHOT_MAX_BYTES = 500 * 1024;

/**
 * True when every pixel of the canvas reads back fully transparent. A WebGL
 * canvas without preserveDrawingBuffer reads like that once its frame has
 * been presented, and JPEG-encoding it gives an opaque black box that hides
 * the page behind it (sweet-tape.com's hero). Skipped snapshots leave the
 * transparent <canvas>, which is closer to what the user saw than black.
 */
function _canvasReadsTransparent(live) {
  try {
    const probe = document.createElement('canvas');
    probe.width = 16; probe.height = 9;
    const ctx = probe.getContext('2d');
    ctx.drawImage(live, 0, 0, 16, 9);
    const d = ctx.getImageData(0, 0, 16, 9).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) return false;
    return true;
  } catch { return false; }
}

/**
 * JPEG data URI of a live canvas, or null (tainted / still too big). A
 * full-viewport canvas at DPR 2 (a WebGL scene behind the whole page) is
 * usually over the cap at its backing-store size, which used to leave a
 * blank <canvas> in the clone; retry it at CSS-pixel size, where the
 * renderer's DPR upscale costs a little sharpness instead of the scene.
 */
function _canvasToDataURI(live) {
  // A canvas with transparent areas (sweet-tape's hero: just the tape on a
  // transparent buffer, the green page is DOM behind it) must keep its alpha:
  // JPEG turns transparent into an opaque black box over the page. WebP keeps
  // alpha at JPEG-like size (browsers that cannot encode it return PNG, which
  // then steps down below).
  const type = _canvasHasAlpha(live) ? 'image/webp' : 'image/jpeg';
  const full = live.toDataURL(type, 0.7);
  if (full.length <= CANVAS_SNAPSHOT_MAX_BYTES) return full;
  const rect = live.getBoundingClientRect();
  const css = Math.min(1, rect.width / live.width || 1, rect.height / live.height || 1);
  // Grainy video-frame canvases (zrk.technology) stay over the cap at CSS
  // size and quality 0.6, and used to be dropped to a blank <canvas>; keep
  // stepping down, a soft scene beats an empty one.
  for (const [k, q] of [[1, 0.6], [0.75, 0.5], [0.5, 0.5], [0.35, 0.4]]) {
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(live.width * css * k));
    small.height = Math.max(1, Math.round(live.height * css * k));
    small.getContext('2d').drawImage(live, 0, 0, small.width, small.height);
    const reduced = small.toDataURL(type, q);
    small.width = small.height = 0;
    if (reduced.length <= CANVAS_SNAPSHOT_MAX_BYTES) return reduced;
  }
  return null;
}

/**
 * JPEG data URI of the frame a live <video> is showing, or null (no decoded
 * frame yet, off screen, cross-origin taint, or over the snapshot cap). Drawn
 * at the element's CSS box times the page DPR, never above the video's own size.
 */
function _videoFrameToDataURI(live, viewportWidth, viewportHeight) {
  if (!live || live.readyState < 2 || !live.videoWidth || !live.videoHeight) return null; // < HAVE_CURRENT_DATA
  const r = live.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < viewportHeight && r.right > 0 && r.left < viewportWidth)) return null;
  const dpr = window.devicePixelRatio || 1;
  const k = Math.min(1, (r.width * dpr) / live.videoWidth, (r.height * dpr) / live.videoHeight);
  const c = document.createElement('canvas');
  try {
    for (const [scale, q] of [[1, 0.7], [0.6, 0.6], [0.4, 0.5]]) {
      c.width = Math.max(1, Math.round(live.videoWidth * k * scale));
      c.height = Math.max(1, Math.round(live.videoHeight * k * scale));
      const ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(live, 0, 0, c.width, c.height);
      const uri = c.toDataURL('image/jpeg', q); // throws on a cross-origin (tainted) video
      if (uri.length <= CANVAS_SNAPSHOT_MAX_BYTES) return uri;
    }
    return null;
  } catch {
    return null;
  } finally {
    c.width = c.height = 0;
  }
}

/** True when any sampled pixel of the canvas is not fully opaque. */
function _canvasHasAlpha(live) {
  try {
    const probe = document.createElement('canvas');
    probe.width = 64; probe.height = 36;
    const ctx = probe.getContext('2d');
    ctx.drawImage(live, 0, 0, 64, 36);
    const d = ctx.getImageData(0, 0, 64, 36).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  } catch { /* tainted: toDataURL will throw too */ }
  return false;
}

/**
 * Resolve on the next animation frame, or after `ms` if rAF is throttled
 * (background tab, hidden iframe) so a capture never hangs on it.
 */
function _nextFrame(ms = 100) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
  });
}

/**
 * Stamp every currently-stuck position:sticky element with its displacement
 * (dx,dy) from its unstuck position. Measured by briefly making the element
 * position:relative;top:0;left:0 and restoring its inline style, all inside
 * the synchronous snapshot.
 */
function _stampStickyOffsets() {
  document.querySelectorAll('body *').forEach(el => {
    const cs = getComputedStyle(el);
    _stampFixedState(el, cs);
    if (cs.position !== 'sticky') return;
    const now = el.getBoundingClientRect();
    const saved = el.getAttribute('style');
    el.style.setProperty('position', 'relative', 'important');
    el.style.setProperty('top', '0px', 'important');
    el.style.setProperty('left', '0px', 'important');
    const home = el.getBoundingClientRect();
    if (saved === null) el.removeAttribute('style'); else el.setAttribute('style', saved);
    const dx = Math.round(now.left - home.left), dy = Math.round(now.top - home.top);
    if (dx || dy) el.setAttribute('data-tapko-sticky', `${dx},${dy}`);
  });
}

/**
 * Take the live-DOM part of a DOM capture: everything that reads layout,
 * scroll, canvas pixels or iframe documents. It runs synchronously inside one
 * animation frame so the result is the page as it was at that moment, and so
 * WebGL canvases without preserveDrawingBuffer are read in the same frame
 * their render loop drew them (our rAF callback runs after the page's,
 * which was registered a frame earlier). Everything after this works on the
 * detached clone only.
 */
async function _snapshotDOM(maxWaitMs = 300) {
  return new Promise(resolve => {
    const t0 = Date.now(); let done = false;
    const frames = new Map(); // live canvas -> JPEG data URI read in a frame where it was drawn
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(_snapshotDOMSync(frames)); };
    // rAF throttled (background tab): snapshot anyway.
    const timer = setTimeout(finish, maxWaitMs + 300);
    // A WebGL canvas without preserveDrawingBuffer only reads back inside the
    // frame its own render callback ran in (grail-app.com: ~40% of frames, 0%
    // outside rAF; sweet-tape.com: every frame). Poll frame by frame and keep
    // the first non-transparent read of each big on-screen canvas. Canvases
    // that never read (empty overlays) just run the wait out.
    // On-demand renderers (react-three-fiber frameloop="demand", r3f-scroll-rig
    // on 14islands.com) draw nothing while the page is idle, so the buffer
    // reads empty on every frame. They redraw on a window scroll event: send
    // one (scrollY is unchanged, so scroll handlers are no-ops) before our
    // next rAF, so the page's redraw is queued ahead of our read.
    let nudged = false;
    // The user scrolling during the wait (right after Submit) would move the
    // page under the snapshot: stop waiting for canvas frames and take it now,
    // so at most one frame of scroll leaks in (#125).
    const sx = window.scrollX, sy = window.scrollY;
    const scrolled = () => window.scrollX !== sx || window.scrollY !== sy;
    const tick = () => {
      if (done) return;
      if (scrolled() || _collectCanvasFrames(frames) || Date.now() - t0 > maxWaitMs) return finish();
      if (!nudged) { nudged = true; window.dispatchEvent(new Event('scroll')); }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** Cache a readable frame of each on-screen canvas covering >=10% of the viewport. True when all are cached. */
function _collectCanvasFrames(frames, minFraction = 0.1) {
  const vw = window.innerWidth, vh = window.innerHeight; let all = true;
  for (const c of document.querySelectorAll('canvas')) {
    if (frames.has(c)) continue;
    const r = c.getBoundingClientRect();
    const w = Math.min(r.right, vw) - Math.max(r.left, 0), h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (!(w > 0 && h > 0 && c.width && c.height && (w * h) / (vw * vh) >= minFraction)) continue;
    if (_canvasReadsTransparent(c)) { all = false; continue; }
    try { const uri = _canvasToDataURI(c); if (uri) frames.set(c, uri); } catch { /* tainted */ }
  }
  return all;
}

/**
 * CSS-in-JS libraries (styled-components, emotion, JSS) add rules with
 * CSSStyleSheet.insertRule in production. Those rules live only in the CSSOM:
 * the <style> element's text stays empty, so cloneNode() copies an empty tag
 * and the renderer paints the page without them (#151, #152). Copy the live
 * rules into the clone's <style> elements, paired by index, and append
 * document.adoptedStyleSheets as one extra <style>.
 */
function _copyCSSOMRules(clone) {
  const serialise = sheet => {
    try { return [...sheet.cssRules].map(r => r.cssText).join('\n'); } catch { return null; } // cross-origin
  };
  const liveStyles = [...document.querySelectorAll('style')];
  const cloneStyles = [...clone.querySelectorAll('style')];
  liveStyles.forEach((live, i) => {
    const target = cloneStyles[i];
    if (!target || !live.sheet) return;
    const rules = serialise(live.sheet);
    // Only rules that are not already in the text: a normal <style> parses its
    // text into the same rules, so leave it alone and keep its formatting.
    if (!rules) return;
    const text = live.textContent.trim();
    if (!text || live.sheet.cssRules.length > _countTextRules(text)) target.textContent = rules;
  });
  const adopted = document.adoptedStyleSheets || [];
  const adoptedCSS = adopted.map(serialise).filter(Boolean).join('\n');
  if (adoptedCSS) {
    const style = document.createElement('style');
    style.setAttribute('data-tapko-adopted', '1');
    style.textContent = adoptedCSS;
    clone.querySelector('head')?.appendChild(style);
  }
}

/** Rough count of top-level rules in CSS text (a fresh parse of the text). */
function _countTextRules(css) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    return sheet.cssRules.length;
  } catch {
    return Infinity; // can't tell: keep the text as it is
  }
}

/**
 * A fixed element's visible state is often set at runtime: an auto-hiding
 * header slid off with translateY(-100%), a menu faded out. The renderer opens
 * the snapshot fresh, so a state that came from a transition, a Web Animation
 * or a scroll-direction script can be lost and the element shows again on top
 * of the content (hellomonday.com header, #152). Bake the computed transform,
 * opacity and visibility of every fixed element into its inline style.
 */
const _FROZEN_FIXED_PROPS = ['transform', 'translate', 'opacity', 'visibility'];
function _stampFixedState(el, cs) {
  if (cs.position !== 'fixed') return;
  const state = _FROZEN_FIXED_PROPS
    .map(prop => [prop, cs.getPropertyValue(prop)])
    .filter(([, v]) => v)
    .map(([p, v]) => `${p}:${v}`)
    .join(';');
  if (state) el.setAttribute('data-tapko-fixed', state);
}

function _applyFixedState(clone) {
  clone.querySelectorAll('[data-tapko-fixed]').forEach(el => {
    el.getAttribute('data-tapko-fixed').split(';').forEach(decl => {
      const i = decl.indexOf(':');
      if (i > 0) el.style.setProperty(decl.slice(0, i), decl.slice(i + 1), 'important');
    });
    // Mid-transition values must not animate again in the renderer.
    el.style.setProperty('transition', 'none', 'important');
    el.removeAttribute('data-tapko-fixed');
  });
}

/**
 * The page background painted at Submit, baked onto the clone's <html> and
 * <body>. A colour a script applied (a GSAP tween, a theme switch) can come
 * from state the fresh render doesn't rebuild, and the renderer then paints
 * white (hellomonday.com lavender, #151). Transparent values are left alone so
 * the normal body-to-canvas background propagation still applies.
 */
function _applyPageBackground(clone) {
  const transparent = v => !v || v === 'transparent' || /^rgba\([^)]*,\s*0\)$/.test(v);
  const pairs = [[document.documentElement, clone], [document.body, clone.querySelector('body')]];
  pairs.forEach(([live, target]) => {
    if (!live || !target) return;
    const bg = getComputedStyle(live).backgroundColor;
    if (!transparent(bg)) target.style.setProperty('background-color', bg, 'important');
  });
}

function _snapshotDOMSync(glFrames) {
  // 1. Capture scroll position before any DOM mutations
  const scrollX = window.scrollX || window.pageXOffset;
  const scrollY = window.scrollY || window.pageYOffset;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  // 1b. Snapshot every CSS custom property currently on :root from the LIVE DOM.
  //     Scripts are stripped from the clone later, so any values that JS wrote via
  //     element.style.setProperty() or framework init would be lost. We freeze them
  //     here and re-inject them into the clone as a high-priority inline <style> block
  //     so the renderer sees the same layout state the user sees.
  const liveRootStyle = getComputedStyle(document.documentElement);
  const frozenCustomProps = [];
  for (let i = 0; i < liveRootStyle.length; i++) {
    const prop = liveRootStyle[i];
    if (prop.startsWith('--')) {
      const val = liveRootStyle.getPropertyValue(prop).trim();
      if (val) frozenCustomProps.push(`${prop}:${val}`);
    }
  }

  // 2. Stamp document-absolute top positions onto elements BEFORE cloning.
  //    The live DOM has layout; the clone will not. These are used by
  //    _stripBelowViewport() to prune content far below the fold.
  document.querySelectorAll('body > *, body > * > *').forEach(el => {
    const rect = el.getBoundingClientRect();
    el.setAttribute('data-tapko-rect-top', (rect.top + scrollY).toFixed(0));
  });
  // position:sticky offsets. The renderer lays the snapshot out with nothing
  // scrolling (the body is shifted by margin-top instead), so a stuck element
  // would jump back to its natural spot, often a whole section away from where
  // the user saw it (santalarch.com, jjettas.com pinned panes). Measure how far
  // each one is displaced from its unstuck position and bake that in.
  _stampStickyOffsets();
  // Images on screen: reduction level 2 drops only the other inlined images.
  document.querySelectorAll('img').forEach(el => {
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < viewportHeight && r.right > 0 && r.left < viewportWidth) el.setAttribute('data-tapko-inview', '1');
  });

  // 3. Deep clone the full document, then immediately clean up the live DOM
  const clone = document.documentElement.cloneNode(true);
  document.querySelectorAll('[data-tapko-rect-top],[data-tapko-inview],[data-tapko-sticky],[data-tapko-fixed]').forEach(el => {
    el.removeAttribute('data-tapko-rect-top');
    el.removeAttribute('data-tapko-inview');
    el.removeAttribute('data-tapko-sticky');
    el.removeAttribute('data-tapko-fixed');
  });
  _applyFixedState(clone);
  _copyCSSOMRules(clone);
  _applyPageBackground(clone);
  clone.querySelectorAll('[data-tapko-sticky]').forEach(el => {
    const [dx, dy] = el.getAttribute('data-tapko-sticky').split(',');
    el.style.setProperty('position', 'relative', 'important');
    el.style.setProperty('top', `${dy}px`, 'important');
    el.style.setProperty('left', `${dx}px`, 'important');
    el.removeAttribute('data-tapko-sticky');
  });
  _fixParagraphNesting(clone);

  // 3b. (before anything is removed from the clone, so clone and live
  //     canvases/iframes still pair up by index) Replace <canvas> with <img> snapshots — use JPEG and skip if > 500 KB.
  //     Every attribute (class, id, style, width, height) is carried over:
  //     the canvas's CSS box comes from them, and a bare <img> with only the
  //     backing-store size laid out at e.g. 2880x352 instead of 1440x176 on
  //     DPR 2 and lost its absolute positioning.
  const canvasEls = [...clone.querySelectorAll('canvas')];
  const liveCanvases = [...document.querySelectorAll('canvas')];
  canvasEls.forEach((cloneCanvas, i) => {
    const live = liveCanvases[i];
    if (!live || !live.width || !live.height) return;
    try {
      const dataURI = (glFrames && glFrames.get(live)) || (_canvasReadsTransparent(live) ? null : _canvasToDataURI(live));
      if (!dataURI) return;
      const img = document.createElement('img');
      for (const attr of cloneCanvas.attributes) img.setAttribute(attr.name, attr.value);
      img.setAttribute('width', live.width);
      img.setAttribute('height', live.height);
      img.setAttribute('data-tapko-canvas', '1'); // survives reduction level 3
      const r = live.getBoundingClientRect();
      if (r.bottom > 0 && r.top < viewportHeight && r.right > 0 && r.left < viewportWidth) img.setAttribute('data-tapko-inview', '1');
      img.src = dataURI;
      cloneCanvas.replaceWith(img);
    } catch { /* tainted canvas — leave as-is */ }
  });

  // 3c. (same index pairing as canvases) A playing <video> is not part of the
  //     clone's state: the renderer would reload it from its src, usually
  //     showing nothing or the CSS background behind it (cuberto.com's hero,
  //     #129). Bake the frame the user saw in as the poster and stop the clone
  //     from loading the video, so the poster is what gets painted.
  const videoEls = [...clone.querySelectorAll('video')];
  const liveVideos = [...document.querySelectorAll('video')];
  videoEls.forEach((cloneVideo, i) => {
    const frame = _videoFrameToDataURI(liveVideos[i], viewportWidth, viewportHeight);
    if (!frame) return;
    cloneVideo.setAttribute('poster', frame);
    cloneVideo.removeAttribute('src');
    cloneVideo.removeAttribute('autoplay');
    cloneVideo.setAttribute('preload', 'none');
    cloneVideo.querySelectorAll('source').forEach(el => el.remove());
  });

  // 4j. Inline same-origin <iframe> content. cloneNode(true) only copies the
  // <iframe src="..."> tag itself — the live contentDocument (where the real
  // rendered content lives for iframe-embedded apps/previews) is never part
  // of the clone. Without this, the renderer paints an empty iframe shell —
  // a blank rectangle where the embedded content should be. Cross-origin
  // iframes can't be introspected (browser same-origin policy blocks
  // contentDocument access), so those are left as-is; there's no way to
  // capture their content from here.
  const iframeEls = [...clone.querySelectorAll('iframe')];
  const liveIframes = [...document.querySelectorAll('iframe')];
  iframeEls.forEach((cloneIframe, i) => {
    const live = liveIframes[i];
    if (!live) return;
    try {
      const doc = live.contentDocument;
      if (!doc || !doc.body) return; // cross-origin or not yet loaded
      const inner = doc.documentElement.cloneNode(true);
      inner.querySelectorAll('script, noscript').forEach(el => el.remove());
      const wrapper = document.createElement('div');
      wrapper.setAttribute('data-tapko-iframe-inline', 'true');
      const rect = live.getBoundingClientRect();
      wrapper.style.cssText = `width:${rect.width}px;height:${rect.height}px;overflow:hidden;`;
      wrapper.appendChild(inner);
      cloneIframe.replaceWith(wrapper);
    } catch { /* cross-origin iframe — leave as-is */ }
  });


  // 4a. Remove the Tapko widget itself
  clone.querySelector('#tapko-widget-shadow-host')?.remove();

  // 4b. Freeze JS-initialized CSS custom properties AND animations BEFORE
  //     stripping scripts. Appending to the end of <head> ensures these rules
  //     win over earlier stylesheet declarations at the same specificity.
  //     The renderer opens this HTML as a FRESH document (file:// navigation),
  //     so every animation starts at t=0. animation-play-state:paused freezes
  //     it there — at its 0% keyframe — which for any entrance animation
  //     (opacity:0→1, fill-mode:both) means the element is frozen invisible,
  //     not "stable". animation-duration:0 instead collapses the animation to
  //     its end state instantly (0% and 100% both apply within the same
  //     instant, and the last-declared/100% wins), landing on the fully
  //     revealed frame regardless of fill-mode.
  {
    const freezeStyle = document.createElement('style');
    const customPropRule = frozenCustomProps.length
      ? `:root{${frozenCustomProps.join(';')}}`
      : '';
    const animationFreezeRule =
      '*, *::before, *::after{animation-duration:0s!important;animation-delay:0s!important;transition-duration:0s!important;}';
    freezeStyle.textContent = customPropRule + animationFreezeRule;
    clone.querySelector('head')?.appendChild(freezeStyle);
  }

  // 4c. Remove scripts and noscript elements
  clone.querySelectorAll('script, noscript').forEach(el => el.remove());

  // 4d. Mask sensitive elements
  clone.querySelectorAll('.mk-mask, [data-mk-mask], .mk-exclude, [data-mk-exclude]').forEach(el => el.remove());

  // 4e. Fix scroll position so renderer paints the correct area.
  // The renderer screenshots the top-left `viewportWidth x viewportHeight` of
  // the document, unscrolled. Shifting body up/left by the scroll offset only
  // works if <html> is clipped to the viewport size — otherwise <html> grows
  // to fit the shifted body and the renderer's capture lands on the empty
  // space now sitting above/left of the real content (blank screenshot for
  // any scrollY/scrollX > 0, i.e. most real-world captures).
  clone.style.cssText += `; scroll-behavior: auto !important; overflow: hidden !important; width: ${viewportWidth}px !important; height: ${viewportHeight}px !important;`;
  const bodyClone = clone.querySelector('body');
  if (bodyClone) {
    bodyClone.style.setProperty('overflow', 'visible', 'important');
    bodyClone.style.marginTop = `-${scrollY}px`;
    bodyClone.style.marginLeft = `-${scrollX}px`;
  }

  return { clone, scrollX, scrollY, viewportWidth, viewportHeight, devicePixelRatio: window.devicePixelRatio || 1 };
}

/**
 * The same big data URI repeated across <style> rules (jjettas.com: one
 * 434 KB texture used by four rules, 4.9 MB in total) becomes one custom
 * property on :root that every rule references with var().
 */
function _dedupeStyleDataURIs(clone, minBytes = 20 * 1024) {
  const re = /url\(\s*(["']?)(data:[^"')]+)\1\s*\)/g;
  const styles = [...clone.querySelectorAll('style')];
  const counts = new Map();
  styles.forEach(st => { for (const m of st.textContent.matchAll(re)) if (m[2].length >= minBytes && !m[2].startsWith('data:font/')) counts.set(m[2], (counts.get(m[2]) || 0) + 1); });
  const dups = [...counts].filter(([, n]) => n > 1).map(([uri]) => uri);
  if (!dups.length) return;
  const names = new Map(dups.map((uri, i) => [uri, `--tapko-d${i}`]));
  styles.forEach(st => {
    st.textContent = st.textContent.replace(re, (all, q, uri) => (names.has(uri) ? `var(${names.get(uri)})` : all));
  });
  const holder = document.createElement('style');
  holder.textContent = `:root{${dups.map(uri => `${names.get(uri)}:url("${uri}")`).join(';')}}`;
  clone.querySelector('head')?.prepend(holder);
}

/**
 * Capture screenshot by serializing the DOM, inlining assets, and sending
 * the HTML to the configured server-side renderer.
 *
 * Returns { dataURL, metadata } matching the shape of captureViewportScreenshot.
 * @param {Object} options - Options forwarded from captureScreenshot
 * @param {Object} [options.widgetOverlay] - Pin and card overlay data
 * @param {Promise<Object>} [options.snapshot] - A _snapshotDOM() taken earlier
 *   (at click time); without it the live DOM is snapshotted now.
 */
async function captureDOMScreenshot(options = {}) {
  const timingStart = performance.now();
  const { clone, scrollX, scrollY, viewportWidth, viewportHeight, devicePixelRatio } =
    await (options.snapshot || _snapshotDOM());
  const timingSnapshot = performance.now();

  // CSS first, with its own budget: images and fonts used to share one 5 s budget and
  // starved the stylesheets, so the renderer got unstyled HTML (#121).
  let endInlineBudget = _startInlineBudget(options.signal);
  const fonts = { loaded: _loadedFontUrls(), bytesLeft: FONT_BUDGET_BYTES };

  // 4g. Inline <link rel="stylesheet"> — skip files > 200 KB to avoid bloat
  //     from CSS frameworks; strip comments from those we do inline.
  const linkEls = [...clone.querySelectorAll('link[rel="stylesheet"][href]')];
  await Promise.allSettled(linkEls.map(async link => {
    const href = link.getAttribute('href');
    if (!href) return;
    try {
      const absolute = new URL(href, location.href).href;
      const res = await _assetFetch(absolute);
      if (!res.ok) return;
      let css = await res.text();
      if (_measureBytes(css) > 200 * 1024) return; // leave <link> tag, skip inlining
      css = css.replace(/\/\*[\s\S]*?\*\//g, ''); // strip CSS comments
      css = await _inlineCSSUrls(css, absolute, fonts);
      const style = document.createElement('style');
      style.textContent = css;
      link.replaceWith(style);
    } catch { /* leave original link if fetch fails */ }
  }));

  // 4g2. Resolve @import inside existing <style> blocks (framework-bundled CSS
  //      commonly ships this way — e.g. Next.js/Tailwind builds that @import
  //      a Google Fonts stylesheet at the top of the bundle instead of using
  //      a <link> tag). Skipped here, the @font-face rule it contains never
  //      reaches the renderer and the page silently falls back to a system font.
  const styleEls = [...clone.querySelectorAll('style')];
  await Promise.allSettled(styleEls.map(async style => {
    const css = style.textContent;
    if (!css || !/@import|@font-face/.test(css)) return;
    style.textContent = css.includes('@font-face')
      ? await _inlineFontFaces(css, location.href, fonts)
      : await _resolveCSSImports(css, location.href);
  }));

  endInlineBudget();
  endInlineBudget = _startInlineBudget(options.signal);

  // 4f. Inline <img> srcs as base64 (existing 512 KB per-asset cap applies)
  const imgEls = [...clone.querySelectorAll('img[src]')];
  await Promise.allSettled(imgEls.map(async img => {
    const src = img.getAttribute('src');
    if (!src || src.startsWith('data:')) return;
    const absolute = new URL(src, location.href).href;
    const dataURI = await _fetchAsDataURI(absolute);
    if (dataURI) img.setAttribute('src', dataURI);
  }));

  // 4h. Inline background-image style attributes — skip if result exceeds 100 KB
  const styledEls = [...clone.querySelectorAll('[style]')];
  await Promise.allSettled(styledEls.map(async el => {
    const style = el.getAttribute('style');
    if (!style || !style.includes('url(')) return;
    const inlined = await _inlineCSSUrls(style, location.href);
    if (_measureBytes(inlined) > 100 * 1024) return; // too large, keep original
    el.setAttribute('style', inlined);
  }));

  endInlineBudget();

  // 5. Serialize
  _dedupeStyleDataURIs(clone);
  const timingInlined = performance.now();
  let html = _serialiseClone(clone);

  // 6. Measure payload and apply cascading reduction if needed
  let payloadBytes = _measureBytes(html);
  console.log(`[Tapko] DOM payload after inlining: ${(payloadBytes / 1024 / 1024).toFixed(2)} MB`);

  let reductionLevel = 0;
  while (payloadBytes > PAYLOAD_LIMIT_BYTES && reductionLevel < 4) {
    reductionLevel++;
    html = _reducePayload(clone, scrollY, viewportHeight, reductionLevel);
    payloadBytes = _measureBytes(html);
    console.warn(`[Tapko] Payload reduction level ${reductionLevel}: ${(payloadBytes / 1024 / 1024).toFixed(2)} MB`);
  }

  // Hard bail-out: if still over the limit after max reduction, propagate a
  // typed error so captureScreenshot() can return null instead of throwing.
  if (payloadBytes > PAYLOAD_LIMIT_BYTES) {
    const err = new Error('DOM screenshot payload exceeds limit after maximum reduction');
    err.code = 'DOM_PAYLOAD_TOO_LARGE';
    throw err;
  }

  // 7. POST to renderer — retry with escalated reduction on 413/403
  const { widgetOverlay } = options;
  const buildRequestBody = (h) => ({
    href: location.href,
    html: h,
    format: 'webp',
    width: viewportWidth,
    height: viewportHeight,
    devicePixelRatio
  });

  let response;
  const MAX_RETRIES = 2;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const requestBody = buildRequestBody(html);
    console.log(`[Tapko] DOM renderer POST attempt ${attempt + 1} (${(payloadBytes / 1024 / 1024).toFixed(2)} MB)`);

    response = await _postRender(requestBody, options.signal);

    if (response.ok) break;

    // On 413 (Payload Too Large) or 403 (API Gateway size rejection), escalate
    // reduction and retry rather than failing immediately.
    if ((response.status === 413 || response.status === 403) && attempt < MAX_RETRIES) {
      reductionLevel++;
      console.warn(`[Tapko] Renderer returned ${response.status}, escalating to reduction level ${reductionLevel}`);
      if (reductionLevel <= 4) {
        html = _reducePayload(clone, scrollY, viewportHeight, reductionLevel);
        payloadBytes = _measureBytes(html);
        console.warn(`[Tapko] Post-retry reduction level ${reductionLevel}: ${(payloadBytes / 1024 / 1024).toFixed(2)} MB`);
      }
      continue;
    }

    throw new Error(`Renderer responded with ${response.status}`);
  }

  const timingRendered = performance.now();
  const json = await response.json();
  let dataURL = `data:image/${json.format};base64,${json.image}`;

  // Composite pin + card bubble on top of the rendered image, matching the success path.
  if (widgetOverlay) {
    dataURL = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const scale = img.width / viewportWidth;
        _drawWidgetOverlay(ctx, widgetOverlay, scale);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => reject(new Error('Failed to load renderer image for overlay'));
      img.src = dataURL;
    });
  }

  const timingEnd = performance.now();
  // Stage split so a slow capture says where the time went (snapshot =
  // waiting for a frame + cloning; inline = asset fetches; render = renderer).
  console.log(`[Tapko] DOM screenshot captured in ${(timingEnd - timingStart).toFixed(0)}ms ` +
    `(snapshot ${(timingSnapshot - timingStart).toFixed(0)}, inline ${(timingInlined - timingSnapshot).toFixed(0)}, ` +
    `render ${(timingRendered - timingInlined).toFixed(0)})`);

  return {
    dataURL,
    metadata: {
      scrollX,
      scrollY,
      viewportWidth,
      viewportHeight,
      devicePixelRatio,
      timestamp: new Date().toISOString(),
      url: location.href,
      userAgent: navigator.userAgent,
      method: 'dom-serialization'
    }
  };
}

/** Page state a URL render is a function of. Serializable, so the queue can persist it. */
function getRenderParams() {
  return {
    url: location.href,
    scrollX: window.scrollX || window.pageXOffset,
    scrollY: window.scrollY || window.pageYOffset,
    width: window.innerWidth,
    height: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio || 1
  };
}

/** True while the page still matches the state `params` were captured at. */
function renderParamsMatchPage(params) {
  const now = getRenderParams();
  return ['url', 'scrollX', 'scrollY', 'width', 'height', 'devicePixelRatio'].every(k => now[k] === params[k]);
}

/**
 * Ask the renderer for a raw (no overlay) image of the live URL. Always asks
 * for DPR 1: a DPR 2 screen would otherwise render 4x the pixels, which was the
 * cause of 15-30s captures, and the screenshot only needs to be legible.
 * @returns {Promise<string>} data URL
 */
async function renderURLImage(params, signal) {
  const response = await _postRender({
    url: params.url,
    format: 'webp',
    width: params.width,
    height: params.height,
    devicePixelRatio: Math.min(params.devicePixelRatio || 1, 1),
    scrollX: params.scrollX,
    scrollY: params.scrollY,
  }, signal);

  if (!response.ok) {
    const err = new Error(`URL renderer responded with ${response.status}`);
    err.status = response.status;
    throw err;
  }

  const json = await response.json();
  return `data:image/${json.format};base64,${json.image}`;
}

/** Paint the pin/card overlay onto a rendered image. Returns a JPEG data URL. */
function compositeWidgetOverlay(dataURL, widgetOverlay) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const scale = img.width / window.innerWidth;
      _drawWidgetOverlay(ctx, widgetOverlay, scale);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => reject(new Error('Failed to load renderer image for overlay'));
    img.src = dataURL;
  });
}

function _urlMetadata(params) {
  return {
    scrollX: params.scrollX,
    scrollY: params.scrollY,
    viewportWidth: params.width,
    viewportHeight: params.height,
    devicePixelRatio: params.devicePixelRatio,
    timestamp: new Date().toISOString(),
    url: params.url,
    userAgent: navigator.userAgent,
    method: 'url-navigation'
  };
}

// Pages (origin + path) where URL capture already failed in this page load.
// A page the renderer can't load in time (bos.studiofreight.dev: a WebGL
// scene behind a preloader that needs ~80 s of assets) fails the same way on
// every comment, and each attempt cost ~27 s before the DOM fallback.
const _urlCaptureFailed = new Set();
const _pageKey = () => location.origin + location.pathname;

/**
 * True when a visible <canvas> covers at least a quarter of the viewport.
 * The renderer re-runs the page from scratch in headless Chromium with no
 * GPU, so a WebGL scene (or any JS-drawn canvas) comes back blank, at its
 * first frame, or not at all, while the DOM snapshot carries the canvas's
 * current pixels. URL capture of such a viewport "succeeds" with the wrong
 * picture (bos.studiofreight.dev: a black frame at scroll 9000), so it is
 * not attempted.
 */
function _viewportHasLiveCanvas(minFraction = 0.25) {
  const vw = window.innerWidth, vh = window.innerHeight;
  if (!vw || !vh) return false;
  for (const c of document.querySelectorAll('canvas')) {
    if (!c.width || !c.height) continue;
    const r = c.getBoundingClientRect();
    const w = Math.min(r.right, vw) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0 || (w * h) / (vw * vh) < minFraction) continue;
    const style = getComputedStyle(c);
    if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;
    return true;
  }
  return false;
}

// Pin-spacer / Lenis / Locomotive markers were tried as skip signals and dropped:
// extrafazant.nl has both and its URL capture is fine (4/5), so markers alone regress
// good pages. Scroll-animated pages that blank out are caught by the renderer's
// uniform-frame 422 (-> DOM fallback, sticky via _urlCaptureFailed).
// Sticky per page session: once a page showed a live canvas, the rest of the session
// skips URL capture even when the current view looks static (sweet-tape: canvas hero only
// at the top, blank/wrong frames further down).
const _urlSkipPages = new Map();
function _urlSkipReason() {
  const key = _pageKey();
  if (_urlSkipPages.has(key)) return _urlSkipPages.get(key);
  const reason = _viewportHasLiveCanvas() ? 'a live canvas fills the viewport' : null;
  if (reason) _urlSkipPages.set(key, reason);
  return reason;
}

/** Why URL capture should not be tried for this page right now, or null. Shared with the card's pre-capture. */
function urlCaptureSkipReason(renderMode) {
  if (renderMode === 'html') return 'renderMode is "html"';
  if (_urlCaptureFailed.has(_pageKey())) return 'URL capture already failed on this page';
  return _urlSkipReason();
}

/** Record a non-abort URL capture failure so later comments on this page go straight to DOM capture. */
// A 422 (flat-colour frame) can be a transient preloader/animation state, so one
// alone must not downgrade every later comment on the page (#122): two in a row do.
const _url422Strikes = new Map();
function markUrlCaptureFailed(err) {
  if (err?.name === 'AbortError') return;
  const key = _pageKey();
  if (err?.status === 422) {
    const n = (_url422Strikes.get(key) || 0) + 1;
    _url422Strikes.set(key, n);
    if (n < 2) return;
  }
  _urlCaptureFailed.add(key);
}

/**
 * Capture screenshot by sending the live page URL to the server-side renderer.
 * Puppeteer navigates the real URL directly: no DOM serialization, no asset
 * inlining, no payload limits.
 *
 * @param {Object} options
 * @param {Object} [options.widgetOverlay] - Pin and card overlay data
 * @param {Object} [options.renderParams] - Reuse params from getRenderParams()
 * @param {AbortSignal} [options.signal]
 */
async function captureURLScreenshot(options = {}) {
  const timingStart = performance.now();
  const params = options.renderParams || getRenderParams();
  let dataURL = await renderURLImage(params, options.signal);
  if (options.widgetOverlay) dataURL = await compositeWidgetOverlay(dataURL, options.widgetOverlay);
  console.log(`[Tapko] URL screenshot captured in ${(performance.now() - timingStart).toFixed(0)}ms`);
  return { dataURL, metadata: _urlMetadata(params) };
}

/**
 * Renderer-backed capture: URL navigation first, DOM serialization second.
 * Returns null whenever no screenshot could be made, including when `signal`
 * is aborted (user skipped, caller cancelled).
 */
async function _captureViaRenderer(options, snapshot, captureOverlay, signal) {
  // 1. URL navigation — simplest path; Puppeteer opens the live page.
  //    Falls back to DOM serialization if the page isn't publicly reachable
  //    (localhost, staging behind auth, non-200 responses from the renderer).
  //    Skipped when renderMode === 'html' (see captureScreenshot), when it
  //    already failed for this page, or when a live canvas fills the view.
  const skipReason = urlCaptureSkipReason(options.renderMode);

  if (!skipReason) {
    try {
      if (captureOverlay) captureOverlay.updateStatus('Capturing page…');
      console.log('[Tapko] Attempting URL-based screenshot');
      return await _untilAborted(captureURLScreenshot(options), signal);
    } catch (urlErr) {
      if (signal?.aborted) {
        console.warn('[Tapko] URL capture cancelled - submitting without a screenshot');
        return null;
      }
      markUrlCaptureFailed(urlErr);
      if (urlErr.name === 'TimeoutError' || urlErr.name === 'AbortError') {
        // The renderer is slow or the caller cancelled; the DOM fallback hits the same renderer.
        console.warn('[Tapko] URL capture gave up:', urlErr.message, '- submitting without waiting further');
        return null;
      }
      console.warn('[Tapko] URL capture failed:', urlErr.message, '— falling back to DOM serialization');
    }
  } else {
    console.log(`[Tapko] Skipping URL-based screenshot (${skipReason}), using DOM serialization`);
  }

  // 2. DOM serialization fallback.
  try {
    if (captureOverlay) captureOverlay.updateStatus('Analysing page…');
    return await _untilAborted(captureDOMScreenshot({ ...options, snapshot }), signal);
  } catch (domErr) {
    if (signal?.aborted) {
      console.warn('[Tapko] DOM screenshot cancelled - submitting without a screenshot');
      return null;
    }
    if (domErr.code === 'DOM_PAYLOAD_TOO_LARGE') {
      console.warn('[Tapko] DOM screenshot skipped — payload too large. Feedback will be submitted without a screenshot.');
      return null;
    }
    console.warn('[Tapko] DOM screenshot failed:', domErr.message);
    return null;
  }
}

/** An AbortSignal that aborts when any of the given signals does. */
function _anySignal(...signals) {
  const live = signals.filter(Boolean);
  if (live.length === 1) return live[0];
  const ctrl = new AbortController();
  for (const s of live) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true });
  }
  return ctrl.signal;
}

/**
 * Settle with `promise`, or reject with the signal's reason as soon as it
 * aborts. Steps that don't watch the signal themselves (snapshot, compositing)
 * then stop holding the user up; their late result is dropped.
 */
function _untilAborted(promise, signal) {
  if (!signal) return promise;
  promise.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

/**
 * Orchestrator — priority order when a renderer URL is configured:
 *   1. URL navigation  — renderer loads the live public page directly (best quality)
 *   2. DOM serialization — renderer renders the pre-serialized HTML (private/localhost pages)
 *   3. getDisplayMedia  — browser screen capture (DPR=1 only; requires user permission)
 *
 * When no renderer URL is configured, falls through directly to getDisplayMedia.
 *
 * options.renderMode (auth-redirect render-mode plan, T9): 'html' means this
 * project's creation-time/re-check render already detected an auth-wall or
 * redirect for this project's URL — an anonymous URL-navigation capture is
 * already known to fail for this project, so step 1 is skipped entirely and
 * capture goes straight to DOM serialization (step 2), which captures the
 * visitor's live, already-authenticated DOM instead. Undefined/'url'
 * preserves today's URL-first behavior unchanged.
 *
 * options.screenshotMode: user-set project override, independent of
 * renderMode. 'local' never attempts URL navigation (step 1) and tries
 * getDisplayMedia first — for projects whose page the renderer can never
 * reach at all. If getDisplayMedia is denied, or the display is HiDPI (where
 * getDisplayMedia crashes the GPU process), it falls back to DOM
 * serialization (step 2) instead of submitting without a screenshot.
 *
 * options.shadowRoot shows the blocking "Capturing Screenshot…" overlay. A few
 * seconds in it offers a skip link (and Esc) that cancels the capture, which
 * then resolves null (#162). options.skipLabel names that link, and
 * options.noScreenshotNotice, when set, is shown briefly if the capture ends
 * with no screenshot for any reason other than the user skipping it.
 */
async function captureScreenshot(options = {}) {
  const dpr = window.devicePixelRatio || 1;

  if (options.screenshotMode === 'local') {
    if (dpr > 1) {
      console.warn('[Tapko] screenshotMode is "local" but device is HiDPI — falling back to DOM serialization');
    } else {
      try {
        return await captureViewportScreenshot(options);
      } catch (localErr) {
        console.warn('[Tapko] Local capture failed:', localErr.message, '— falling back to DOM serialization');
      }
    }
    // DOM serialization renders the visitor's live DOM, so it works even when the
    // renderer can't reach the page. Only URL navigation must stay skipped.
    if (!CONFIG.API.rendererUrl) return null;
    options = { ...options, renderMode: 'html' };
  }

  if (CONFIG.API.rendererUrl) {
    // Snapshot the live DOM now, before the URL attempt: the fallback must
    // show what the user saw when they submitted, not the page 20+ s later
    // (scrolled on, animations moved, preloader states changed).
    // A caller that snapshotted at the moment of Submit passes it in (#125).
    const snapshot = options.snapshot || _snapshotDOM();
    snapshot.catch(() => {});
    let captureOverlay = null;
    let skipped = false;
    let result = null;
    if (options.shadowRoot) {
      // The overlay blocks the page, so after a few seconds it offers a skip
      // link (and Esc) that cancels the capture (#162).
      const skipCtrl = new AbortController();
      options = { ...options, signal: _anySignal(options.signal, skipCtrl.signal) };
      captureOverlay = new ScreenshotPermissionOverlay(options.shadowRoot);
      captureOverlay.showCapturing({
        skipLabel: options.skipLabel,
        onSkip: () => {
          skipped = true;
          console.log('[Tapko] Screenshot skipped by the user');
          skipCtrl.abort(new DOMException('Screenshot skipped by the user', 'AbortError'));
        }
      });
    }
    const signal = options.signal;
    try {
      result = await _captureViaRenderer(options, snapshot, captureOverlay, signal);
      return result;
    } finally {
      if (captureOverlay) {
        // Tell the user when the capture gave up on its own; a skip they chose needs no notice.
        if (!result && !skipped && options.noScreenshotNotice) {
          captureOverlay.showNotice(options.noScreenshotNotice);
        } else {
          captureOverlay.hide();
        }
        captureOverlay = null;
      }
    }
  }

  // No renderer configured. On HiDPI displays getDisplayMedia crashes the GPU
  // process (viewport × DPR² physical pixels), so skip it entirely.
  if (dpr > 1) {
    console.warn('[Tapko] No renderer URL configured — skipping screenshot on HiDPI device');
    return null;
  }

  // DPR=1: use getDisplayMedia (requires user permission prompt).
  return await captureViewportScreenshot(options);
}

export {
  captureScreenshot,
  captureDOMScreenshot,
  urlCaptureSkipReason,
  markUrlCaptureFailed,
  captureURLScreenshot,
  getRenderParams,
  renderParamsMatchPage,
  renderURLImage,
  compositeWidgetOverlay,
  captureViewportScreenshot,
  generateThumbnail,
  dataURLToBlob,
  loadHtmlToImage as importHtmlToImage,
  _resolveCSSImports,
  _inlineCSSUrls,
  _inlineFontFaces,
  _loadedFontUrls,
  _credentialsFor,
  _fetchAsDataURI,
  _serialiseClone,
  _snapshotDOM,
  _snapshotDOMSync,
  _copyCSSOMRules,
  _applyPageBackground,
  _fixParagraphNesting,
  _reducePayload,
  _canvasReadsTransparent,
  _dedupeStyleDataURIs,
  _viewportHasLiveCanvas,
  _urlSkipReason,
  _urlSkipPages,
  _urlCaptureFailed
};
