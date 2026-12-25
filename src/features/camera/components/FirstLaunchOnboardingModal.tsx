import React from 'react';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { createThemedStyles, Palette } from '../../../shared/theme';

export function FirstLaunchOnboardingModal({
  visible,
  onComplete,
}: {
  visible: boolean;
  onComplete: () => void;
}) {
  const styles = useStyles();
  if (!visible) return null;
  return (
    <Modal
      visible
      onRequestClose={onComplete}
      supportedOrientations={['landscape', 'landscape-left', 'landscape-right']}
    >
      <SafeAreaProvider>
        <SafeAreaView style={styles.root}>
          <ScrollView contentContainerStyle={styles.page}>
            <Text accessibilityRole="header" style={styles.title}>
              コーヒーの時間を、映像に。
            </Text>
            <Text style={styles.body}>
              器具を横から撮影すると、豆や抽出の情報を記録します。あとから修正できます。
            </Text>
            <View style={styles.row}>
              {['左にミル', '中央にドリッパー', '右に豆袋'].map(label => (
                <Text key={label} style={styles.item}>
                  {label}
                </Text>
              ))}
            </View>
            <Text style={styles.body}>
              撮影にはカメラを使います。音声録音は撮影設定で選べます。
            </Text>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel="カメラを開く"
              onPress={onComplete}
              style={styles.action}
            >
              <Text style={styles.label}>カメラを開く</Text>
            </TouchableOpacity>
          </ScrollView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
const makeStyles = (colors: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.surface0 },
  page: {
    flexGrow: 1,
    justifyContent: 'center',
    alignSelf: 'center',
    maxWidth: 670,
    padding: 16,
    gap: 14,
  },
  title: {
    color: colors.ivory,
    fontWeight: '800',
    fontSize: 24,
    letterSpacing: 1.2,
  },
  body: { fontSize: 17, color: colors.beige },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  item: {
    padding: 10,
    backgroundColor: colors.surface2,
    borderRadius: 10,
    color: colors.ivory,
    fontSize: 16,
    fontWeight: '800',
  },
  action: {
    backgroundColor: colors.cobalt,
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    padding: 8,
  },
  label: { fontSize: 17, color: 'white', fontWeight: '800' },
});

const useStyles = createThemedStyles(makeStyles);
