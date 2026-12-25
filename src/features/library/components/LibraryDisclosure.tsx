import React from 'react';
import {
  Modal,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { createThemedStyles, Palette } from '../../../shared/theme';

export function LibraryDisclosure({
  title,
  notice,
  sheet,
  initialOpen,
  summary,
  children,
}: React.PropsWithChildren<{
  notice?: string | null;
  sheet?: boolean;
  initialOpen?: boolean;
  title: string;
  summary?: string;
}>): React.JSX.Element {
  const styles = useStyles();
  const [open, setOpen] = React.useState(!!initialOpen);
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
      {open && sheet ? (
        <Modal
          visible
          presentationStyle="pageSheet"
          onRequestClose={() => setOpen(false)}>
          <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            style={styles.page}>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => setOpen(false)}
              style={styles.button}>
              <Text style={styles.title}>{title}を閉じる</Text>
            </TouchableOpacity>
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.content}>
              {notice && (
                <Text accessibilityLiveRegion="polite" style={styles.symbol}>
                  {notice}
                </Text>
              )}
              {children}
            </ScrollView>
          </KeyboardAvoidingView>
        </Modal>
      ) : open ? (
        <View style={styles.content}>{children}</View>
      ) : null}
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: APP_THEME.surface0, padding: 12 },
    root: { gap: 4 },
    button: {
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
      paddingHorizontal: 0,
    },
    label: { flex: 1, gap: 3 },
    title: { color: APP_THEME.ivory, fontSize: 18, fontWeight: '700' },
    summary: { color: APP_THEME.textMuted, fontSize: 15 },
    symbol: { color: APP_THEME.cobaltLight, fontSize: 20 },
    content: { paddingHorizontal: 8, paddingBottom: 8, gap: 10 },
  });

const useStyles = createThemedStyles(makeStyles);
