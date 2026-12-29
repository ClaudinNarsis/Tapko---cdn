import IndexedDBWrapper from '../db/IndexedDBWrapper.js';
import { renderURLImage, compositeWidgetOverlay, dataURLToBlob } from '../utils/screenshot.js';

/**
 * FeedbackQueueManager - Manages the feedback submission queue
 * Handles persistent storage, retry logic, and background processing
 */
class FeedbackQueueManager {
  constructor(apiClient, config = {}) {
    this.apiClient = apiClient;
    this.config = {
      maxRetries: config.maxRetries || 5,
      baseRetryDelay: config.baseRetryDelay || 5000,
      maxRetryDelay: config.maxRetryDelay || 120000,
      processInterval: config.processInterval || 5000,
      concurrentUploads: config.concurrentUploads || 2,
      autoCleanup: config.autoCleanup !== false,
      completedRetentionMs: config.completedRetentionDays ? config.completedRetentionDays * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000,
      maxQueueSize: config.maxQueueSize || 100,
      enableNotifications: config.enableNotifications !== false
    };

    this.db = new IndexedDBWrapper('TapkoFeedbackQueue', 'feedbacks', 1);
    this.isProcessing = false;
    this.processingInterval = null;
    this.eventListeners = {};
    this.initialized = false;
    // In-flight screenshot captures handed over by the comment card, keyed by
    // queue id. In memory only: after a page unload the persisted captureParams
    // are used to re-render instead.
    this._pendingCaptures = new Map();
  }

  /**
   * Initialize the queue manager
   */
  async init() {
    if (this.initialized) {
      return;
    }

    try {
      // Check IndexedDB support
      if (!IndexedDBWrapper.isSupported()) {
        console.warn('[FeedbackQueue] IndexedDB not supported, queue disabled');
        return false;
      }

      // Initialize database
      await this.db.init();
      console.log('[FeedbackQueue] Queue manager initialized');

      // Clean up old completed items
      if (this.config.autoCleanup) {
        await this.cleanupCompleted();
      }

      // Check for pending items from previous session
      const pendingCount = await this.db.count({ index: 'status', value: 'pending' });
      if (pendingCount > 0) {
        console.log(`[FeedbackQueue] Found ${pendingCount} pending items from previous session`);
        this.emit('queue:resumed', { count: pendingCount });

        // Start processing after a short delay
        setTimeout(() => this.processQueue(), 2000);
      }

      this.initialized = true;
      return true;
    } catch (error) {
      console.error('[FeedbackQueue] Failed to initialize:', error);
      return false;
    }
  }

  /**
   * Add feedback to the queue
   *
   * Deferred screenshot: when feedbackData.screenshot is null but
   * feedbackData.captureParams (renderer params + widget overlay) is set, the
   * worker finishes the capture in the background. opts.capturePromise is the
   * card's already-running capture (resolves to a data URL or null); without it
   * (e.g. after a reload) the worker re-renders from captureParams.
   */
  async enqueue(feedbackData, opts = {}) {
    if (!this.initialized) {
      throw new Error('Queue manager not initialized');
    }

    try {
      // Check queue size limit
      const currentSize = await this.db.count();
      if (currentSize >= this.config.maxQueueSize) {
        console.warn('[FeedbackQueue] Queue size limit reached, cleaning up...');
        await this.cleanupCompleted();

        // Check again
        const newSize = await this.db.count();
        if (newSize >= this.config.maxQueueSize) {
          throw new Error('Queue is full. Please try again later.');
        }
      }

      // Generate unique ID
      const id = this.generateId();
      if (opts.capturePromise) this._pendingCaptures.set(id, opts.capturePromise);

      // Create queue item
      const queueItem = {
        id,
        status: 'pending',
        attempts: 0,
        createdAt: Date.now(),
        lastAttemptAt: null,
        error: null,
        feedbackData: {
          title: feedbackData.title,
          description: feedbackData.description,
          // Assets are stored as { data: ArrayBuffer, type }, not Blobs: WebKit
          // often can't use a Blob read back from IndexedDB as a fetch body.
          screenshot: await this._toStored(feedbackData.screenshot), // unmerged
          annotationData: feedbackData.annotationData, // NEW: Annotation data {paths, strokeColor, strokeWidth}
          logs: await this._toStored(feedbackData.logs),
          networkLogs: await this._toStored(feedbackData.networkLogs),
          video: await this._toStored(feedbackData.video),
          ...(feedbackData.captureParams ? { captureParams: feedbackData.captureParams } : {}),
          context: feedbackData.context,
          usage: feedbackData.usage,
          idempotencyKey: feedbackData.idempotencyKey,
          projectId: feedbackData.projectId,
          userId: feedbackData.userId,
          ...(feedbackData.priority ? { priority: feedbackData.priority } : {})
        },
        uploadProgress: {
          screenshot: {
            status: 'pending',
            url: null,
            key: null,
            bucket: null
          },
          logs: {
            status: 'pending',
            url: null,
            key: null,
            bucket: null
          },
          networkLogs: {
            status: 'pending',
            url: null,
            key: null,
            bucket: null
          },
          video: {
            status: 'pending',
            url: null,
            key: null,
            bucket: null
          },
          feedback: {
            status: 'pending'
          }
        }
      };

      // Store in IndexedDB
      await this.db.put(queueItem);

      console.log('[FeedbackQueue] Item enqueued:', id);
      this.emit('queue:added', { id, item: queueItem });

      return id;
    } catch (error) {
      console.error('[FeedbackQueue] Error enqueuing item:', error);
      throw error;
    }
  }

