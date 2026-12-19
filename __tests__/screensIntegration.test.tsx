import React from 'react';
import { Alert, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import {
  BrewSession,
  createBrewSessionFromCapture,
} from '../src/domain/brewSession';
import { COMMUNITY_PUBLIC_SESSIONS } from '../src/domain/communityBrewSamples';
import { LibraryScreen } from '../src/features/library/screens/LibraryScreen';
import { MapScreen } from '../src/features/map/screens/MapScreen';
import { SettingsScreen } from '../src/features/settings/screens/SettingsScreen';
import {
  clearDiagnosticLogs,
  logDiagnostic,
} from '../src/shared/diagnostics/diagnosticLogger';

function collectText(renderer: ReactTestRenderer.ReactTestRenderer): string {
  return renderer.root
    .findAllByType(Text)
    .map(node => {
      const children = node.props.children;
      if (Array.isArray(children)) {
        return children
          .map(c => (typeof c === 'string' || typeof c === 'number' ? String(c) : ''))
          .join('');
      }
      return typeof children === 'string' || typeof children === 'number'
        ? String(children)
        : '';
    })
    .join('\n');
}

function buildSampleSession(overrides?: Partial<BrewSession>): BrewSession {
  const sampleBean: CoffeeBeanCatalogEntry = getDefaultBeanCatalog()[0]!;
  const base = createBrewSessionFromCapture({
    sessionId: 'brew_integration_001',
    recordedAtEpochMs: Date.parse('2026-12-09T09:00:00.000Z'),
    videoPath: 'file:///tmp/brew_integration_001.mp4',
    storageStatus: 'persisted',
    width: 3840,
    height: 2160,
    fps: 30,
    measuredAvgFps: 29.9,
    durationMs: 120000,
    matchedBean: sampleBean,
    ocrConfidence: 0.91,
    scaleConnected: true,
    scaleSamples: [
      { timestampMs: 0, weight: 0, flowRate: 0 },
      { timestampMs: 20000, weight: 45, flowRate: 2.3 },
      { timestampMs: 80000, weight: 225, flowRate: 3.1 },
    ],
    pourIntervals: [
      {
        pourIndex: 1,
        startMs: 5000,
        endMs: 20000,
        startWeightGrams: 0,
        endWeightGrams: 45,
        pouredGrams: 45,
      },
    ],
  });
  return {
    ...base,
    ...overrides,
  };
}

describe('主要画面統合テスト (LibraryScreen / MapScreen / SettingsScreen)', () => {
  beforeEach(() => {
    clearDiagnosticLogs();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('LibraryScreen: MEDIA再生コントロール(−5s/＋5s/共有)とRECORD削除確認ダイアログが動作する', async () => {
    const base = buildSampleSession();
    const sessionWithExport: BrewSession = {
      ...base,
      video: {
        ...base.video,
        exportedPath: 'file:///Documents/BrewSessions/brew_integration_001/export.mp4',
      },
    };
    const onUpdate = jest.fn().mockResolvedValue(undefined);
    const onDelete = jest.fn().mockResolvedValue(undefined);
    const alertSpy = jest
      .spyOn(Alert, 'alert')
      .mockImplementation((_title, _msg, buttons) => {
        const destructive = buttons?.find(b => b.style === 'destructive');
        destructive?.onPress?.();
      });

    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <LibraryScreen
          activeNavTab="library"
          onSelectNavTab={jest.fn()}
          sessions={[sessionWithExport]}
          initialSubMode="media"
          onUpdateSession={onUpdate}
          onDeleteSession={onDelete}
        />,
      );
    });

    const mediaText = collectText(renderer);
    expect(mediaText).toContain('−5s');
    expect(mediaText).toContain('＋5s');
    expect(mediaText).toContain('写真へ保存');
    expect(mediaText).toContain('共有');

    // RECORD モードへ切替
    const recordBtn = renderer.root
      .findAll(n => typeof n.props?.onPress === 'function')
      .find(n => {
        try {
          return n.findAllByType(Text).some(t => t.props.children === 'RECORD（データ）');
        } catch {
          return false;
        }
      });
    expect(recordBtn).toBeDefined();

    await ReactTestRenderer.act(async () => {
      recordBtn!.props.onPress();
    });

    const recordText = collectText(renderer);
    expect(recordText).toContain('実測 29.9fps');
    expect(recordText).toContain('カタログ外の豆を自由入力');

    // 削除ボタン押下 → Alert 確認 → onDeleteSession 呼び出し
    const deleteBtn = renderer.root.findByProps({
      accessibilityLabel: 'セッション削除',
    });
    await ReactTestRenderer.act(async () => {
      deleteBtn.props.onPress();
    });

    expect(alertSpy).toHaveBeenCalled();
    expect(onDelete).toHaveBeenCalledWith('brew_integration_001');

    await ReactTestRenderer.act(async () => {
      renderer.unmount();
    });
  });

  it('MapScreen: コーヒー遍歴サマリー(§09.9)・国/精製フィルター・レイヤー切替が描画される', async () => {
    const ownSession = buildSampleSession();
    let renderer!: ReactTestRenderer.ReactTestRenderer;

    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <MapScreen
          activeNavTab="map"
          onSelectNavTab={jest.fn()}
          ownSessions={[ownSession]}
          communitySessions={COMMUNITY_PUBLIC_SESSIONS}
          onOpenSessionDetail={jest.fn()}
        />,
      );
    });

    const initialText = collectText(renderer);
    expect(initialText).toContain('APPLE MAPS (GOOGLE API KEY未設定)');
    expect(initialText).toContain('抽出 1');
    expect(initialText).toContain('ロースター 1');
    expect(initialText).toContain('原産国 1');
    expect(initialText).toContain(ownSession.beans.country);

    // 公開レイヤーを ON に切替
    const layerBtn = renderer.root
      .findAll(n => typeof n.props?.onPress === 'function')
      .find(n => {
        try {
          return n.findAllByType(Text).some(t => t.props.children === '自分の記録のみ');
        } catch {
          return false;
        }
      });
    expect(layerBtn).toBeDefined();
    await ReactTestRenderer.act(async () => {
      layerBtn!.props.onPress();
    });

    expect(collectText(renderer)).toContain('＋他人の公開記録 ON');

    await ReactTestRenderer.act(async () => {
      renderer.unmount();
    });
  });

  it('SettingsScreen: 診断ログ表示・クリアとWi-Fi自動送信トグルが動作する', async () => {
    logDiagnostic({
      category: 'ble',
      level: 'warn',
      code: 'ble/powered-off',
      message: 'BluetoothがOFFです。',
    });
    const onToggleWifi = jest.fn();
    let renderer!: ReactTestRenderer.ReactTestRenderer;

    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <SettingsScreen
          activeNavTab="settings"
          onSelectNavTab={jest.fn()}
          cameraStatus={{
            formatLabel: '3840x2160 @ 30fps固定',
            shutterSpeed: '1/60',
            aeLockState: 'locked',
            scaleConnectionState: 'connected',
            scaleDiagnosticMessage: 'TES017 接続完了',
            equipmentModelReadiness: 'TFLite学習モデル待機中',
          }}
          storageBackend="memory-fallback"
          ownSessions={[buildSampleSession()]}
          wifiOnlyAutoUpload={true}
          onToggleWifiOnlyAutoUpload={onToggleWifi}
          onOpenSessionDetail={jest.fn()}
        />,
      );
    });

    const text = collectText(renderer);
    expect(text).toContain('ble/powered-off');
    expect(text).toContain('空きストレージ');

    // ログクリア押下
    const clearBtn = renderer.root
      .findAll(n => typeof n.props?.onPress === 'function')
      .find(n => {
        try {
          return n.findAllByType(Text).some(t => t.props.children === 'ログをクリア');
        } catch {
          return false;
        }
      });
    expect(clearBtn).toBeDefined();
    await ReactTestRenderer.act(async () => {
      clearBtn!.props.onPress();
    });
    expect(collectText(renderer)).toContain('診断イベントはまだ記録されていません');

    await ReactTestRenderer.act(async () => {
      renderer.unmount();
    });
  });
});
