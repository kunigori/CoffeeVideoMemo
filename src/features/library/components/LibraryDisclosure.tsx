import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { APP_THEME } from '../../../shared/theme';

export function LibraryDisclosure({
  title,
  summary,
  children,
}: React.PropsWithChildren<{
  title: string;
  summary?: string;
}>): React.JSX.Element {
  const [open, setOpen] = React.useState(false);
  return (
    <View style={styles.root}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ expanded: open }}
        style={styles.button}
        onPress={() => setOpen(current => !current)}>
        <View style={styles.label}>
          <Text style={styles.title}>{title}</Text>
          {summary && !open ? (
            <Text style={styles.summary}>{summary}</Text>
          ) : null}
        </View>
        <Text style={styles.symbol} accessible={false}>
          {open ? '−' : '＋'}
        </Text>
      </TouchableOpacity>
      {open ? <View style={styles.content}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { backgroundColor: APP_THEME.surface1, borderRadius: 6 },
  button: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  label: { flex: 1, gap: 3 },
  title: { color: APP_THEME.ivory, fontSize: 16, fontWeight: '700' },
  summary: { color: APP_THEME.textMuted, fontSize: 16 },
  symbol: { color: APP_THEME.acidLime, fontSize: 20 },
  content: { paddingHorizontal: 8, paddingBottom: 8, gap: 10 },
});
