const { 
    SessionCoordinator, 
    joinTranscriptParts, 
    safeAudioSeconds 
} = require('@koe/core');
const path = require('path');
const { Worker } = require('worker_threads');
const { CHANNELS } = require('../../shared/constants');
const { getSettings } = require('./settings');
const accountClient = require('./account-client');
const { autoPaste } = require('./clipboard');
const { getCapture } = require('./recording-state');
const { summarize } = require('./dictation-timing');
const windowsPaste = require('./windows-paste');
const historyService = require('./history');
const rateLimiter = require('./rate-limiter');
const pendingRetryService = require('./pending-retry');
const logger = require('./logger');

// Logic moved to @koe/core

class TranscriptionSessionManager {
    constructor() {
        this.mainWindow = null;
        this.worker = null;
        this.workerReady = false;

        // Shared coordinator with Electron hooks
        this.coordinator = new SessionCoordinator({
            onStatus: (status) => this.sendStatus(status),
            onPreview: (payload) => this.sendPreview(payload),
            onProcessSegment: (payload) => {
                this.ensureWorker();
                const capture = getCapture(payload.sessionId);
                if (capture && capture.timing.stopped == null) {
                    // A rolling chunk isn't a complete take. Polish only the joined text.
                    payload.options = { ...payload.options, enhanceText: false };
                }
                this.worker.postMessage({
                    type: 'process-segment',
                    payload
                });
            },
            onRefineSession: (payload) => {
                this.ensureWorker();
                this.worker.postMessage({
                    type: 'refine-session',
                    payload
                });
            },
            onFinalize: async (session, text, isEnhanced) => {
                await this.finalizeSuccessfulSession(session, text, isEnhanced);
            },
            onPersistRetry: async (session) => {
                await this.persistRetryManifest(session);
            },
            onSegmentCommitted: async (_session, segment) => {
                pendingRetryService.removeTempFile(segment.tempPath);
                segment.tempPath = null;
            }
        });
    }

    init(mainWindow) {
        this.mainWindow = mainWindow;
        this.timings = [];
        if (process.platform === 'win32') windowsPaste.warm();
        this.ensureWorker();
    }

    ensureWorker() {
        if (this.worker) {
            return;
        }

        const workerPath = path.join(__dirname, 'transcription-worker.js');
        this.worker = new Worker(workerPath);
        this.workerReady = true;

        this.worker.on('message', (message) => {
            this.handleWorkerMessage(message).catch((error) => {
                logger.error('[SessionManager] Worker message handling failed:', error);
            });
        });

        this.worker.on('error', (error) => {
            logger.error('[SessionManager] Worker failed:', error);
            this.workerReady = false;
        });

        this.worker.on('exit', (code) => {
            logger.warn(`[SessionManager] Worker exited with code ${code}.`);
            this.worker = null;
            this.workerReady = false;
        });
    }

    shutdown() {
        windowsPaste.close();
        if (this.worker) {
            this.worker.terminate().catch(() => {});
            this.worker = null;
            this.workerReady = false;
        }
    }

    createSession(sessionId, settings = getSettings()) {
        const sessionSettings = {
            groqApiKey: settings.groqApiKey || '',
            language: settings.language || 'auto',
            promptStyle: settings.promptStyle || 'Clean',
            customPrompt: settings.customPrompt || '',
            model: settings.model || 'whisper-large-v3-turbo',
            enhanceText: settings.enhanceText !== false,
            autoPaste: settings.autoPaste !== false,
            accountProcessing: accountClient.getProcessingContext()
        };

        return this.coordinator.createSession(sessionId, sessionSettings);
    }

    getOrCreateSession(sessionId, settings = getSettings()) {
        return this.coordinator.getSession(sessionId) || this.createSession(sessionId, settings);
    }

    sendStatus(status) {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
            return;
        }

