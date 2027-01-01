import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useAudioRecorder, useAudioRecorderState, type RecordingStatus } from 'expo-audio';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Directory, File as ExpoFile, Paths } from 'expo-file-system';
import type { UsageStats } from '@koe/core';
import { mobileProvider, type MobileAudioUploadSource } from '../providers/mobile-provider';
import {
  cancelRecorder,
  DEFAULT_RECORDING_OPTIONS,
  requestMicrophonePermission,
  startRecorder,
  stopRecorder,
} from '../recording/recorder-controller';
import {
  clearRetryState,
  getRetryAudioUris,
  loadRetryState,
  loadUsageTracker,
  saveRetryState,
  saveUsageTracker,
  type PersistedRetryState,
} from '../storage/pipeline-storage';
import { getAccountSession, getGroqApiKey } from '../storage/secure-storage';
import { addToHistory } from '../storage/history-storage';
import { loadAppSettings } from '../storage/settings-storage';

export type RecordingStage = 'idle' | 'recording' | 'processing' | 'copied' | 'empty' | 'error';

export interface PipelineStatus {
  stage: RecordingStage;
  label: string;
  transcript?: string;
  rawTranscript?: string;
  refinedTranscript?: string;
  error?: string;
  permissionBlocked?: boolean;
  progress?: number;
}

interface ActiveRecordingSession {
  sessionId: string;
  createdAt: number;
  totalDurationMillis: number;
  chunkUris: string[];
  chunkDurationsMillis: number[];
}

interface ImportedAudioAsset extends MobileAudioUploadSource {
  sizeBytes: number;
}

const CHUNK_MIN_DURATION_MS = 10_000;
const CHUNK_HARD_CAP_MS = 30_000;
const PAUSE_CLOSE_MS = 1_200;
const SPEECH_ACTIVITY_THRESHOLD = 0.12;
const VOICE_BAR_COUNT = 8;
const VOICE_BAR_WEIGHTS = [0.36, 0.54, 0.78, 1, 1, 0.78, 0.54, 0.36];
const MAX_IMPORT_AUDIO_BYTES = 20 * 1024 * 1024;
const IMPORT_DIRECTORY_NAME = 'audio-imports';

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  return 'An unknown error occurred.';
}

function appendTranscript(existing: string, nextChunk: string): string {
  const left = existing.trim();
  const right = nextChunk.trim();

  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  return `${left} ${right}`.trim();
}

function buildRetryState(
  sessionId: string,
  audioUris: string[],
  durationMillis: number,
  createdAt: number,
  audioDurationsMillis: number[] = [],
  rawText?: string | null
): PersistedRetryState {
  return {
    sessionId,
    audioUri: audioUris[0] ?? null,
    audioUris,
    audioDurationsMillis,
    durationMillis,
    createdAt,
    rawText: rawText ?? null,
    interrupted: false,
    lastError: null,
  };
}

function buildImportedRetryState(file: ImportedAudioAsset, enhanceText: boolean): PersistedRetryState {
  return {
    sessionId: `mobile-import-${Date.now()}`,
    audioUri: file.uri,
    audioUris: [file.uri],
    audioDurationsMillis: [],
    audioMimeType: file.mimeType ?? null,
    audioFileName: file.fileName ?? null,
    enhanceText,
    durationMillis: 0,
    createdAt: Date.now(),
    rawText: null,
    interrupted: false,
    lastError: null,
  };
}

function sanitizeImportFileName(fileName: string) {
  const cleaned = fileName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned || `audio-import-${Date.now()}`;
}

async function persistImportedAudioFile(
  fileUri: string,
  providedFileName?: string,
  providedMimeType?: string,
  sizeBytes = 0
): Promise<ImportedAudioAsset> {
  const importDirectory = new Directory(Paths.document, IMPORT_DIRECTORY_NAME);
  if (!importDirectory.exists) {
    importDirectory.create({ idempotent: true, intermediates: true });
  }

  const sourceFile = new ExpoFile(fileUri);
  const fallbackFileName = sourceFile.name || `audio-import${sourceFile.extension || ''}`;
  const safeFileName = sanitizeImportFileName(providedFileName || fallbackFileName);
  const destination = new ExpoFile(importDirectory, `${Date.now()}-${safeFileName}`);
  const bytes = await sourceFile.bytes();
  destination.write(bytes);

  return {
    uri: destination.uri,
    fileName: safeFileName,
    mimeType: providedMimeType?.trim() || sourceFile.type?.trim() || undefined,
    sizeBytes,
  };
}

