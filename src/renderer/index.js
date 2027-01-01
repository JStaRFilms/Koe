import { initVAD, startListening, stopListening, isVADReady, subscribeAudioLevels, subscribeRecorderWarnings } from './audio/vad.js';
import { PillUI } from './components/pill-ui.js';

let isRecording = false;
let activeSessionId = 0;
let pill;

function formatRetryShortcut() {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    return isMac ? 'Cmd + Shift + ,' : 'Ctrl + Shift + ,';
}

function getErrorLabel(errorMsg) {
    const msg = (errorMsg || '').toLowerCase();
    if (msg.includes('sign in') || msg.includes('signed out') || msg.includes('groq api key') || msg.includes('local groq key')) {
        return 'Sign In Required';
    }
    if (msg.includes('fetch') || msg.includes('network') || msg.includes('enotfound') || msg.includes('timeout')) {
        return 'Network Error';
    }
    if (msg.includes('401') || msg.includes('403') || msg.includes('api key') || msg.includes('unauthorized')) {
        return 'API Key Invalid';
    }
    if (msg.includes('429') || msg.includes('rate limit')) {
        return 'Rate Limited';
    }
    if (msg.includes('500') || msg.includes('server')) {
        return 'Server Error';
    }
    if (msg.includes('vad') || msg.includes('backend') || msg.includes('wasm')) {
        return 'Audio Engine Failed';
    }
    return 'Transcription Error';
}

function normalizeRecordingPayload(payload) {
    if (typeof payload === 'boolean') {
        return { isRecording: payload, sessionId: activeSessionId };
    }

    return {
        isRecording: !!payload?.isRecording,
        sessionId: payload?.sessionId ?? activeSessionId
    };
}

function normalizeStatusPayload(payload) {
    if (typeof payload === 'string') {
        return { stage: payload, sessionId: activeSessionId };
    }

    return {
        stage: payload?.stage,
        label: payload?.label,
        detail: payload?.detail,
        progress: payload?.progress,
        sessionId: payload?.sessionId ?? activeSessionId,
        error: payload?.error,
        retryAvailable: payload?.retryAvailable === true,
        forceDisplay: payload?.forceDisplay === true,
        lingerMs: payload?.lingerMs
    };
}

function compactPillLabel(stage, label) {
    const rawLabel = String(label || '').trim();
    if (!rawLabel) {
        if (stage === 'retrying') return 'Retrying';
        if (stage === 'uploading') return 'Uploading';
        if (stage === 'refining' || stage === 'enhancing') return 'Refining';
        return 'Transcribing';
    }

    const simplifiedMap = new Map([
        ['retrying failed audio', 'Retrying'],
        ['retrying saved transcript', 'Retrying'],
        ['retrying latest transcript', 'Retrying'],
        ['uploading audio', 'Uploading'],
        ['polishing transcription', 'Refining']
    ]);

    const normalized = rawLabel.toLowerCase();
    if (simplifiedMap.has(normalized)) {
        return simplifiedMap.get(normalized);
    }

    if (normalized.includes('retry')) {
        return 'Retrying';
    }
    if (normalized.includes('upload')) {
        return 'Uploading';
    }
    if (normalized.includes('refin') || normalized.includes('enhanc') || normalized.includes('polish')) {
        return 'Refining';
    }
    if (normalized.includes('transcrib') || normalized.includes('process')) {
        return 'Transcribing';
    }

    return rawLabel.length > 18 ? `${rawLabel.slice(0, 17).trimEnd()}...` : rawLabel;
}

function buildRetryDetail(detail = '') {
    const baseDetail = String(detail || '').trim();
    const hint = `Press ${formatRetryShortcut()} to retry.`;

    if (!baseDetail) {
        return hint;
    }

    if (baseDetail.toLowerCase().includes('press ')) {
        return baseDetail;
    }

    return `${baseDetail} ${hint}`;
}