  /**
   * Get item by ID
   */
  async getById(id) {
    return await this.db.get(id);
  }

  /**
   * Get all items with optional filter
   */
  async getAll(filter = null) {
    if (filter && filter.status) {
      return await this.db.getAll({ index: 'status', value: filter.status });
    }
    return await this.db.getAll();
  }

  /**
   * Update item status
   */
  async updateStatus(id, status, error = null) {
    const item = await this.db.get(id);
    if (!item) {
      console.warn('[FeedbackQueue] Item not found:', id);
      return;
    }

    item.status = status;
    item.error = error;
    item.lastAttemptAt = Date.now();

    await this.db.put(item);
    console.log(`[FeedbackQueue] Item ${id} status updated to:`, status);
  }

  /**
   * Update entire item
   */
  async updateItem(id, updates) {
    const item = await this.db.get(id);
    if (!item) {
      console.warn('[FeedbackQueue] Item not found:', id);
      return;
    }

    const updatedItem = { ...item, ...updates };
    await this.db.put(updatedItem);
    return updatedItem;
  }

  /**
   * Remove item from queue
   */
  async remove(id) {
    await this.db.delete(id);
    console.log('[FeedbackQueue] Item removed:', id);
    this.emit('queue:removed', { id });
  }

  /**
   * Get queue statistics
   */
  async getQueueStats() {
    const [pending, processing, failed, completed] = await Promise.all([
      this.db.count({ index: 'status', value: 'pending' }),
      this.db.count({ index: 'status', value: 'processing' }),
      this.db.count({ index: 'status', value: 'failed' }),
      this.db.count({ index: 'status', value: 'completed' })
    ]);

    return { pending, processing, failed, completed };
  }

  /**
   * Check if queue is currently processing
   */
  isProcessingQueue() {
    return this.isProcessing;
  }

  /**
   * Check if there are pending items
   */
  async hasPendingItems() {
    const count = await this.db.count({ index: 'status', value: 'pending' });
    return count > 0;
  }

