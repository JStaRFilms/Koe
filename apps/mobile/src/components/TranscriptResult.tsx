import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Colors, Spacing } from '../constants/Theme';
import { BrutalButton } from './BrutalButton';

export function TranscriptResult({ raw, polished }: { raw: string; polished?: string }) {
  const theme = Colors[useColorScheme() === 'light' ? 'light' : 'dark'];
  const [verbatim, setVerbatim] = useState(!polished);
  const [notice, setNotice] = useState(polished ? 'Polished text copied' : 'Transcript copied');
  const text = verbatim ? raw : polished ?? raw;

  async function copy() {
    try {
      if (!await Clipboard.setStringAsync(text)) throw new Error('Clipboard unavailable');
      setNotice(verbatim ? 'Verbatim text copied' : 'Polished text copied');
    } catch {
      setNotice('Select the text to copy it manually.');
    }
  }

  return (
    <View style={styles.result}>
      {polished && (
        <View style={[styles.tabs, { borderColor: theme.border }]}>
          {['Polished', 'Verbatim'].map((label, index) => {
            const selected = verbatim === (index === 1);
            return (
              <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected }}
                onPress={() => setVerbatim(index === 1)}
                style={[styles.tab, selected && { backgroundColor: theme.accentDim, borderBottomColor: theme.accent }]}>
                <Text style={{ color: selected ? theme.accent : theme.textMuted, fontWeight: '700' }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      )}
      <ScrollView key={String(verbatim)} nestedScrollEnabled style={{ maxHeight: 220 }}>
        <Text selectable style={[styles.text, { color: theme.text }]}>{text}</Text>
      </ScrollView>
      <Text accessibilityLiveRegion="polite" style={{ color: theme.textMuted }}>{notice}</Text>
      <BrutalButton variant="outline" onPress={copy} title={verbatim ? 'Copy verbatim' : 'Copy polished'} />
    </View>
  );
}

const styles = StyleSheet.create({
  result: { gap: Spacing.lg },
  tabs: { flexDirection: 'row', borderBottomWidth: 1 },
  tab: { flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  text: { fontSize: 19, lineHeight: 29 },
});
