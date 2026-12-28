import {
  AudioQuality,
  IOSOutputFormat,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  type AudioRecorder,
  type PermissionResponse,
  type RecordingOptions,
} from 'expo-audio';

export interface CompletedRecording {
  uri: string | null;
  durationMillis: number;
}

export const DEFAULT_RECORDING_OPTIONS: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
  extension: '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 128000,
  android: {
    ...RecordingPresets.HIGH_QUALITY.android,
    extension: '.m4a',
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    ...RecordingPresets.HIGH_QUALITY.ios,
    extension: '.m4a',
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MAX,
  },
  web: {
    ...RecordingPresets.HIGH_QUALITY.web,
    mimeType: 'audio/webm',
    bitsPerSecond: 128000,
  },
};

export async function requestMicrophonePermission(): Promise<PermissionResponse> {
  return requestRecordingPermissionsAsync();
}

export async function configureRecordingAudioMode(): Promise<void> {
  await setAudioModeAsync({
    allowsRecording: true,
    allowsBackgroundRecording: false,
    playsInSilentMode: true,
    shouldPlayInBackground: false,
    shouldRouteThroughEarpiece: false,
    ...(process.env.EXPO_OS === 'ios' ? { interruptionMode: 'doNotMix' as const } : {}),
  });
}

export async function resetRecordingAudioMode(): Promise<void> {
  await setAudioModeAsync({
    allowsRecording: false,
    allowsBackgroundRecording: false,
    playsInSilentMode: true,
    shouldPlayInBackground: false,
    shouldRouteThroughEarpiece: false,
    ...(process.env.EXPO_OS === 'ios' ? { interruptionMode: 'mixWithOthers' as const } : {}),
  });
}

export async function startRecorder(recorder: AudioRecorder, rotating = false): Promise<void> {
  if (!rotating) await configureRecordingAudioMode();
  try {
    await recorder.prepareToRecordAsync(DEFAULT_RECORDING_OPTIONS);
    recorder.record();
  } catch (error) {
    await resetRecordingAudioMode();
    throw error;
  }
}

export async function stopRecorder(recorder: AudioRecorder, rotating = false): Promise<CompletedRecording> {
  const preStopState = recorder.getStatus();
  try {
    await recorder.stop();
  } finally {
    if (!rotating) await resetRecordingAudioMode();
  }
  const state = recorder.getStatus();

  return {
    uri: recorder.uri ?? state.url ?? preStopState.url,
    durationMillis: Math.max(preStopState.durationMillis, state.durationMillis),
  };
}

export async function cancelRecorder(recorder: AudioRecorder): Promise<void> {
  const state = recorder.getStatus();

  try {
    if (state.isRecording) await recorder.stop();
  } finally {
    await resetRecordingAudioMode();
  }
}
