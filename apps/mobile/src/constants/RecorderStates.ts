import { Colors } from './Theme';

export type ScreenStage = 'idle' | 'recording' | 'processing' | 'copied' | 'empty' | 'error';

export interface StateMeta {
  headline: string;
  description: string;
  detail: string;
  actionLabel: string;
  toneColor: string;
  ringColor: string;
}

export const RECORDER_STATES: Record<ScreenStage, StateMeta> = {
  idle: {
    headline: 'Ready',
    description: 'Tap once to start. Tap again when you are done.',
    detail: 'Stop to copy the transcript. Choose verbatim to skip polishing.',
    actionLabel: 'Tap to record',
    toneColor: Colors.dark.accent,
    ringColor: Colors.dark.accentGlow,
  },
  recording: {
    headline: 'Listening...',
    description: 'Koe is capturing your voice.',
    detail: 'Leaving this screen stops recording and saves the take for later.',
    actionLabel: 'Stop and copy',
    toneColor: Colors.dark.danger,
    ringColor: Colors.dark.dangerGlow,
  },
  processing: {
    headline: 'Refining...',
    description: 'Polishing your speech into text.',
    detail: 'Your transcript will appear here.',
    actionLabel: 'Processing...',
    toneColor: Colors.dark.process,
    ringColor: Colors.dark.processGlow,
  },
  copied: {
    headline: 'Text Copied',
    description: 'Refined transcript is in your clipboard.',
    detail: 'Paste anywhere. The temporary recording has been cleared.',
    actionLabel: 'Record again',
    toneColor: Colors.dark.success,
    ringColor: Colors.dark.successGlow,
  },
  empty: {
    headline: 'No speech detected',
    description: 'I did not catch any spoken words that time.',
    detail: 'Try again a little closer to the microphone.',
    actionLabel: 'Try again',
    toneColor: Colors.dark.process,
    ringColor: Colors.dark.processGlow,
  },
  error: {
    headline: 'Saved for retry',
    description: 'Something went wrong, but your last recording was kept.',
    detail: 'You can try again or discard it and start fresh.',
    actionLabel: 'Retry',
    toneColor: Colors.dark.danger,
    ringColor: Colors.dark.dangerGlow,
  },
};
