import {
  Alert,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  View,
  Switch,
  useColorScheme,
  Animated,
  Easing,
  Dimensions,
} from 'react-native';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Colors, Spacing, Typography } from '../src/constants/Theme';
import { RECORDER_STATES, type ScreenStage } from '../src/constants/RecorderStates';
import { useRecordingPipeline } from '../src/hooks/use-recording-pipeline';
import { TranscriptResult } from '../src/components/TranscriptResult';
import { StatusCard } from '../src/components/StatusCard';
import { GridBackground } from '../src/components/GridBackground';
import { ScanlineOverlay } from '../src/components/ScanlineOverlay';
import { BrutalButton } from '../src/components/BrutalButton';
import { getAccountSnapshot } from '../src/api/account-client';
import { getAccountSession } from '../src/storage/secure-storage';

const { width } = Dimensions.get('window');

export default function RecorderScreen() {
  const colorScheme = useColorScheme() || 'dark';
  const theme = Colors[colorScheme as keyof typeof Colors];
  const {
    status,
    usageStats,
    hydrated,
    hasPendingRetry,
    isRecording,
    durationMillis,
    voiceLevels,
    startRecording,
    importAudioFile,
    stopAndProcess,
    retryLastSession,
    discardRetrySession,
    cancelActiveRecording,
    reset,
  } = useRecordingPipeline();

  const stage = status.stage as ScreenStage;
  const stateMeta = RECORDER_STATES[stage];
  const waveBars = useMemo(() => Array.from({ length: 8 }, () => new Animated.Value(8)), []);
  const sweepValue = useMemo(() => new Animated.Value(0), []);
  const [enhanceImportedAudio, setEnhanceImportedAudio] = useState(true);
  const [accountDeviceUsage, setAccountDeviceUsage] = useState<{
    recordingsToday: number;
    audioSecondsToday: number;
  } | null>(null);

  const refreshAccountDeviceUsage = useCallback(async () => {
    try {
      const session = await getAccountSession();
      if (!session?.token) {
        setAccountDeviceUsage(null);
        return;
      }

      const snapshot = await getAccountSnapshot(session);
      setAccountDeviceUsage(snapshot.deviceActivity ?? null);
    } catch {
      setAccountDeviceUsage(null);
    }
  }, []);

  useEffect(() => {
    void refreshAccountDeviceUsage();
  }, [refreshAccountDeviceUsage, usageStats?.requestCount, usageStats?.audioSecondsUsed]);

  useEffect(() => {
    Animated.parallel(
      waveBars.map((bar, index) =>
        Animated.timing(bar, {
          toValue: 8 + (voiceLevels[index] ?? 0) * 58,
          duration: 110,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: false,
        })
      )
    ).start();
  }, [voiceLevels, waveBars]);

  useEffect(() => {
    if (status.stage === 'recording' || status.stage === 'processing') {
      Animated.loop(
        Animated.timing(sweepValue, {
          toValue: 1,
          duration: 1800,
          easing: Easing.linear,
          useNativeDriver: true,
        })
      ).start();
      return;
    }

    sweepValue.stopAnimation();
    sweepValue.setValue(0);
  }, [status.stage, sweepValue]);

  const handlePrimaryPress = async () => {
    if (status.stage === 'recording') {
      await stopAndProcess();
      return;
    }

    if (status.stage === 'processing') {
      return;
    }

    if (status.stage === 'error' && hasPendingRetry) {
      await retryLastSession();
      return;
    }

    if (status.permissionBlocked) {
      await Linking.openSettings();
      reset();
      return;
    }

    await startRecording();
  };

  const durationSeconds = Math.floor(durationMillis / 1000);
  const busy = !hydrated || stage === 'processing';
  const confirmDiscard = () => Alert.alert('Discard this take?', 'This deletes the saved audio and any partial transcript.', [
    { text: 'Keep', style: 'cancel' },
    { text: 'Discard', style: 'destructive', onPress: () => void discardRetrySession() },
  ]);

  return (
    <View style={[styles.outer, { backgroundColor: theme.background }]}>
      <GridBackground />
      <ScanlineOverlay />

      <View style={styles.kanjiContainer} pointerEvents="none">
        <Text style={[styles.kanji, { color: theme.border, opacity: 0.15 }]}>
          {'\u58F0'}
        </Text>
      </View>

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={styles.container}
        contentContainerStyle={styles.content}
      >
        <View style={styles.hero}>
          <View style={[styles.badge, { borderColor: theme.border }]}>
            <Text style={[styles.badgeText, { color: theme.textMuted }]}>
              {status.stage === 'recording'
                ? 'Live'
                : status.stage === 'processing'
                  ? 'Working'
                  : stage === 'copied' ? 'Transcript' : hasPendingRetry ? 'Saved take' : 'Ready'}
            </Text>
          </View>
          <Text style={[styles.title, { color: theme.text, fontFamily: Typography.fonts.deco }]}>
            Koe <Text style={{ color: theme.accent }}>{'\u58F0'}</Text>
          </Text>
        </View>

        {(stage === 'recording' || stage === 'processing') && <View style={styles.visualizationContainer}>
          <Animated.View
            pointerEvents="none"
            style={[
              styles.signalSweep,
              {
                backgroundColor: theme.accent,
                opacity: status.stage === 'processing' ? 0.16 : 0.11,
                transform: [
                  {
                    translateX: sweepValue.interpolate({
                      inputRange: [0, 1],
                      outputRange: [-width * 0.7, width * 0.7],
                    }),
                  },
                ],
              },
            ]}
          />
          <View style={styles.waveformContainer}>
            {[1, 2, 3, 4, 5, 6, 7, 8].map((index) => (
              <Animated.View
                key={index}
                style={[
                  styles.waveBar,
                  {
                    backgroundColor: theme.accent,
                    height: waveBars[index - 1],
                    opacity:
                      status.stage === 'recording'
                        ? 0.92
                        : status.stage === 'processing'
                          ? 0.42
                          : 0.14,
                  },
                ]}
              />
            ))}
          </View>
        </View>}

        {stage === 'copied' && status.rawTranscript ? (
          <TranscriptResult raw={status.rawTranscript} polished={status.refinedTranscript} />
        ) : (
          <StatusCard
            label={stage === 'recording' ? `Recording  ${Math.floor(durationSeconds / 60)}:${String(durationSeconds % 60).padStart(2, '0')}` : status.label}
            detail={status.error || status.transcript || stateMeta.detail}
            toneColor={stage === 'error' || stage === 'recording' ? theme.text : theme.accent}
            progress={status.progress}
          />
        )}

        <View style={styles.actionSection}>
          <BrutalButton
            onPress={handlePrimaryPress}
            title={status.permissionBlocked ? 'Open settings' : stage === 'error' && hasPendingRetry ? 'Transcribe saved take' : stateMeta.actionLabel}
            variant={stage === 'recording' ? 'danger' : 'primary'}
            disabled={busy}
          />
          {stage === 'recording' && (
            <BrutalButton onPress={() => void stopAndProcess('verbatim')} title="Stop · verbatim" variant="outline" />
          )}

          {!busy && !isRecording && !hasPendingRetry && stage !== 'error' && (
            <View style={[styles.importPanel, { borderColor: theme.border }]}>
              <View style={styles.importToggleRow}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.importToggleLabel, { color: theme.text }]}>Refine after import</Text>
                  <Text style={[styles.importToggleHelp, { color: theme.textMuted }]}>Keep both versions or transcribe only.</Text>
                </View>
                <Switch
                  value={enhanceImportedAudio}
                  onValueChange={setEnhanceImportedAudio}
                  accessibilityLabel="Refine after import"
                  trackColor={{ false: theme.border, true: theme.accent }}
                  thumbColor={theme.text}
                />
              </View>
              <BrutalButton
                onPress={() => void importAudioFile(enhanceImportedAudio)}
                title={enhanceImportedAudio ? "Import + refine audio file" : "Import raw audio file"}
                variant="outline"
                style={{ width: '100%' }}
              />
            </View>
          )}

          {!busy && (isRecording || hasPendingRetry) && (
            <View style={styles.secondaryActions}>
              {isRecording && (
                <BrutalButton
                  onPress={cancelActiveRecording}
                  title="Cancel"
                  variant="outline"
                  style={{ width: '100%' }}
                />
              )}
              {hasPendingRetry && (
                <BrutalButton
                  onPress={confirmDiscard}
                  title="Discard saved take"
                  variant="danger"
                  style={{ width: '100%' }}
                />
              )}
            </View>
          )}
        </View>

        <View style={styles.footer}>
          <Text style={[styles.usageText, { color: theme.textDim }]}>
            {accountDeviceUsage
              ? `This signed-in device today: ${accountDeviceUsage.recordingsToday} captures // ${Math.round(accountDeviceUsage.audioSecondsToday)}s audio`
              : usageStats
                ? `This phone today: ${usageStats.requestCount} captures // ${usageStats.audioSecondsUsed}s audio`
                : 'This phone usage updates after your first capture.'}
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    flex: 1,
  },
  kanjiContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  kanji: {
    fontSize: width * 1.2,
    fontFamily: 'System',
  },
  container: {
    flex: 1,
  },
  content: {
    padding: Spacing.xl,
    paddingTop: Spacing.lg,
    gap: Spacing.lg,
  },
  hero: {
    flexDirection: 'row-reverse',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  badge: {
    borderWidth: 1,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    backgroundColor: 'rgba(0,0,0,0.05)',
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1,
  },
  title: {
    fontSize: Typography.sizes.xxl,
    fontWeight: '800',
    letterSpacing: -1,
  },
  visualizationContainer: {
    height: 84,
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
  },
  signalSweep: {
    position: 'absolute',
    width: width * 0.42,
    height: 72,
    borderRadius: 18,
    top: 6,
  },
  waveformContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  waveBar: {
    width: 3,
    borderRadius: 2,
  },
  actionSection: {
    gap: Spacing.md,
  },
  importPanel: {
    borderWidth: 1,
    padding: Spacing.md,
    gap: Spacing.md,
    backgroundColor: 'rgba(0,0,0,0.12)',
  },
  importToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  importToggleLabel: {
    fontSize: Typography.sizes.sm,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  importToggleHelp: {
    fontSize: Typography.sizes.xs,
    lineHeight: 18,
    marginTop: 4,
  },
  secondaryActions: {
    gap: Spacing.md,
  },
  footer: {
    paddingVertical: Spacing.xl,
    alignItems: 'center',
  },
  usageText: {
    fontSize: Typography.sizes.xs,
    textAlign: 'center',
  },
});