function isFilePickerCancellation(error: unknown) {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes('cancel');
}

function resolveRetryAudioInput(state: PersistedRetryState, audioUri: string): string | MobileAudioUploadSource {
  if (!state.audioMimeType && !state.audioFileName) {
    return audioUri;
  }

  return {
    uri: audioUri,
    mimeType: state.audioMimeType ?? undefined,
    fileName: state.audioFileName ?? undefined,
  };
}

function deleteLocalAudio(audioUris: string[]) {
  for (const uri of audioUris) {
    if (Platform.OS === 'web') continue;
    const imports = new Directory(Paths.document, IMPORT_DIRECTORY_NAME);
    const recording = uri.startsWith(Paths.cache.uri) && /\/recording-[\w-]+\.m4a$/i.test(uri);
    if (!recording && !uri.startsWith(imports.uri.replace(/\/?$/, '/'))) continue;

    try {
      const file = new ExpoFile(uri);
      if (file.exists) {
        file.delete();
      }
    } catch {
      // Best-effort cleanup only. Retry state is still cleared below.
    }
  }
}

function meteringToVoiceBars(metering: number | undefined, durationMillis: number, previous: number[]) {
  const normalizedMeter = normalizeMetering(metering);
  const phase = durationMillis / 140;

  return VOICE_BAR_WEIGHTS.map((weight, index) => {
    const ripple = Math.max(0, Math.sin(phase + index * 0.85)) * normalizedMeter * 0.18;
    const floor = normalizedMeter > 0.08 ? 0.08 * weight : 0;
    const target = Math.max(floor, Math.min(1, normalizedMeter * weight + ripple));
    const current = previous[index] ?? 0;
    const eased = current + (target - current) * 0.58;
    return Math.max(0, Math.min(1, eased));
  });
}

function normalizeMetering(metering: number | undefined) {
  return typeof metering === 'number' ? Math.max(0, Math.min(1, (metering + 60) / 60)) : 0;
}