  /**
   * Process the queue
   */
  async processQueue() {
    // Prevent concurrent processing
    if (this.isProcessing) {
      console.log('[FeedbackQueue] Already processing, skipping...');
      return;
    }

    // Check network status
    if (!navigator.onLine) {
      console.log('[FeedbackQueue] Offline, pausing processing...');
      return;
    }

    this.isProcessing = true;

    try {
      // Get all pending items, sorted by creation time (FIFO)
      const allPending = await this.db.getAll({ index: 'status', value: 'pending' });

      if (allPending.length === 0) {
        console.log('[FeedbackQueue] No pending items');
        this.emit('queue:empty');
        return;
      }

      // Items waiting out their retry back-off stay pending but are skipped
      // until due; the cycle scheduled below checks again.
      const now = Date.now();
      let batch = allPending.filter(item => this._isDue(item, now));

      // Items enqueued while this run is busy are picked up right after the
      // current batch (no 5s re-poll). Retries of failed items are not in the
      // next batch (already seen), so they still wait for processInterval.
      const seen = new Set();
      while (batch.length > 0) {
        batch.sort((a, b) => a.createdAt - b.createdAt);

        console.log(`[FeedbackQueue] Processing ${batch.length} items...`);
        this.emit('queue:started', { count: batch.length });

        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          seen.add(item.id);

          this.emit('queue:progress', {
            id: item.id,
            current: i + 1,
            total: batch.length
          });

          await this.processSingleItem(item);
        }

        const pending = await this.db.getAll({ index: 'status', value: 'pending' });
        batch = pending.filter(item => !seen.has(item.id) && this._isDue(item, Date.now()));
      }

      console.log('[FeedbackQueue] All items processed');

    } finally {
      this.isProcessing = false;
    }