        this.mainWindow.webContents.send(CHANNELS.TRANSCRIPTION_STATUS, status);
    }

    sendPreview(payload) {
        if (payload.text) getCapture(payload.sessionId)?.timing.text();
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
            return;
        }

        this.mainWindow.webContents.send(CHANNELS.TRANSCRIPTION_PREVIEW, payload);
    }

    sendComplete(payload) {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
            return;
        }

        this.mainWindow.webContents.send(CHANNELS.TRANSCRIPTION_RESULT, payload.text || '');
        this.mainWindow.webContents.send(CHANNELS.TRANSCRIPTION_COMPLETE, payload);
    }

    async sendUsageStats() {
        if (!this.mainWindow || this.mainWindow.isDestroyed()) {
            return;
        }

        const stats = rateLimiter.getUsageStats();
        try {
            const accountState = await accountClient.getAccountState();
            if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
            this.mainWindow.webContents.send(CHANNELS.USAGE_STATS, {
                ...stats,
                accountManagedUsage: accountState?.capabilities?.managed?.usage || null,
                accountDefaultMode: accountState?.user?.defaultMode || null,
                accountAuthenticated: accountState?.authenticated === true
            });
        } catch (_error) {
            if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
            this.mainWindow.webContents.send(CHANNELS.USAGE_STATS, stats);
        }
    }

    async handleSegment(audioData) {
        const settings = getSettings();
        const session = this.getOrCreateSession(audioData.sessionId, settings);
        // The managed provider can polish the first segment in the same request.
        // Apply the stop choice before the worker receives a structured clone.
        if (getCapture(audioData.sessionId)?.verbatim) session.settings.enhanceText = false;
        await this.coordinator.addSegment(session, audioData);
    }

    async handleSessionStopped(sessionId) {
        const session = this.coordinator.getSession(sessionId);
        if (!session) {
            this.sendStatus({
                sessionId,
                stage: 'empty',
                label: 'Nothing captured',
                progress: 0
            });
            return;
        }

        if (getCapture(sessionId)?.verbatim) session.settings.enhanceText = false;
        session.stopRequested = true;
        await this.coordinator.flushReadySegments(session);
        await this.coordinator.updatePostStopState(session);
    }

    async handleWorkerMessage(message) {
        if (!message || !message.type) {
            return;
        }

        if (message.type === 'usage-recorded') {
            rateLimiter.recordRequest(safeAudioSeconds(message.audioSeconds));
            await this.sendUsageStats();
            return;
        }

        if (message.type === 'segment-result') {
            await this.coordinator.handleSegmentResult(
                message.sessionId, 
                message.sequence, 
                message.rawText, 
                !!message.empty
            );
            return;
        }

        if (message.type === 'segment-error') {
            if (message.code === 'INVALID_SESSION') {
                accountClient.clearSession();
            }

            await this.coordinator.handleSegmentError(
                message.sessionId, 
                message.sequence, 
                message.error
            );
            return;
        }

        if (message.type === 'session-refined') {
            await this.handleSessionRefined(message);
            return;
        }

        if (message.type === 'session-refine-error') {
            if (message.code === 'INVALID_SESSION') {
                accountClient.clearSession();
            }

            await this.handleSessionRefineError(message);
        }
    }

    // Handlers moved to @koe/core coordinator

    async handleSessionRefined(message) {
        const session = this.coordinator.getSession(message.sessionId);
        if (!session || session.finalized) {
            return;
        }

        session.finalRefinementPending = false;
        await this.finalizeSuccessfulSession(session, String(message.refinedText || '').trim());
    }

    async handleSessionRefineError(message) {
        const session = this.coordinator.getSession(message.sessionId);
        if (!session || session.finalized) {
            return;
        }

        session.finalRefinementPending = false;
        await this.finalizeWithRawFallback(session, String(message.error || 'Session refinement failed.'));
    }

    // Helpers moved to @koe/core

    // Session flow control moved to @koe/core coordinator

    // Refinement moved to @koe/core coordinator

    async deliver(session, text) {
        const capture = getCapture(session.sessionId);
        if (!capture && !session.retrying) return false; // A newer take owns the clipboard.
        const target = session.retrying ? session.retryTarget : capture?.target;
        const pasted = await autoPaste(text, session.settings.autoPaste ? target : null);
        if (capture && !session.retrying) {
            this.timings.push(capture.timing.finish(pasted));
            if (this.timings.length > 100) this.timings.shift();
            logger.info('[DictationTiming]', JSON.stringify(summarize(this.timings)));
        }
        return pasted;
    }

    async finalizeSuccessfulSession(session, refinedText, isEnhanced = true) {
        if (session.finalized) {
            return;
        }

        session.finalized = true;
        const rawText = session.finalRawText || joinTranscriptParts(session.committedRawParts);
        const outputText = String(refinedText || '').trim() || rawText;

        const pasted = await this.deliver(session, outputText);

        historyService.addHistoryEntry({
            rawText,
            refinedText: outputText,
            language: session.settings.language || 'auto',
            isLlamaEnhanced: isEnhanced,
            source: 'transcription'
        });

        pendingRetryService.clearPendingRetry(session.sessionId);
        void this.sendUsageStats();
        this.sendPreview({
            sessionId: session.sessionId,
            text: ''
        });
        this.sendComplete({
            text: outputText,
            pasted,
            sessionId: session.sessionId
        });
        this.coordinator.deleteSession(session.sessionId);
    }

    async finalizeWithRawFallback(session, errorMessage) {
        if (session.finalized) {
            return;
        }

        session.finalized = true;
        const rawText = session.finalRawText || joinTranscriptParts(session.committedRawParts);

        if (!rawText) {
            pendingRetryService.clearPendingRetry(session.sessionId);
            this.sendPreview({
                sessionId: session.sessionId,
                text: ''
            });
            this.sendStatus({
                sessionId: session.sessionId,
                stage: 'error',
                error: errorMessage,
                retryAvailable: false,
                lingerMs: 4500
            });
            this.coordinator.deleteSession(session.sessionId);
            return;
        }

        const pasted = await this.deliver(session, rawText);

        historyService.addHistoryEntry({
            rawText,
            refinedText: rawText,
            language: session.settings.language || 'auto',
            isLlamaEnhanced: false,
            source: 'transcription'
        });

        pendingRetryService.clearPendingRetry(session.sessionId);
        void this.sendUsageStats();
        this.sendPreview({
            sessionId: session.sessionId,
            text: ''
        });
        this.sendStatus({
            sessionId: session.sessionId,
            stage: 'error',
            error: errorMessage,
            detail: pasted ? 'Raw transcript pasted. Retry available.' : 'Raw transcript copied. Retry available.',
            retryAvailable: true,
            lingerMs: 6500
        });
        this.coordinator.deleteSession(session.sessionId);
    }

    buildRetryManifest(session) {
        const committedSegments = [];
        const unresolvedSegments = [];
        const orderedSequences = Array.from(session.segments.keys()).sort((left, right) => left - right);

        for (const sequence of orderedSequences) {
            const segment = session.segments.get(sequence);
            if (!segment) {
                continue;
            }

            if (segment.status === 'committed' || segment.status === 'empty') {
                committedSegments.push({
                    sequence: segment.sequence,
                    rawText: segment.rawText || ''
                });
                continue;
            }

            unresolvedSegments.push({
                sequence: segment.sequence,
                segmentId: segment.segmentId,
                audioSeconds: segment.audioSeconds,
                status: segment.status,
                rawText: segment.status === 'ready' ? (segment.rawText || '') : '',
                tempPath: segment.tempPath || null,
                error: segment.error || null
            });
        }

        return {
            sessionId: session.sessionId,
            nextSequenceToCommit: session.nextSequenceToCommit,
            settings: session.settings,
            committedSegments,
            unresolvedSegments,
            lastError: session.failureError || null,
            updatedAt: Date.now()
        };
    }

    async persistRetryManifest(session) {
        if (!session) {
            return;
        }

        for (const segment of session.segments.values()) {
            const needsAudioPersistence = (
                segment.status === 'failed' ||
                segment.status === 'queued' ||
                segment.status === 'processing'
            ) && segment.buffer;

            if (!needsAudioPersistence || segment.tempPath) {
                continue;
            }

            segment.tempPath = pendingRetryService.persistSegmentAudio(
                session.sessionId,
                segment.sequence,
                segment.buffer
            );

            segment.buffer = null;
        }

        const manifest = this.buildRetryManifest(session);
        pendingRetryService.savePendingRetryManifest(manifest);
        session.pendingRetrySaved = true;
    }

    async retryPendingSession(options = {}) {
        const liveSession = this.coordinator.findSessionWithBlockingFailure();

        if (liveSession) {
            const retried = await this.retrySession(liveSession, options);
            if (retried) {
                return {
                    source: 'pending-session',
                    sessionId: liveSession.sessionId
                };
            }

            return null;
        }

        const manifest = pendingRetryService.getPendingRetry();
        if (!manifest) {
            return null;
        }

        const session = this.createSession(manifest.sessionId, manifest.settings);
        session.stopRequested = true;
        session.settings = {
            ...session.settings,
            ...manifest.settings,
            enhanceText: manifest.settings?.enhanceText !== false
        };
        session.nextSequenceToCommit = Number(manifest.nextSequenceToCommit || 0);
        session.committedRawParts = (manifest.committedSegments || [])
            .slice()
            .sort((left, right) => left.sequence - right.sequence)
            .map((segment) => segment.rawText || '')
            .filter(Boolean);
        session.finalRawText = joinTranscriptParts(session.committedRawParts);

        for (const committed of manifest.committedSegments || []) {
            session.segments.set(committed.sequence, {
                sessionId: session.sessionId,
                segmentId: `committed-${committed.sequence}`,
                sequence: committed.sequence,
                audioSeconds: 0,
                status: 'committed',
                buffer: null,
                rawText: committed.rawText || '',
                tempPath: null,
                error: null
            });
        }

        for (const unresolved of manifest.unresolvedSegments || []) {
            session.segments.set(unresolved.sequence, {
                sessionId: session.sessionId,
                segmentId: unresolved.segmentId || `retry-${unresolved.sequence}`,
                sequence: unresolved.sequence,
                audioSeconds: safeAudioSeconds(unresolved.audioSeconds),
                status: unresolved.status === 'ready' ? 'ready' : 'failed',
                buffer: null,
                rawText: unresolved.rawText || '',
                tempPath: unresolved.tempPath || null,
                error: unresolved.error || null
            });
        }

        this.sendPreview({
            sessionId: session.sessionId,
            text: joinTranscriptParts(session.committedRawParts)
        });
        const retried = await this.retrySession(session, options);
        if (!retried) {
            return null;
        }

        return {
            source: 'pending-session',
            sessionId: session.sessionId
        };
    }

    async retrySession(session, options = {}) {
        session.retrying = true;
        session.retryTarget = options.target;
        const failedSegments = Array.from(session.segments.keys())
            .sort((left, right) => left - right)
            .map((sequence) => session.segments.get(sequence))
            .filter((segment) => segment && segment.status === 'failed');

        if (failedSegments.length === 0) {
            await this.coordinator.flushReadySegments(session);
            await this.coordinator.updatePostStopState(session);
            return true;
        }

        const missingRetrySegments = failedSegments.filter((segment) => {
            const buffer = segment.buffer || pendingRetryService.readTempAudio(segment.tempPath);
            return !buffer;
        });

        if (missingRetrySegments.length > 0) {
            logger.warn(
                `[Retry] Missing retry audio for session ${session.sessionId}: ${missingRetrySegments
                    .map((segment) => segment.sequence)
                    .join(', ')}. Falling back to transcript history.`
            );
            pendingRetryService.clearPendingRetry(session.sessionId);
            this.coordinator.deleteSession(session.sessionId);
            return false;
        }

        session.failureError = null;
        session.finalRefinementRequested = false;
        session.finalRefinementPending = false;
        this.sendStatus({
            sessionId: session.sessionId,
            stage: 'retrying',
            label: 'Retrying',
            progress: 18,
            forceDisplay: true
        });

        for (const segment of failedSegments) {
            segment.status = 'queued';
            segment.error = null;
            segment.buffer = null;

            this.worker.postMessage({
                type: 'process-segment',
                payload: {
                    sessionId: session.sessionId,
                    segmentId: segment.segmentId,
                    sequence: segment.sequence,
                    audioSeconds: segment.audioSeconds,
                    buffer,
                    options: session.settings
                }
            });
        }

        await this.coordinator.flushReadySegments(session);
        await this.coordinator.updatePostStopState(session);
        return true;
    }
}

module.exports = new TranscriptionSessionManager();