async function init() {
    pill = new PillUI();
    subscribeAudioLevels((levels) => {
        pill.setVoiceLevels(levels);
    });
    subscribeRecorderWarnings((message) => {
        if (isRecording) {
            pill.setDetail(message || '');
        }
    });

    if (!window.api) {
        console.warn('API bridge not found. Preload script may not be configured.');
        return;
    }

    window.api.log('Renderer initialized in pill mode.');

    const initializing = initVAD().catch(e => window.api.log(`VAD init error: ${e.message}`));

    window.api.onAnimateIn(() => {
        pill.animateIn();
    });

    // A stop arriving while permission is pending must still close the resulting stream.
    let transitions = Promise.resolve();
    window.api.onRecordingToggle(payload => {
        transitions = transitions.then(() => applyToggle(payload)).catch(error => {
            window.api.log(`Audio transition failed: ${error.message}`);
        });
    });

    async function applyToggle(payload) {
        const recordingPayload = normalizeRecordingPayload(payload);

        if (recordingPayload.isRecording) {
            activeSessionId = recordingPayload.sessionId;
            pill.beginSession(activeSessionId);
            pill.setProcessingStatus('Starting mic', 0, activeSessionId);
            await initializing;
            if (!isVADReady()) {
                window.api.notifyRecorderState(activeSessionId, false);
                isRecording = false;
                pill.setError('Audio Not Ready', recordingPayload.sessionId);
                window.api.log('Recording attempted but VAD was not ready.');
                return;
            }

            try {
                await startListening(activeSessionId);
                window.api.notifyRecorderState(activeSessionId, true);
                isRecording = true;
                pill.setState('recording');
            } catch (err) {
                window.api.notifyRecorderState(activeSessionId, false);
                isRecording = false;
                pill.setError(getErrorLabel(err.message), activeSessionId);
                window.api.log(`Start recording error: ${err.message}`);
                return;
            }
        } else {
            if (!isRecording) {
                window.api.log('Stop toggle received while not recording. Ignoring.');
                return;
            }

            isRecording = false;
            pill.setProcessingStatus('Finalizing', 18, recordingPayload.sessionId);

            try {
                const didCaptureAudio = await stopListening(recordingPayload.sessionId);
                if (!didCaptureAudio) {
                    pill.hideWithMessage('Nothing captured', recordingPayload.sessionId);
                }
            } catch (err) {
                pill.setError(getErrorLabel(err.message), recordingPayload.sessionId);
                window.api.log(`Stop recording error: ${err.message}`);
            }
        }

        window.api.log(`Recording toggled: ${recordingPayload.isRecording} (session ${recordingPayload.sessionId})`);
    }

    if (window.api.onTranscriptionPreview) {
        window.api.onTranscriptionPreview((payload) => {
            if (!isRecording || !payload?.text || payload.sessionId !== activeSessionId) {
                return;
            }

            pill.setStreamingDetail(payload.text || '');
        });
    }

    if (window.api.onTranscriptionStatus) {
        window.api.onTranscriptionStatus((payload) => {
            const status = normalizeStatusPayload(payload);

            if (typeof payload === 'string' && payload.startsWith('error:')) {
                const errorDetail = payload.replace('error:', '').trim();
                pill.setError(getErrorLabel(errorDetail), status.sessionId);
                window.api.log(`Transcription error surfaced to UI: ${errorDetail}`);
                return;
            }

            if (status.forceDisplay && status.sessionId != null && status.sessionId !== activeSessionId) {
                activeSessionId = status.sessionId;
                pill.beginSession(activeSessionId);
            }

            if (!status.forceDisplay && status.sessionId !== activeSessionId) {
                return;
            }

            if (status.stage === 'warning') {
                if (isRecording) {
                    pill.setDetail(status.detail || status.label || '');
                }
            } else if (isRecording && !status.forceDisplay) {
                return;
            } else if (status.stage === 'retrying') {
                pill.setProcessingStatus(
                    compactPillLabel(status.stage, status.label),
                    status.progress ?? 8,
                    status.sessionId,
                    status.detail || ''
                );
            } else if (status.stage === 'uploading') {
                pill.setProcessingStatus(
                    compactPillLabel(status.stage, status.label),
                    status.progress ?? 16,
                    status.sessionId,
                    status.detail || ''
                );
            } else if (status.stage === 'transcribing' || status.stage === 'processing') {
                pill.setProcessingStatus(
                    status.label || 'Finalizing',
                    status.progress ?? 20,
                    status.sessionId,
                    status.detail || ''
                );
            } else if (status.stage === 'refining' || status.stage === 'enhancing') {
                pill.setProcessingStatus(
                    compactPillLabel(status.stage, status.label),
                    status.progress ?? 72,
                    status.sessionId,
                    status.detail || ''
                );
            } else if (status.stage === 'empty') {
                pill.hideWithMessage(status.label || 'No speech detected', status.sessionId, status.detail || '');
            } else if (status.stage === 'error' || status.error) {
                const detail = status.retryAvailable
                    ? buildRetryDetail(status.detail || '')
                    : (status.detail || '');

                pill.setError(getErrorLabel(status.error || ''), status.sessionId, {
                    detail,
                    lingerMs: status.retryAvailable
                        ? Math.max(status.lingerMs || 0, 6500)
                        : status.lingerMs
                });
            }
        });
    }

    if (window.api.onTranscriptionComplete) {
        window.api.onTranscriptionComplete((payload) => {
            const completion = typeof payload === 'string'
                ? { text: payload, sessionId: activeSessionId, forceDisplay: false }
                : {
                    text: payload?.text,
                    sessionId: payload?.sessionId ?? activeSessionId,
                    forceDisplay: payload?.forceDisplay === true
                };

            if (completion.forceDisplay && completion.sessionId != null && completion.sessionId !== activeSessionId) {
                activeSessionId = completion.sessionId;
                pill.beginSession(activeSessionId);
            }

            if (!completion.forceDisplay && completion.sessionId !== activeSessionId) {
                return;
            }

            if (completion.text) {
                pill.showDoneAndHide(completion.sessionId, payload?.pasted !== false);
            } else {
                pill.hideWithMessage('Done', completion.sessionId);
            }
        });
    }

    const [settings, accountState] = await Promise.all([
        window.api.getSettings(),
        window.api.getAccountState ? window.api.getAccountState().catch(() => null) : Promise.resolve(null)
    ]);
    window.api.log(`Loaded settings. Hotkey: ${settings.hotkey}`);

    if (accountState?.authenticated) {
        window.api.log(`Signed in as ${accountState.user?.email || 'desktop-user'}. Using authenticated backend processing when available.`);
    } else if (!settings.groqApiKey) {
        window.api.log('No local Groq API key found. User can sign in or configure a fallback key via the settings window.');
    }
}

document.addEventListener('DOMContentLoaded', init);