    // Check if any items are still pending (from retries)
    const remainingPending = await this.db.getAll({ index: 'status', value: 'pending' });
    if (remainingPending.length > 0) {
      console.log(`[FeedbackQueue] ${remainingPending.length} items pending retry, scheduling next cycle...`);
      setTimeout(() => this.processQueue(), this.config.processInterval);
    } else {
      // Only signal "all done" when nothing is pending AND nothing permanently failed.
      // Emitting too early (before this check) caused a false "synced successfully"
      // banner even when all items had been re-queued after a failure.
      const stats = await this.getQueueStats();
      if (stats.failed === 0) {
        this.emit('queue:all-completed');
      } else {
        this.emit('queue:has-failed');
      }
    }
  }

  /** True when the item is not waiting out a retry back-off. */
  _isDue(item, now = Date.now()) {
    return !item.nextAttemptAt || item.nextAttemptAt <= now;
  }

  /**
   * Process a single queue item
   */
  async processSingleItem(item) {
    console.log(`[FeedbackQueue] Processing item ${item.id}...`);

    // Update status to processing
    await this.updateStatus(item.id, 'processing');
    this.emit('queue:item-processing', { id: item.id });

    try {
      // Steps 1-3: Upload screenshot (merging annotations), logs, network logs.
      // A failed asset never blocks the comment: it's logged and skipped, and the
      // feedback is submitted with whatever did upload. If the submit itself
      // fails, the item retry re-attempts any asset still not completed.
      const steps = [
        ['screenshot', 'image/jpeg', 'screenshot'],
        ['logs', 'text/plain', 'logs'],
        ['networkLogs', 'text/plain', 'logs'],
        ['video', 'video/webm', 'video']
      ];
      // Deferred capture (card closed before the screenshot was ready).
      await this._resolveDeferredCapture(item);

      // Upload the assets in parallel. updateItem writes the whole in-memory
      // item, so concurrent writes can't lose each other's progress.
      await Promise.all(steps.map(async ([step, mimeType, type]) => {
        // Data check first: items queued before a step existed have no uploadProgress entry for it.
        if (!item.feedbackData[step] || item.uploadProgress[step]?.status === 'completed') return;
        try {
          console.log(`[FeedbackQueue] Uploading ${step} for item ${item.id}...`);
          let blob = await this._toBlob(item.feedbackData[step], mimeType);
          if (!blob) throw new Error(`${step} unreadable from queue storage`);

          const annotations = item.feedbackData.annotationData;
          if (step === 'screenshot' && annotations && annotations.paths && annotations.paths.length > 0) {
            console.log(`[FeedbackQueue] Merging ${annotations.paths.length} annotations before upload...`);
            blob = await this._mergeAnnotationsToScreenshot(blob, annotations);
          }

          const result = await this.uploadAsset(blob, mimeType, type);
          item.uploadProgress[step] = {
            status: 'completed',
            url: result.url,
            key: result.key,
            bucket: result.bucket
          };

          await this.updateItem(item.id, item);
          this.emit('queue:step-completed', { id: item.id, step });
        } catch (error) {
          // A recording-only comment is empty without its video: retry the item instead.
          if (step === 'video' && !item.feedbackData.description) throw error;
          console.error(`[FeedbackQueue] ${step} upload failed for item ${item.id}, submitting without it:`, error);
        }
      }));

      // Step 4: Submit feedback payload
      if (item.uploadProgress.feedback.status !== 'completed') {
        console.log(`[FeedbackQueue] Submitting feedback for item ${item.id}...`);

        // Build assets object with only uploaded items
        const assets = {};

        if (item.uploadProgress.screenshot.status === 'completed' && item.uploadProgress.screenshot.key) {
          assets.screenshot = {
            key: item.uploadProgress.screenshot.key,
            url: item.uploadProgress.screenshot.url,
            bucket: item.uploadProgress.screenshot.bucket,
            mimeType: 'image/jpeg',
            metadata: item.feedbackData.context?.viewport || {}
          };
        }

        if (item.uploadProgress.logs.status === 'completed' && item.uploadProgress.logs.key) {
          assets.logs = {
            key: item.uploadProgress.logs.key,
            url: item.uploadProgress.logs.url,
            bucket: item.uploadProgress.logs.bucket,
            mimeType: 'text/plain'
          };
        }

        if (item.uploadProgress.networkLogs.status === 'completed' && item.uploadProgress.networkLogs.key) {
          assets.networkLogs = {
            key: item.uploadProgress.networkLogs.key,
            url: item.uploadProgress.networkLogs.url,
            bucket: item.uploadProgress.networkLogs.bucket,
            mimeType: 'text/plain'
          };
        }

        if (item.uploadProgress.video?.status === 'completed' && item.uploadProgress.video.key) {
          assets.video = {
            key: item.uploadProgress.video.key,
            url: item.uploadProgress.video.url,
            bucket: item.uploadProgress.video.bucket,
            mimeType: 'video/webm'
          };
        }

        const payload = {
          title: item.feedbackData.title,
          description: item.feedbackData.description,
          assets: assets,
          context: item.feedbackData.context,
          ...(item.feedbackData.usage ? { usage: item.feedbackData.usage } : {}),
          idempotencyKey: item.feedbackData.idempotencyKey,
          projectId: item.feedbackData.projectId,
          userId: item.feedbackData.userId,
          ...(item.feedbackData.priority ? { priority: item.feedbackData.priority } : {})
        };

        console.log('[FeedbackQueue] Submitting payload:', {
          title: payload.title,
          hasScreenshot: !!assets.screenshot,
          hasLogs: !!assets.logs,
          hasNetworkLogs: !!assets.networkLogs,
          screenshotKey: assets.screenshot?.key,
          logsKey: assets.logs?.key,
          networkLogsKey: assets.networkLogs?.key
        });

        const response = await this.apiClient.submitFeedback(payload);

        // Capture feedbackId from backend response
        const feedbackId = response?.data?.feedbackId || response?.data?.id || null;
        if (feedbackId) {
          item.feedbackId = feedbackId;
          console.log('[FeedbackQueue] Captured feedbackId from backend:', feedbackId);
        } else {
          console.warn('[FeedbackQueue] No feedbackId in backend response:', response);
        }

        item.uploadProgress.feedback.status = 'completed';
        await this.updateItem(item.id, item);
        this.emit('queue:step-completed', { id: item.id, step: 'feedback' });
      }

      // Mark as completed
      await this.updateStatus(item.id, 'completed');
      this.emit('queue:item-completed', {
        id: item.id,
        feedbackId: item.feedbackId,
        feedbackData: item.feedbackData
      });

      console.log(`[FeedbackQueue] Item ${item.id} completed successfully`);

      // Schedule auto-removal after retention period
      if (this.config.autoCleanup) {
        setTimeout(() => {
          this.remove(item.id).catch(err => {
            console.error('[FeedbackQueue] Error removing completed item:', err);
          });
        }, this.config.completedRetentionMs);
      }

    } catch (error) {
      console.error(`[FeedbackQueue] Error processing item ${item.id}:`, error);

      // Handle idempotency conflict (already submitted)
      if (error.status === 409 || error.message?.includes('duplicate')) {
        console.log(`[FeedbackQueue] Item ${item.id} already submitted (idempotency conflict)`);
        await this.updateStatus(item.id, 'completed');
        this.emit('queue:item-completed', { id: item.id, duplicate: true });
        return;
      }

      // Increment attempts
      item.attempts += 1;
      item.lastAttemptAt = Date.now();
      item.error = error.message || 'Unknown error';

      // Check if should retry
      if (item.attempts < this.config.maxRetries) {
        // Exponential backoff
        const backoffDelay = Math.min(
          this.config.baseRetryDelay * Math.pow(2, item.attempts - 1),
          this.config.maxRetryDelay
        );

        console.log(`[FeedbackQueue] Will retry item ${item.id} in ${backoffDelay}ms (attempt ${item.attempts}/${this.config.maxRetries})`);

        item.nextAttemptAt = Date.now() + backoffDelay;
        await this.updateItem(item.id, item);
        await this.updateStatus(item.id, 'pending', error.message);

        this.emit('queue:item-retry', {
          id: item.id,
          attempt: item.attempts,
          maxRetries: this.config.maxRetries,
          nextRetryIn: backoffDelay
        });

      } else {
        // Max retries exceeded
        console.error(`[FeedbackQueue] Item ${item.id} failed after ${this.config.maxRetries} attempts`);
        await this.updateStatus(item.id, 'failed', error.message);
        this.emit('queue:item-failed', {
          id: item.id,
          error: error.message,
          attempts: item.attempts
        });
      }
    }
  }

  /**
   * Blob -> { data: ArrayBuffer, type } for IndexedDB (WebKit-safe)
   */
  /**
   * Finish a screenshot the comment card did not wait for. Uses the card's
   * in-flight capture if this page still has it, otherwise re-renders from the
   * persisted params. One attempt only: captureParams is cleared either way,
   * and a failure submits the comment without a screenshot.
   */
  async _resolveDeferredCapture(item) {
    const params = item.feedbackData.captureParams;
    if (!params || item.feedbackData.screenshot) return;

    const started = performance.now();
    let dataURL = null;
    try {
      const inFlight = this._pendingCaptures.get(item.id);
      if (inFlight) {
        dataURL = await inFlight;
      } else {
        dataURL = await renderURLImage(params);
        if (params.widgetOverlay) dataURL = await compositeWidgetOverlay(dataURL, params.widgetOverlay);
      }
    } catch (error) {
      console.warn(`[FeedbackQueue] Deferred capture failed for item ${item.id}, submitting without screenshot:`, error);
    } finally {
      this._pendingCaptures.delete(item.id);
    }

    console.log(`[Tapko Timing] Deferred capture for ${item.id}: ${dataURL ? 'ok' : 'none'} in ${(performance.now() - started).toFixed(0)}ms`);
    item.feedbackData.captureParams = null;
    if (dataURL) item.feedbackData.screenshot = await this._toStored(dataURLToBlob(dataURL));
    await this.updateItem(item.id, item);
  }

  async _toStored(blob) {
    if (!blob) return blob;
    return { data: await blob.arrayBuffer(), type: blob.type };
  }

  /**
   * Stored asset -> fresh Blob for upload. Items queued by older builds hold a
   * raw Blob; WebKit may fail to read it, so an unreadable one returns null.
   */
  async _toBlob(stored, fallbackType) {
    try {
      const data = stored instanceof Blob ? await stored.arrayBuffer() : stored.data;
      return new Blob([data], { type: stored.type || fallbackType });
    } catch (error) {
      console.warn('[FeedbackQueue] Could not read queued asset:', error);
      return null;
    }
  }

  /**
   * Upload an asset to S3
   */
  async uploadAsset(blob, mimeType, type) {
    // Generate file name
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(7);
    const extension = { 'image/jpeg': 'jpg', 'video/webm': 'webm' }[mimeType] || 'txt';
    const fileName = `${timestamp}-${random}.${extension}`;

    // Determine folder name based on type
    const folderName = { screenshot: 'screenshots', video: 'recordings' }[type] || 'logs';

    // Get presigned URL
    const presignedData = await this.apiClient.getPresignedUrl({
      folderName: folderName,
      fileName: fileName,
      fileType: mimeType
    });

    // Upload to S3
    await this.apiClient.uploadToS3(presignedData.data.uploadUrl, blob, mimeType);

    return {
      url: presignedData.data.url,
      key: presignedData.data.key,
      bucket: presignedData.data.bucket
    };
  }

  /**
   * Retry all failed items
   */
  async retryFailed() {
    const failedItems = await this.db.getAll({ index: 'status', value: 'failed' });

    console.log(`[FeedbackQueue] Retrying ${failedItems.length} failed items...`);

    for (const item of failedItems) {
      // Reset attempts and status
      item.attempts = 0;
      item.nextAttemptAt = null;
      item.error = null;
      await this.updateItem(item.id, item);
      await this.updateStatus(item.id, 'pending');
    }

    this.emit('queue:retry-all', { count: failedItems.length });

    // Start processing
    setTimeout(() => this.processQueue(), 1000);
  }

  /**
   * Clear all completed items
   */
  async clearCompleted() {
    const completedItems = await this.db.getAll({ index: 'status', value: 'completed' });

    for (const item of completedItems) {
      await this.db.delete(item.id);
    }

    console.log(`[FeedbackQueue] Cleared ${completedItems.length} completed items`);
    this.emit('queue:cleared', { count: completedItems.length });
  }

  /**
   * Clean up old completed items
   */
  async cleanupCompleted() {
    const completedItems = await this.db.getAll({ index: 'status', value: 'completed' });
    const now = Date.now();
    let cleaned = 0;

    for (const item of completedItems) {
      const age = now - item.createdAt;
      if (age > this.config.completedRetentionMs) {
        await this.db.delete(item.id);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      console.log(`[FeedbackQueue] Cleaned up ${cleaned} old completed items`);
    }
  }

  /**
   * Generate unique ID
   */
  generateId() {
    return `queue-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Delay helper
   */
  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Event emitter
   */
  on(event, callback) {
    if (!this.eventListeners[event]) {
      this.eventListeners[event] = [];
    }
    this.eventListeners[event].push(callback);
  }

  off(event, callback) {
    if (!this.eventListeners[event]) return;
    this.eventListeners[event] = this.eventListeners[event].filter(cb => cb !== callback);
  }

  emit(event, data) {
    if (!this.eventListeners[event]) return;
    this.eventListeners[event].forEach(callback => {
      try {
        callback(data);
      } catch (error) {
        console.error('[FeedbackQueue] Error in event listener:', error);
      }
    });
  }

  /**
   * Merge annotations into screenshot blob
   * Returns a new blob with annotations drawn on the screenshot
   */
  async _mergeAnnotationsToScreenshot(screenshotBlob, annotationData) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          canvas.width = img.width;
          canvas.height = img.height;

          // Draw screenshot background
          ctx.drawImage(img, 0, 0);

          // Apply annotation settings
          ctx.strokeStyle = annotationData.strokeColor || '#ff0000';
          ctx.lineWidth = annotationData.strokeWidth || 2;
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';

          // Scale annotation coords from drawing-canvas space → screenshot image space.
          // Annotations were recorded on a canvas sized to 90% of the viewport; the
          // screenshot may have been captured at a different resolution (e.g. capped at
          // 1280×720 by the Screen Capture API). Without this transform, annotations
          // land at the wrong position on the merged image.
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
              console.log('[FeedbackQueue] Annotations merged successfully. Size:', blob.size, 'bytes');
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

  /**
   * Destroy the queue manager
   */
  destroy() {
    if (this.processingInterval) {
      clearInterval(this.processingInterval);
    }
    this.db.close();
    this.eventListeners = {};
    this.initialized = false;
  }
}

export default FeedbackQueueManager;