export function useRecordingPipeline() {
  const finalRecordingRef = useRef<{ url: string | null; error: string | null }>({
    url: null,
    error: null,
  });
  const recorder = useAudioRecorder(
    DEFAULT_RECORDING_OPTIONS,
    useCallback((nextStatus: RecordingStatus) => {
      if (!nextStatus.isFinished) {
        return;
      }

      finalRecordingRef.current = {
        url: nextStatus.url,
        error: nextStatus.hasError ? nextStatus.error : null,
      };
    }, [])
  );
  const recorderState = useAudioRecorderState(recorder, 120);

  const [status, setStatusState] = useState<PipelineStatus>({
    stage: 'idle',
    label: 'Ready to record',
  });
  const [usageStats, setUsageStats] = useState<UsageStats | null>(null);
  const [hasPendingRetry, setHasPendingRetry] = useState(false);
  const [voiceLevels, setVoiceLevels] = useState<number[]>(Array.from({ length: VOICE_BAR_COUNT }, () => 0));
  const [sessionDurationMillis, setSessionDurationMillis] = useState(0);
  const [isSessionRecording, setIsSessionRecording] = useState(false);

  const statusRef = useRef<PipelineStatus>(status);
  const retryStateRef = useRef<PersistedRetryState | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rotationPromiseRef = useRef<Promise<void> | null>(null);
  const activeSessionRef = useRef<ActiveRecordingSession | null>(null);
  const stopRequestedRef = useRef(false);
  const appStateRef = useRef(AppState.currentState);
  const focusedRef = useRef(true);
  const [hydrated, setHydrated] = useState(false);
  const chunkHasSpeechRef = useRef(false);
  const lastSpeechAtRef = useRef<number | null>(null);
  const rotationGuardRef = useRef(false);
  const wasRecordingRef = useRef(false);

  const setStatus = useCallback((next: PipelineStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const clearResetTimer = useCallback(() => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  }, []);

  const resetChunkTracking = useCallback(() => {
    chunkHasSpeechRef.current = false;
    lastSpeechAtRef.current = null;
  }, []);

  const scheduleReturnToIdle = useCallback(() => {
    clearResetTimer();
    resetTimerRef.current = setTimeout(() => {
      if (statusRef.current.stage === 'empty') {
        setStatus({
          stage: 'idle',
          label: 'Ready to record',
        });
      }
    }, 3200);
  }, [clearResetTimer, setStatus]);

  const hydrateRetryBanner = useCallback((retryState: PersistedRetryState) => {
    retryStateRef.current = retryState;
    setHasPendingRetry(true);
    setStatus({
      stage: 'error',
      label: retryState.interrupted ? 'Recording interrupted' : 'Saved take ready to retry',
      error:
        retryState.lastError ??
        'Your previous audio was preserved locally. Retry it before starting a new session.',
      transcript: retryState.rawText ?? undefined,
      progress: 0,
    });
  }, [setStatus]);

  useEffect(() => {
    let cancelled = false;

    const loadState = async () => {
      const [tracker, retryState] = await Promise.all([loadUsageTracker(), loadRetryState()]);
      if (cancelled) {
        return;
      }

      setUsageStats(tracker.getStats());
      setHydrated(true);

      if (retryState) {
        hydrateRetryBanner(retryState);
      }
    };

    void loadState().catch(() => {
      if (!cancelled) setStatus({ stage: 'error', label: 'Storage unavailable', error: 'Reopen Koe to check for saved audio.' });
    });

    return () => {
      cancelled = true;
      clearResetTimer();
      resetChunkTracking();
    };
  }, [clearResetTimer, hydrateRetryBanner, resetChunkTracking, setStatus]);

  useEffect(() => {
    const activeSession = activeSessionRef.current;

    if (!recorderState.isRecording) {

      setVoiceLevels(Array.from({ length: VOICE_BAR_COUNT }, () => 0));
      return;
    }

    if (recorderState.durationMillis < 500 && rotationGuardRef.current) {
      rotationGuardRef.current = false;
    }

    setSessionDurationMillis((activeSession?.totalDurationMillis ?? 0) + recorderState.durationMillis);
    if (normalizeMetering(recorderState.metering) >= SPEECH_ACTIVITY_THRESHOLD) {
      chunkHasSpeechRef.current = true;
      lastSpeechAtRef.current = Date.now();
    }
    setVoiceLevels((previous) =>
      meteringToVoiceBars(recorderState.metering, recorderState.durationMillis, previous)
    );
  }, [recorderState.durationMillis, recorderState.isRecording, recorderState.metering]);

  const rotateActiveChunk = useCallback(async () => {
    const activeSession = activeSessionRef.current;
    if (!activeSession) {
      return;
    }

    try {
      const completed = await stopRecorder(recorder, true);
      if (!completed.uri) throw new Error('The recorder returned no audio.');
      activeSession.chunkUris.push(completed.uri);
      activeSession.chunkDurationsMillis.push(completed.durationMillis);
      activeSession.totalDurationMillis += completed.durationMillis;
      setSessionDurationMillis(activeSession.totalDurationMillis);
      resetChunkTracking();

      if (!stopRequestedRef.current) {
        finalRecordingRef.current = { url: null, error: null };
        await startRecorder(recorder, true);
      }
    } catch (error) {
      if (stopRequestedRef.current) return;
      await cancelRecorder(recorder).catch(() => {});
      activeSessionRef.current = null;
      rotationGuardRef.current = false;
      resetChunkTracking();
      setIsSessionRecording(false);
      if (activeSession.chunkUris.length) {
        const saved = buildRetryState(activeSession.sessionId, activeSession.chunkUris,
          activeSession.totalDurationMillis, activeSession.createdAt, activeSession.chunkDurationsMillis);
        saved.interrupted = true;
        saved.lastError = 'Recording interrupted. Only completed parts are available.';
        hydrateRetryBanner(saved);
        await saveRetryState(saved).catch(() => {});
      } else {
        setStatus({ stage: 'error', label: 'Recording interrupted', error: getErrorMessage(error) });
      }
      return;
    }

    // Restart capture before checkpointing. Stop/cancel wait for this write before replacing it.
    const checkpoint = buildRetryState(activeSession.sessionId, activeSession.chunkUris,
      activeSession.totalDurationMillis, activeSession.createdAt, activeSession.chunkDurationsMillis);
    // Only a later launch reads this checkpoint, if stop/cancel never replaced it.
    checkpoint.interrupted = true;
    checkpoint.lastError = 'Only completed parts were recovered. Transcribe them or discard this take.';
    await saveRetryState(checkpoint).catch(() => {});
  }, [hydrateRetryBanner, recorder, resetChunkTracking, setStatus]);

  useEffect(() => {
    if (
      !recorderState.isRecording ||
      statusRef.current.stage !== 'recording' ||
      stopRequestedRef.current ||
      rotationPromiseRef.current ||
      rotationGuardRef.current
    ) {
      return;
    }

    const chunkDurationMillis = recorderState.durationMillis;
    if (chunkDurationMillis <= 0) {
      return;
    }

    const now = Date.now();
    const reachedHardCap = chunkDurationMillis >= CHUNK_HARD_CAP_MS;
    const reachedSilenceBoundary =
      chunkHasSpeechRef.current &&
      chunkDurationMillis >= CHUNK_MIN_DURATION_MS &&
      lastSpeechAtRef.current !== null &&
      now - lastSpeechAtRef.current >= PAUSE_CLOSE_MS;

    if (!reachedHardCap && !reachedSilenceBoundary) {
      return;
    }

    rotationGuardRef.current = true;
    rotationPromiseRef.current = rotateActiveChunk().finally(() => {
      rotationPromiseRef.current = null;
    });

    void rotationPromiseRef.current;
  }, [recorderState.durationMillis, recorderState.isRecording, rotateActiveChunk]);

  const persistUsage = useCallback(async (durationMillis: number) => {
    const tracker = await loadUsageTracker();
    tracker.recordRequest(Math.max(1, Math.round(durationMillis / 1000)));
    const stats = await saveUsageTracker(tracker);
    setUsageStats(stats);
  }, []);

  const finalizeSuccess = useCallback(
    async (rawText: string, finalText: string, durationMillis: number, cleanupAudioUris: string[] = [], showBoth = false) => {
      const copied = await Clipboard.setStringAsync(finalText);
      if (!copied) throw new Error('Clipboard unavailable. Retry to copy the saved text.');
      await persistUsage(durationMillis);
      await addToHistory({
        id: `mobile-${Date.now()}`,
        timestamp: Date.now(),
        rawText,
        refinedText: finalText !== rawText ? finalText : null,
        durationMillis,
      });
      await clearRetryState();
      deleteLocalAudio(cleanupAudioUris);

      retryStateRef.current = null;
      activeSessionRef.current = null;
      stopRequestedRef.current = false;
      setHasPendingRetry(false);

      try {
        await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch {
        // Haptics are optional; the transcript result is the real success path.
      }

      setStatus({
        stage: 'copied',
        label: showBoth && finalText !== rawText ? 'Polished text copied' : 'Transcript copied',
        transcript: finalText,
        rawTranscript: rawText,
        refinedTranscript: finalText !== rawText ? finalText : undefined,
        progress: 100,
      });
      setSessionDurationMillis(0);
      setIsSessionRecording(false);
    },
    [persistUsage, setStatus]
  );

  const processRetryState = useCallback(
    async (retryState: PersistedRetryState) => {
      clearResetTimer();

      let currentRetryState: PersistedRetryState = {
        ...retryState,
        interrupted: false,
        lastError: null,
      };
      const cleanupAudioUris = getRetryAudioUris(retryState);
      let pendingAudioUris = getRetryAudioUris(currentRetryState);
      let pendingAudioDurationsMillis = Array.isArray(currentRetryState.audioDurationsMillis)
        ? currentRetryState.audioDurationsMillis.slice(0, pendingAudioUris.length)
        : [];
      let rawText = currentRetryState.rawText?.trim() ?? '';

      retryStateRef.current = currentRetryState;
      setHasPendingRetry(true);
      setStatus({ stage: 'processing', label: 'Preparing audio…', progress: 6 });

      try {
        await saveRetryState(currentRetryState);
        const settings = await loadAppSettings();
        const shouldEnhance = currentRetryState.enhanceText ?? settings.enhanceText;
        const apiKey = (await getGroqApiKey()) || '';
        const totalChunkCount = pendingAudioUris.length;

        setStatus({
          stage: 'processing',
          label:
            totalChunkCount > 1
              ? `Processing audio part 1 of ${totalChunkCount}...`
              : 'Processing audio...',
          transcript: rawText || undefined,
          progress: 12,
        });

        while (pendingAudioUris.length > 0) {
          const audioUri = pendingAudioUris[0];
          const completedChunkCount = totalChunkCount - pendingAudioUris.length;
          const chunkNumber = completedChunkCount + 1;
          const chunkProgressBase = 18 + Math.round((completedChunkCount / Math.max(totalChunkCount, 1)) * 48);
          const fallbackChunkDuration = currentRetryState.durationMillis / Math.max(totalChunkCount, 1);
          const chunkDurationMillis = pendingAudioDurationsMillis[0] ?? fallbackChunkDuration;
          const audioSeconds = chunkDurationMillis > 0 ? Math.max(1, Math.round(chunkDurationMillis / 1000)) : 0;
          const audioInput = resolveRetryAudioInput(currentRetryState, audioUri);

          const chunkText = await mobileProvider.transcribeSegment(audioInput, {
            apiKey,
            language: settings.language === 'auto' ? undefined : settings.language,
            model: settings.model,
            sessionId: currentRetryState.sessionId,
            audioSeconds,
            onStage: (nextStage) =>
              setStatus({
                stage: 'processing',
                label:
                  totalChunkCount > 1
                    ? `Processing audio part ${chunkNumber} of ${totalChunkCount}...`
                    : nextStage.label,
                transcript: rawText || undefined,
                progress: Math.min(72, nextStage.progress ?? chunkProgressBase),
              }),
          });

          rawText = appendTranscript(rawText, chunkText);
          pendingAudioUris = pendingAudioUris.slice(1);
          pendingAudioDurationsMillis = pendingAudioDurationsMillis.slice(1);
          currentRetryState = {
            ...currentRetryState,
            audioUri: pendingAudioUris[0] ?? null,
            audioUris: pendingAudioUris,
            audioDurationsMillis: pendingAudioDurationsMillis,
            rawText,
            interrupted: false,
            lastError: null,
          };
          retryStateRef.current = currentRetryState;
          await saveRetryState(currentRetryState);
          deleteLocalAudio([audioUri]);

          setStatus({
            stage: 'processing',
            label:
              pendingAudioUris.length > 0
                ? `Processing audio part ${chunkNumber + 1} of ${totalChunkCount}...`
                : shouldEnhance
                  ? 'Polishing transcript...'
                  : 'Finalizing copy...',
            transcript: rawText || undefined,
            progress: Math.min(
              shouldEnhance ? 78 : 96,
              22 + Math.round(((chunkNumber / Math.max(totalChunkCount, 1)) * 56))
            ),
          });
        }

        if (!rawText.trim()) {
          deleteLocalAudio(cleanupAudioUris);
          await clearRetryState();
          retryStateRef.current = null;
          setHasPendingRetry(false);
          setStatus({
            stage: 'empty',
            label: 'No speech detected',
            progress: 100,
          });
          scheduleReturnToIdle();
          return;
        }

        const refinedText = shouldEnhance
          ? await mobileProvider.refineTranscript(rawText, {
              apiKey,
              promptStyle: settings.promptStyle,
              customPrompt: settings.customPrompt,
              sessionId: currentRetryState.sessionId,
              onStage: (nextStage) =>
                setStatus({
                  stage: 'processing',
                  label: nextStage.label,
                  transcript: rawText,
                  progress: nextStage.progress ?? 84,
                }),
            })
          : rawText;

        await finalizeSuccess(rawText, refinedText.trim() || rawText, currentRetryState.durationMillis, cleanupAudioUris, shouldEnhance);
      } catch (error) {
        const message = getErrorMessage(error);
        const failedState: PersistedRetryState = {
          ...currentRetryState,
          audioUri: pendingAudioUris[0] ?? currentRetryState.audioUri ?? null,
          audioUris: pendingAudioUris,
          audioDurationsMillis: pendingAudioDurationsMillis,
          rawText: rawText || currentRetryState.rawText || null,
          lastError: message,
          interrupted: false,
        };

        retryStateRef.current = failedState;
        setHasPendingRetry(true);
        await saveRetryState(failedState).catch(() => {
          failedState.lastError = `${message} Storage unavailable. Retry before closing Koe.`;
        });

        setStatus({
          stage: 'error',
          label: 'Processing failed',
          error: failedState.lastError ?? message,
          transcript: failedState.rawText ?? undefined,
          progress: 0,
        });
      }
    },
    [clearResetTimer, finalizeSuccess, scheduleReturnToIdle, setStatus]
  );

  const startRecordingSession = useCallback(async () => {
    clearResetTimer();

    if (retryStateRef.current) {
      setStatus({
        stage: 'error',
        label: 'Resolve saved audio first',
        error: 'Retry or discard the saved failed audio before starting a new session.',
        transcript: retryStateRef.current.rawText ?? undefined,
        progress: 0,
      });
      return;
    }

    if (!hydrated || statusRef.current.stage === 'processing' || activeSessionRef.current) return;
    setStatus({ stage: 'processing', label: 'Starting microphone…' });
    try {
      const [apiKey, accountSession] = await Promise.all([getGroqApiKey(), getAccountSession()]);
      if (!accountSession?.token && !apiKey?.trim()) {
        setStatus({
          stage: 'error',
          label: 'Sign in or save a key',
          error: 'Sign in for managed/account processing, or save a local Groq key in Settings.',
        });
        return;
      }

      const permission = await requestMicrophonePermission();
      if (!permission.granted) {
        setStatus({
          stage: 'error',
          label: 'Microphone blocked',
          permissionBlocked: !permission.canAskAgain,
          error: 'Allow microphone access to record your voice.',
        });
        return;
      }
      if (!focusedRef.current || appStateRef.current === 'background') {
        setStatus({ stage: 'idle', label: 'Ready to record' });
        return;
      }

      stopRequestedRef.current = false;
      activeSessionRef.current = {
        sessionId: `mobile-${Date.now()}`,
        createdAt: Date.now(),
        totalDurationMillis: 0,
        chunkUris: [],
        chunkDurationsMillis: [],
      };
      finalRecordingRef.current = { url: null, error: null };
      rotationGuardRef.current = false;
      resetChunkTracking();
      setSessionDurationMillis(0);
      await startRecorder(recorder);
      wasRecordingRef.current = false;
      setIsSessionRecording(true);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});

      setStatus({
        stage: 'recording',
        label: 'Listening...',
        progress: 0,
      });
    } catch (error) {
      activeSessionRef.current = null;
      stopRequestedRef.current = false;
      rotationGuardRef.current = false;
      setIsSessionRecording(false);
      setSessionDurationMillis(0);
      setStatus({
        stage: 'error',
        label: 'Failed to start recording',
        error: getErrorMessage(error),
        progress: 0,
      });
    }
  }, [clearResetTimer, hydrated, recorder, resetChunkTracking, setStatus]);

  const importAudioFile = useCallback(async (enhanceText = true) => {
    clearResetTimer();

    if (retryStateRef.current) {
      setStatus({
        stage: 'error',
        label: 'Resolve saved audio first',
        error: 'Retry or discard the saved failed audio before importing a new file.',
        transcript: retryStateRef.current.rawText ?? undefined,
        progress: 0,
      });
      return;
    }

    if (Platform.OS === 'web') {
      setStatus({
        stage: 'error',
        label: 'Audio import unavailable',
        error: 'Audio file import is supported in the iOS and Android mobile apps.',
        progress: 0,
      });
      return;
    }

    const [apiKey, accountSession] = await Promise.all([getGroqApiKey(), getAccountSession()]);
    if (!accountSession?.token && !apiKey?.trim()) {
      setStatus({
        stage: 'error',
        label: 'Sign in or save a key',
        error: 'Sign in for managed/account processing, or save a local Groq key in Settings.',
        progress: 0,
      });
      return;
    }

    try {
      const picked = await ExpoFile.pickFileAsync(undefined, 'audio/*');
      const selectedFile = Array.isArray(picked) ? picked[0] : picked;
      if (!selectedFile?.uri) {
        return;
      }

      if (selectedFile.size > MAX_IMPORT_AUDIO_BYTES) {
        setStatus({
          stage: 'error',
          label: 'File too large',
          error: 'Audio file is too large. Keep uploads under 20 MB.',
          progress: 0,
        });
        return;
      }

      const selectedFileName = (selectedFile as { name?: string }).name;
      const importedFile = await persistImportedAudioFile(
        selectedFile.uri,
        selectedFileName,
        selectedFile.type,
        selectedFile.size
      );
      const retryState = buildImportedRetryState(importedFile, enhanceText);

      finalRecordingRef.current = { url: null, error: null };
      activeSessionRef.current = null;
      stopRequestedRef.current = false;
      rotationGuardRef.current = false;
      resetChunkTracking();
      setIsSessionRecording(false);
      setSessionDurationMillis(0);
      setStatus({
        stage: 'processing',
        label: 'Preparing audio file...',
        progress: 6,
      });

      retryStateRef.current = retryState;
      setHasPendingRetry(true);
      await saveRetryState(retryState);
      await processRetryState(retryState);
    } catch (error) {
      if (isFilePickerCancellation(error)) {
        return;
      }

      setStatus({
        stage: 'error',
        label: 'Audio import failed',
        error: getErrorMessage(error),
        progress: 0,
      });
    }
  }, [clearResetTimer, processRetryState, resetChunkTracking, setStatus]);

  const stopAndProcess = useCallback(async (mode: 'normal' | 'verbatim' | 'interrupt' = 'normal') => {
    if (stopRequestedRef.current || statusRef.current.stage !== 'recording') return;
    const activeSession = activeSessionRef.current;
    if (!activeSession) {
      setStatus({
        stage: 'error',
        label: 'Nothing is recording',
        error: 'Start a new recording before trying to stop it.',
        progress: 0,
      });
      return;
    }

    try {
      stopRequestedRef.current = true;
      setStatus({ stage: 'processing', label: 'Saving recording…' });
      setIsSessionRecording(false);

      if (rotationPromiseRef.current) {
        await rotationPromiseRef.current;
      }

      const recorderStatus = recorder.getStatus();
      let completed: Awaited<ReturnType<typeof stopRecorder>>;

      try {
        completed = await stopRecorder(recorder);
      } catch (error) {
        const fallbackUri = recorder.uri ?? recorderStatus.url ?? finalRecordingRef.current.url;
        if (!fallbackUri && !activeSession.chunkUris.length) throw error;

        completed = {
          uri: fallbackUri,
          durationMillis: recorderStatus.durationMillis,
        };
      }

      const finalUri = completed.uri ?? finalRecordingRef.current.url ?? recorderStatus.url;
      const finalDurationMillis = Math.max(completed.durationMillis, recorderStatus.durationMillis);

      if (finalUri && !activeSession.chunkUris.includes(finalUri) && (finalDurationMillis > 0 || mode === 'interrupt')) {
        activeSession.chunkUris.push(finalUri);
        activeSession.chunkDurationsMillis.push(finalDurationMillis);
        activeSession.totalDurationMillis += finalDurationMillis;
        setSessionDurationMillis(activeSession.totalDurationMillis);
      }

      if (mode !== 'interrupt') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      activeSessionRef.current = null;
      stopRequestedRef.current = false;
      rotationGuardRef.current = false;
      resetChunkTracking();
      setIsSessionRecording(false);

      if (activeSession.chunkUris.length === 0) {
        const finalRecorderError = finalRecordingRef.current.error;
        if (finalRecorderError) {
          setIsSessionRecording(false);
          setSessionDurationMillis(0);
          setStatus({
            stage: 'error',
            label: 'Recording failed',
            error: finalRecorderError,
            progress: 0,
          });
          return;
        }

        setIsSessionRecording(false);
        setSessionDurationMillis(0);
        setStatus({
          stage: 'empty',
          label: 'Nothing was captured',
          progress: 100,
        });
        scheduleReturnToIdle();
        return;
      }

      const retryState = buildRetryState(
        activeSession.sessionId,
        [...activeSession.chunkUris],
        activeSession.totalDurationMillis,
        activeSession.createdAt,
        [...activeSession.chunkDurationsMillis]
      );

      if (mode === 'verbatim') retryState.enhanceText = false;
      if (mode === 'interrupt') {
        retryState.interrupted = true;
        retryState.lastError = 'Recording stopped. Transcribe the saved audio or discard it.';
        retryStateRef.current = retryState;
        setHasPendingRetry(true);
        await saveRetryState(retryState);
        hydrateRetryBanner(retryState);
        return;
      }
      await processRetryState(retryState);
    } catch (error) {
      activeSessionRef.current = null;
      stopRequestedRef.current = false;
      rotationGuardRef.current = false;
      setIsSessionRecording(false);
      setStatus({
        stage: 'error',
        label: 'Failed to stop recording',
        error: getErrorMessage(error),
        progress: 0,
      });
    }
  }, [hydrateRetryBanner, processRetryState, recorder, resetChunkTracking, scheduleReturnToIdle, setStatus]);

  useFocusEffect(useCallback(() => {
    focusedRef.current = true;
    return () => {
      focusedRef.current = false;
      void stopAndProcess('interrupt');
    };
  }, [stopAndProcess]));

  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      appStateRef.current = next;
      if (next !== 'active') void stopAndProcess('interrupt');
    });
    return () => subscription.remove();
  }, [stopAndProcess]);

  useEffect(() => {
    const unexpectedlyStopped = wasRecordingRef.current && !recorderState.isRecording && !rotationPromiseRef.current;
    wasRecordingRef.current = status.stage === 'recording' && recorderState.isRecording;
    if (status.stage === 'recording' && (!focusedRef.current || appStateRef.current === 'background' ||
      recorderState.mediaServicesDidReset || unexpectedlyStopped)) {
      void stopAndProcess('interrupt');
    }
  }, [status.stage, recorderState.isRecording, recorderState.mediaServicesDidReset, stopAndProcess]);

  const retryLastSession = useCallback(async () => {
    if (statusRef.current.stage === 'processing') return;
    const retryState = retryStateRef.current ?? (await loadRetryState());
    if (!retryState) {
      setHasPendingRetry(false);
      setStatus({
        stage: 'idle',
        label: 'Ready to record',
      });
      return;
    }

    await processRetryState(retryState);
  }, [processRetryState, setStatus]);

  const discardRetrySession = useCallback(async () => {
    const retryState = retryStateRef.current ?? (await loadRetryState());
    if (statusRef.current.stage === 'processing') return;
    setStatus({ stage: 'processing', label: 'Discarding saved take…' });
    try {
      await clearRetryState();
    } catch {
      setStatus({ stage: 'error', label: 'Could not discard', error: 'The saved take is still available.' });
      return;
    }
    deleteLocalAudio(retryState ? getRetryAudioUris(retryState) : []);
    retryStateRef.current = null;
    setHasPendingRetry(false);
    finalRecordingRef.current = { url: null, error: null };
    setIsSessionRecording(false);
    setSessionDurationMillis(0);
    setStatus({
      stage: 'idle',
      label: 'Ready to record',
    });
  }, [setStatus]);

  const cancelActiveRecording = useCallback(async () => {
    if (stopRequestedRef.current || !activeSessionRef.current) return;
    stopRequestedRef.current = true;
    setStatus({ stage: 'processing', label: 'Discarding recording…' });

    if (rotationPromiseRef.current) {
      await rotationPromiseRef.current;
    }

    try {
      await cancelRecorder(recorder);
      await clearRetryState();
    } catch (error) {
      stopRequestedRef.current = false;
      setStatus({ stage: 'recording', label: 'Could not cancel', error: getErrorMessage(error) });
      return;
    }
    deleteLocalAudio([...(activeSessionRef.current?.chunkUris ?? []), ...(recorder.uri ? [recorder.uri] : [])]);
    activeSessionRef.current = null;
    stopRequestedRef.current = false;
    rotationGuardRef.current = false;
    resetChunkTracking();
    finalRecordingRef.current = { url: null, error: null };
    setIsSessionRecording(false);
    setSessionDurationMillis(0);
    setVoiceLevels(Array.from({ length: VOICE_BAR_COUNT }, () => 0));
    setStatus({
      stage: 'idle',
      label: 'Ready to record',
    });
  }, [recorder, resetChunkTracking, setStatus]);

  const reset = useCallback(() => {
    clearResetTimer();
    if (retryStateRef.current) {
      hydrateRetryBanner(retryStateRef.current);
      return;
    }

    setStatus({
      stage: 'idle',
      label: 'Ready to record',
    });
    setSessionDurationMillis(0);
    setIsSessionRecording(false);
  }, [clearResetTimer, hydrateRetryBanner, setStatus]);

  return {
    status,
    hydrated,
    usageStats,
    hasPendingRetry,
    isRecording: isSessionRecording,
    durationMillis: sessionDurationMillis,
    voiceLevels,
    startRecording: startRecordingSession,
    importAudioFile,
    stopAndProcess,
    retryLastSession,
    discardRetrySession,
    cancelActiveRecording,
    reset,
  };
}
