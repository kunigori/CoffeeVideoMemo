import React, { useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { BrewSession } from '../../../domain/brewSession';
import { createThemedStyles, Palette } from '../../../shared/theme';

export function DeveloperSessionDiagnostics({
  sessions,
  onReanalyze,
}: {
  sessions: readonly BrewSession[];
  onReanalyze?: (session: BrewSession) => Promise<void>;
}): React.JSX.Element | null {
  const styles = useStyles();
  const [selectedId, select] = useState<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    sessionId: string;
    message: string;
  } | null>(null);
  const running = useRef(false);
  const index = Math.max(
    0,
    sessions.findIndex(item => item.sessionId === selectedId),
  );
  const session = sessions[index];
  if (!session) {
    return null;
  }

  const run = async () => {
    if (!onReanalyze || running.current) {
      return;
    }
    running.current = true;
    setRunningId(session.sessionId);
    setFailure(null);
    try {
      await onReanalyze(session);
    } catch (error) {
      setFailure({
        sessionId: session.sessionId,
        message:
          error instanceof Error ? error.message : '再解析に失敗しました。',
      });
    } finally {
      running.current = false;
      setRunningId(null);
    }
  };

  const meta = session.analysisMeta;
  const saved = session.persistenceState;
  return (
    <View style={styles.root}>
      <Text style={styles.title}>セッションの解析・保存診断</Text>
      <Text style={styles.body}>
        {session.beans.displaySummary}　{index + 1}/{sessions.length}
      </Text>
      <Text style={styles.body}>{session.sessionId}</Text>
      {session.beanSnapshot?.rawOcrLines.length ? (
        <Text style={styles.body}>OCR原文　{session.beanSnapshot.rawOcrLines.join(' / ')}</Text>
      ) : null}
      {sessions.length > 1 ? (
        <View style={styles.row}>
          <TouchableOpacity
            accessibilityRole="button"
            disabled={index === 0}
            onPress={() => select(sessions[index - 1].sessionId)}>
            <Text style={[styles.link, index === 0 && styles.disabled]}>
              前の記録
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            disabled={index + 1 >= sessions.length}
            onPress={() => select(sessions[index + 1].sessionId)}>
            <Text
              style={[
                styles.link,
                index + 1 >= sessions.length && styles.disabled,
              ]}>
              次の記録
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}
      <Text style={styles.body}>
        解析　{meta?.status ?? 'idle'}
        {meta?.analysisVersion ? ` (${meta.analysisVersion})` : ''}
      </Text>
      <Text style={styles.body}>
        保存　動画 {saved?.video ?? 'unknown'} / JSON{' '}
        {saved?.metadata ?? 'unknown'} / BLE {saved?.telemetry ?? 'unknown'} /
        観測 {saved?.observations ?? 'unknown'}
      </Text>
      {meta?.completeness.missingComponents.length ? (
        <Text style={styles.body}>
          未取得・未配置　{meta.completeness.missingComponents.join(', ')}
        </Text>
      ) : null}
      {meta?.errorMessage || failure?.sessionId === session.sessionId ? (
        <Text accessibilityRole="alert" style={styles.body}>
          {failure?.sessionId === session.sessionId
            ? failure.message
            : meta?.errorMessage}
        </Text>
      ) : null}
      {onReanalyze ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="オンデバイス再解析を実行"
          disabled={runningId !== null}
          onPress={run}>
          <Text style={[styles.link, runningId !== null && styles.disabled]}>
            {runningId === session.sessionId ? '再解析中…' : '再解析を実行'}
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const makeStyles = (APP_THEME: Palette) => StyleSheet.create({
  root: {
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 12,
    gap: 6,
  },
  title: { color: APP_THEME.ivory, fontSize: 16, fontWeight: '700' },
  body: { color: APP_THEME.beige, fontSize: 14 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  link: { color: APP_THEME.acidLime, fontSize: 16, paddingVertical: 8 },
  disabled: { color: APP_THEME.textMuted },
});

const useStyles = createThemedStyles(makeStyles);
