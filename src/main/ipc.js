const { ipcMain, dialog, shell, app } = require('electron');
const { randomUUID } = require('crypto');
const { CHANNELS } = require('../shared/constants');
const { getSettings, setSettings } = require('./services/settings');
const { validateApiKey, processAudio } = require('./services/groq');
const accountClient = require('./services/account-client');
const rateLimiter = require('./services/rate-limiter');
const historyService = require('./services/history');
const { retryTranscript, retryAndPasteTranscript } = require('./services/retry-transcript');
const { writeToClipboard } = require('./services/clipboard');
const pendingRetryService = require('./services/pending-retry');
const sessionManager = require('./services/transcription-session-manager');
const { closeSettingsWindow } = require('./settings-window');
const { updateHotkey } = require('./shortcuts');
const { applyLaunchOnStartupPreference } = require('./services/startup');
const { applyAutoUpdatePreference } = require('./services/updater');
const logger = require('./services/logger');
const fs = require('fs');

const MAX_AUDIO_UPLOAD_BYTES = 20 * 1024 * 1024;

let mainWindowRef = null;

function sanitizeUploadFileName(fileName = '') {
    const normalized = String(fileName || '').trim().replace(/[\r\n"\\]/g, '_').slice(0, 160);
    return normalized || 'audio-upload';
}

function inferAudioContentType(fileName = '', explicitType = '') {
    const normalizedType = String(explicitType || '').trim().toLowerCase();
    const allowedTypes = new Set(['audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/x-caf']);
    if (allowedTypes.has(normalizedType)) {
        return normalizedType;
    }

    const normalizedName = String(fileName || '').trim().toLowerCase();
    if (normalizedName.endsWith('.mp3')) return 'audio/mpeg';
    if (normalizedName.endsWith('.m4a')) return 'audio/mp4';
    if (normalizedName.endsWith('.wav')) return 'audio/wav';
    if (normalizedName.endsWith('.webm')) return 'audio/webm';
    if (normalizedName.endsWith('.ogg')) return 'audio/ogg';
    if (normalizedName.endsWith('.flac')) return 'audio/flac';
    if (normalizedName.endsWith('.aac')) return 'audio/aac';
    if (normalizedName.endsWith('.mp4')) return 'audio/mp4';
    return 'application/octet-stream';
}

function toBuffer(input) {
    if (!input) {
        return Buffer.alloc(0);
    }

    if (Buffer.isBuffer(input)) {
        return input;
    }

    if (input instanceof ArrayBuffer) {
        return Buffer.from(new Uint8Array(input));
    }

    if (ArrayBuffer.isView(input)) {
        return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    }

    throw new Error('Unsupported audio upload payload.');
}

async function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hideSettingsBeforePaste() {
    closeSettingsWindow();
    await wait(200);
}

function sendRetryStatus(status) {
    if (!mainWindowRef || mainWindowRef.isDestroyed()) {
        return;
    }

    mainWindowRef.webContents.send(CHANNELS.TRANSCRIPTION_STATUS, {
        ...status,
        forceDisplay: true
    });
}

function setupIpcHandlers(mainWindow) {
    mainWindowRef = mainWindow;
    sessionManager.init(mainWindow);

    ipcMain.handle(CHANNELS.GET_SETTINGS, async () => getSettings());

    ipcMain.handle(CHANNELS.SAVE_SETTINGS, async (event, newSettings) => {
        const oldSettings = getSettings();
        setSettings(newSettings);

        if (newSettings.hotkey && newSettings.hotkey !== oldSettings.hotkey) {
            if (mainWindowRef && !mainWindowRef.isDestroyed()) {
                const success = updateHotkey(mainWindowRef, newSettings.hotkey);
                if (!success) {
                    setSettings({ ...newSettings, hotkey: oldSettings.hotkey });
                    throw new Error(`Failed to register hotkey "${newSettings.hotkey}". It may be invalid or already in use.`);
                }
            }
        }

        if (newSettings.launchOnStartup !== oldSettings.launchOnStartup) {
            const applied = applyLaunchOnStartupPreference(newSettings.launchOnStartup !== false);
            if (!applied) {
                setSettings({ ...newSettings, launchOnStartup: oldSettings.launchOnStartup });
                throw new Error('Failed to update launch-on-startup preference.');
            }
        }

        if (newSettings.autoUpdate !== oldSettings.autoUpdate) {
            applyAutoUpdatePreference(newSettings.autoUpdate !== false);
        }

        return true;
    });

    ipcMain.handle(CHANNELS.TEST_GROQ_KEY, async (event, apiKey) => validateApiKey(apiKey));
    ipcMain.handle(CHANNELS.GET_ACCOUNT_STATE, async () => accountClient.getAccountState());
    ipcMain.handle(CHANNELS.ACCOUNT_SIGN_UP, async (event, payload) => accountClient.signUp(payload || {}));
    ipcMain.handle(CHANNELS.ACCOUNT_SIGN_IN, async (event, payload) => accountClient.signIn(payload || {}));
    ipcMain.handle(CHANNELS.ACCOUNT_SIGN_OUT, async () => accountClient.signOut());
    ipcMain.handle(CHANNELS.ACCOUNT_REQUEST_PASSWORD_RESET, async (event, payload) => accountClient.requestPasswordReset(payload?.email));
    ipcMain.handle(CHANNELS.ACCOUNT_REQUEST_EMAIL_VERIFICATION, async () => accountClient.requestEmailVerification());
    ipcMain.handle(CHANNELS.ACCOUNT_SAVE_BYOK, async (event, payload) => {
        await accountClient.saveAccountCredential(String(payload?.apiKey || '').trim(), payload?.validate !== false);
        return accountClient.getAccountState();
    });
    ipcMain.handle(CHANNELS.ACCOUNT_DELETE_BYOK, async () => {
        await accountClient.deleteAccountCredential();
        return accountClient.getAccountState();
    });
    ipcMain.handle(CHANNELS.ACCOUNT_SET_MODE, async (event, payload) => {
        await accountClient.setAccountMode(payload?.defaultMode);
        return accountClient.getAccountState();
    });
    ipcMain.handle(CHANNELS.ACCOUNT_SAVE_SYNCED_SETTINGS, async (event, payload) => accountClient.saveAccountSettings(payload || {}));
    ipcMain.handle(CHANNELS.ACCOUNT_OPEN_WEB_BILLING, async () => {
        const url = accountClient.resolveWebAppUrl('/app');
        await shell.openExternal(url);
        return { ok: true, url };
    });
    ipcMain.handle(CHANNELS.GET_USAGE_STATS, async () => {
        const stats = rateLimiter.getUsageStats();
        try {
            const accountState = await accountClient.getAccountState();
            return {
                ...stats,
                accountManagedUsage: accountState?.capabilities?.managed?.usage || null,
                accountActivity: accountState?.accountActivity || null,
                accountDefaultMode: accountState?.user?.defaultMode || null,
                accountAuthenticated: accountState?.authenticated === true
            };
        } catch (error) {
            logger.warn('[Usage] Could not load account quota snapshot:', error.message);
            return stats;
        }
    });
    ipcMain.handle(CHANNELS.PROCESS_AUDIO_UPLOAD, async (event, payload) => {
        const fileName = sanitizeUploadFileName(payload?.fileName);
        const audioBuffer = toBuffer(payload?.audioData);

        if (audioBuffer.length === 0) {
            throw new Error('No audio file was selected.');
        }

        if (audioBuffer.length > MAX_AUDIO_UPLOAD_BYTES) {
            throw new Error('Audio file is too large. Keep uploads under 20 MB.');
        }

        const result = await processAudio(audioBuffer, Number(payload?.audioSeconds || 0) || 0, {
            requestId: randomUUID(),
            clientSessionId: `desktop-upload-${randomUUID()}`,
            fileName,
            contentType: inferAudioContentType(fileName, payload?.contentType),
            enhanceText: payload?.enhanceText !== false
        });

        const rawText = String(result?.rawText || '').trim();
        const refinedText = String(result?.refinedText || '').trim() || rawText;

        if (!result?.empty && (rawText || refinedText)) {
            const settings = getSettings();
            historyService.addHistoryEntry({
                rawText,
                refinedText,
                language: settings.language || 'auto',
                isLlamaEnhanced: refinedText !== rawText,
                source: 'upload'
            });
        }

        return {
            rawText,
            refinedText,
            empty: Boolean(result?.empty) || (!rawText && !refinedText),
            fileName
        };
    });
    ipcMain.handle(CHANNELS.GET_HISTORY, async () => historyService.getHistory());
    ipcMain.handle(CHANNELS.CLEAR_HISTORY, async () => historyService.clearHistory());

    ipcMain.handle(CHANNELS.RETRY_HISTORY_ENTRY, async (event, entryId) => {
        const result = await retryTranscript(entryId);
        if (result?.refinedText) {
            writeToClipboard(result.refinedText);
        }
        return result;
    });

    ipcMain.handle(CHANNELS.RETRY_LAST_TRANSCRIPT, async () => {
        return retryAndPasteTranscript(null, {
            onStatus: (status) => sendRetryStatus(status)
        });
    });

    ipcMain.on(CHANNELS.LOG, (event, message) => {
        logger.debug('[Renderer]', message);
    });

    ipcMain.on(CHANNELS.WINDOW_MINIMIZE, () => {
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
            mainWindowRef.minimize();
        }
    });

    ipcMain.on(CHANNELS.WINDOW_CLOSE, () => {
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
            mainWindowRef.hide();
        }
    });

    ipcMain.on(CHANNELS.WINDOW_HIDE, () => {
        if (mainWindowRef && !mainWindowRef.isDestroyed()) {
            mainWindowRef.hide();
        }
    });

    ipcMain.on(CHANNELS.CLOSE_SETTINGS_WINDOW, () => {
        closeSettingsWindow();
    });

    ipcMain.on('audio:recorder-state', (event, sessionId, ready) => {
        const { getCapture, getRecordingState, setRecording } = require('./services/recording-state');
        const capture = getCapture(sessionId);
        if (!capture || !getRecordingState().isRecording || event.sender !== mainWindow.webContents) return;
        if (ready) capture.timing.ready();
        else {
            setRecording(false);
            require('./tray').setRecordingState(false, mainWindow);
        }
    });

    ipcMain.on(CHANNELS.AUDIO_SEGMENT, (event, audioData) => {
        sessionManager.handleSegment(audioData).catch((error) => {
            logger.error('[Pipeline] Failed to enqueue audio segment:', error);
            sendRetryStatus({
                sessionId: audioData?.sessionId,
                stage: 'error',
                error: error.message,
                retryAvailable: Boolean(pendingRetryService.getPendingRetry()),
                lingerMs: 6500
            });
        });
    });

    ipcMain.on(CHANNELS.AUDIO_SESSION_STOPPED, (event, payload) => {
        const sessionId = typeof payload === 'object' ? payload?.sessionId : payload;
        sessionManager.handleSessionStopped(sessionId).catch((error) => {
            logger.error('[Pipeline] Failed to stop audio session:', error);
            sendRetryStatus({
                sessionId,
                stage: 'error',
                error: error.message,
                retryAvailable: Boolean(pendingRetryService.getPendingRetry()),
                lingerMs: 6500
            });
        });
    });

    ipcMain.handle('history:export', async (event, format = 'txt') => {
        try {
            const history = await historyService.getHistory();

            if (!history || history.length === 0) {
                return { success: false, error: 'No history to export' };
            }

            const { filePath } = await dialog.showSaveDialog({
                filters: [
                    { name: 'Text Files', extensions: ['txt'] },
                    { name: 'Markdown Files', extensions: ['md'] }
                ],
                defaultPath: `koe-transcriptions.${format}`,
                properties: ['createDirectory']
            });

            if (!filePath) {
                return { success: false, cancelled: true };
            }

            const date = new Date();
            const dateHeader = date.toLocaleDateString();
            const separator = '='.repeat(40);

            let content = `Koe Transcriptions - ${dateHeader}\n${separator}\n\n`;

            history.forEach((entry) => {
                const entryDate = new Date(entry.timestamp);
                const timeString = entryDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                content += `${timeString} - ${(entry.refinedText || entry.text || '').trim()}\n\n`;
            });

            fs.writeFileSync(filePath, content, 'utf8');
            return { success: true, filePath };
        } catch (error) {
            logger.error('[Export] Error exporting history:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('app:open-logs', async () => {
        try {
            const logDir = logger.getLogDirectory();
            await shell.openPath(logDir);
            return { success: true, path: logDir };
        } catch (error) {
            logger.error('[IPC] Failed to open logs folder:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('app:is-packaged', () => app.isPackaged);
    ipcMain.handle('app:resources-path', () => process.resourcesPath);
}

module.exports = {
    setupIpcHandlers
};
