import React from 'react';
import { Alert, Text } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import Video from 'react-native-video';
import {SafeAreaView} from 'react-native-safe-area-context';
import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import {
  BrewSession,
  createBrewSessionFromCapture,
  updateSessionBeanSnapshotDetails,
} from '../src/domain/brewSession';
import { COMMUNITY_PUBLIC_SESSIONS } from '../src/domain/communityBrewSamples';
import { AppShell } from '../src/app/AppShell';
import {
  formatActualCameraFormatBadge,
  PLACEMENT_GUIDE_ZONES,
} from '../src/features/camera/constants';
import { PlacementGuideOverlay } from '../src/features/camera/components/PlacementGuideOverlay';
import { CameraScreen } from '../src/features/camera/screens/CameraScreen';
import { LibraryScreen } from '../src/features/library/screens/LibraryScreen';
import { MapScreen } from '../src/features/map/screens/MapScreen';
import { SettingsScreen } from '../src/features/settings/screens/SettingsScreen';
import {
  applyScreenOrientationPolicy,
  resolveOrientationPolicyForTab,
  setOrientationAdapter,
} from '../src/platform/orientationService';
import {
  createMemoryAppSettingsAdapter,
  loadAppSettings,
  saveAppSettings,
  setAppSettingsStorageAdapter,
} from '../src/repositories/appSettingsRepository';
import {
  createMemoryBrewSessionStorageAdapter,
  setBrewSessionStorageAdapter,
} from '../src/repositories/brewSessionRepository';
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
    const base = updateSessionBeanSnapshotDetails(buildSampleSession(), {lotNumber: 'existing-lot'});
    const sessionWithExport: BrewSession = {
      ...base,
      video: {
        ...base.video,
        exportedPath: 'file:///Documents/BrewSessions/brew_integration_001/export.mp4',
      },
    };
    const second = buildSampleSession({
      sessionId: 'brew_integration_002',
      beans: {...base.beans, displaySummary: '別の抽出セッション'},
      video: {...base.video, localPath: '/tmp/second.mp4'},
    });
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
          sessions={[sessionWithExport, second]}
          initialSubMode="media"
          onUpdateSession={onUpdate}
          onDeleteSession={onDelete}
        />,
      );
    });

    const mediaText = collectText(renderer);
    expect(mediaText).toContain('−5s');
    expect(mediaText).toContain('＋5s');
    expect(renderer.root.findByType(SafeAreaView).props.edges).toEqual(['top', 'bottom']);
    const upper = renderer.root.findByProps({testID: 'media-video-half'});
    const lower = renderer.root.findAllByProps({testID: 'media-extraction-half'})[0];
    expect(upper.props.style.flexBasis).toBe(0);
    expect(lower.props.style).toEqual(upper.props.style);
    expect(upper.findByType(Video)).toBeDefined();
    expect(upper.findAllByProps({testID: 'session-carousel'}).length).toBeGreaterThan(0);
    const carouselChoice = (summary: string) => upper.findAll(node =>
      node.props.accessibilityRole === 'button' &&
      typeof node.props.accessibilityLabel === 'string' &&
      node.props.accessibilityLabel.endsWith(summary),
    )[0];
    await ReactTestRenderer.act(async () => {
      carouselChoice(second.beans.displaySummary).props.onPress();
    });
    expect(renderer.root.findByType(Video).props.source.uri).toBe('file:///tmp/second.mp4');
    expect(lower.findAllByType(Text).some(node => node.props.children === second.beans.displaySummary)).toBe(true);
    await ReactTestRenderer.act(async () => {
      carouselChoice(base.beans.displaySummary).props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      renderer.root.findByProps({accessibilityLabel: '再生オプション・書き出し'}).props.onPress();
    });
    expect(collectText(renderer)).toContain('写真へ保存');
    expect(collectText(renderer)).toContain('共有');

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
    expect(recordText).toContain('取得した情報');
    expect(recordText).toContain('入力・修正');
    expect(recordText).not.toContain('ON-DEVICE ANALYSIS');
    expect(recordText).not.toContain('実測 29.9fps');
    expect(recordText).not.toContain('レシピ・器具を保存');
    await ReactTestRenderer.act(async () => {
      renderer.root.findByProps({accessibilityLabel: '豆情報'}).props.onPress();
      renderer.root.findByProps({accessibilityLabel: '抽出の詳細'}).props.onPress();
    });
    expect(collectText(renderer)).toContain('実測 29.9fps');
    expect(collectText(renderer)).toContain('カタログ外の豆を自由入力');
    expect(collectText(renderer)).toContain('焙煎日・購入日を保存');
    expect(collectText(renderer)).not.toContain('ロット');
    await ReactTestRenderer.act(async () => {
      await renderer.root.findByProps({accessibilityLabel: '焙煎日・購入日を保存'}).props.onPress();
    });
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({
      beanSnapshot: expect.objectContaining({
        lotNumber: expect.objectContaining({value: 'existing-lot'}),
      }),
    }));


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

  it('SettingsScreen: ユーザー設定と開発者モードが分離され、展開後に診断ログ表示・クリアが動作する', async () => {
    logDiagnostic({
      category: 'ble',
      level: 'warn',
      code: 'ble/powered-off',
      message: 'BluetoothがOFFです。',
    });
    const onToggleWifi = jest.fn();
    const onReanalyzeSession = jest.fn().mockResolvedValue(undefined);
    let renderer!: ReactTestRenderer.ReactTestRenderer;

    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <SettingsScreen
          activeNavTab="settings"
          onSelectNavTab={jest.fn()}
          cameraStatus={{
            formatLabel: '3840x2160 @ 30fps固定',
            aeLockState: 'locked',
            scaleConnectionState: 'connected',
            scaleDiagnosticMessage: 'TES017 接続完了',
            equipmentModelReadiness: 'TFLite学習モデル待機中',
          }}
          storageBackend="memory-test"
          ownSessions={[buildSampleSession()]}
          wifiOnlyAutoUpload={true}
          onToggleWifiOnlyAutoUpload={onToggleWifi}
          onOpenSessionDetail={jest.fn()}
          onReanalyzeSession={onReanalyzeSession}
        />,
      );
    });

    // 初期状態では開発者モードは折りたたまれている
    const collapsedText = collectText(renderer);
    expect(collapsedText).toContain('開発者モード（診断・詳細）');
    expect(collapsedText).not.toContain('ble/powered-off');
    expect(collapsedText).not.toContain('セッションの解析・保存診断');

    // 開発者モードを展開
    const devToggle = renderer.root.findByProps({
      accessibilityLabel: '開発者モードを展開または折りたたむ',
    });
    await ReactTestRenderer.act(async () => {
      devToggle.props.onPress();
    });

    const text = collectText(renderer);
    expect(text).toContain('ble/powered-off');
    expect(text).toContain('空きストレージ');
    expect(text).toContain('セッションの解析・保存診断');
    await ReactTestRenderer.act(async () => {
      await renderer.root.findByProps({accessibilityLabel: 'オンデバイス再解析を実行'}).props.onPress();
    });
    expect(onReanalyzeSession).toHaveBeenCalledWith(expect.objectContaining({sessionId: 'brew_integration_001'}));

    // ログクリア押下
    const clearBtn = renderer.root.findByProps({
      accessibilityLabel: '診断ログをクリア',
    });
    await ReactTestRenderer.act(async () => {
      clearBtn.props.onPress();
    });
    expect(collectText(renderer)).toContain('診断イベントはまだ記録されていません');

    await ReactTestRenderer.act(async () => {
      renderer.unmount();
    });
  });

  it('[Phase C] CameraScreen にダミー表示（AUDIO MONITOR / 偽豆名 / 偽重量 / FLICKER / SHOT番号）が一切存在せず、解像度表記が正直である', async () => {
    expect(formatActualCameraFormatBadge(3840, 2160)).toBe('4K 30');
    expect(formatActualCameraFormatBadge(1920, 1080)).toBe('1080p 30');
    expect(formatActualCameraFormatBadge(undefined, undefined)).toBe('30fps');

    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <CameraScreen
          appSettings={{
            schemaVersion: '1.0.0',
            captureMode: 'full-process',
            showPlacementGuide: true,
            audioRecordingEnabled: true,
            aeLockBeforeRecording: true,
            preferredExposureEv: 0,
            preferredZoom: 1,
            autoPrepScanEnabled: false,
            wifiOnlyAutoUpload: true,
            onboardingCompleted: true,
            targetDoseGrams: null,
            targetWaterGrams: null,
            targetWaterTempC: null,
            updatedAtIso: null,
          }}
        />,
      );
    });

    const text = collectText(renderer);
    expect(text).not.toContain('AUDIO MONITOR');
    expect(text).not.toContain('−18 dB');
    expect(text).not.toContain('Ethiopia Guji');
    expect(text).not.toContain('046.2 g');
    expect(text).not.toContain('SHOT 001');
    expect(text).not.toContain('TFLite / OCR READY');
    expect(text).not.toContain('FLICKER');

    await ReactTestRenderer.act(async () => {
      renderer.unmount();
    });
  });

  it('[Phase C] PlacementGuideOverlay は録画中に自動非表示となり、待機時は PLACEMENT_GUIDE_ZONES 単一座標を使用する', async () => {
    expect(PLACEMENT_GUIDE_ZONES).toHaveLength(3);

    let idleRenderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      idleRenderer = ReactTestRenderer.create(
        <PlacementGuideOverlay
          visible={true}
          captureMode="full-process"
          isRecording={false}
          millStatus="recognized"
          dripperStatus="detecting"
          beansStatus="unrecognized"
        />,
      );
    });
    expect(collectText(idleRenderer)).toContain('MILL');
    expect(collectText(idleRenderer)).toContain('✓');
    await ReactTestRenderer.act(async () => {
      idleRenderer.unmount();
    });

    // 録画中は null を返しビューファインダーを完全に解放する
    let recRenderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      recRenderer = ReactTestRenderer.create(
        <PlacementGuideOverlay
          visible={true}
          captureMode="full-process"
          isRecording={true}
        />,
      );
    });
    expect(recRenderer.toJSON()).toBeNull();
    await ReactTestRenderer.act(async () => {
      recRenderer.unmount();
    });
  });

  it('[Phase C / Case 14] 画面方向ポリシーと AppShell の設定永続化（初回オンボーディング完了→再マウント復元）が正しく動作する', async () => {
    const appliedPolicies: string[] = [];
    setOrientationAdapter({
      setOrientationPolicy: jest.fn(async policy => {
        appliedPolicies.push(policy);
        return true;
      }),
    });
    expect(resolveOrientationPolicyForTab('camera')).toBe('landscape');
    expect(
      resolveOrientationPolicyForTab('library', { allowMediaLandscape: true }),
    ).toBe('all-but-upside-down');
    expect(
      resolveOrientationPolicyForTab('library', { allowMediaLandscape: false }),
    ).toBe('portrait');
    expect(resolveOrientationPolicyForTab('map')).toBe('portrait');
    expect(resolveOrientationPolicyForTab('settings')).toBe('portrait');
    await applyScreenOrientationPolicy('landscape');
    expect(appliedPolicies).toContain('landscape');

    const memSettings = createMemoryAppSettingsAdapter();
    setAppSettingsStorageAdapter(memSettings);
    setBrewSessionStorageAdapter(createMemoryBrewSessionStorageAdapter());

    // 初回起動: オンボーディングが表示され、完了タップで永続化される
    let shell1!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      shell1 = ReactTestRenderer.create(<AppShell />);
    });
    expect(collectText(shell1)).toContain('撮影を始める');

    const startBtn = shell1.root.findByProps({
      accessibilityLabel: 'ガイドを閉じて撮影を始める',
    });
    await ReactTestRenderer.act(async () => {
      startBtn.props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      shell1.unmount();
    });

    const saved = await loadAppSettings();
    expect(saved.onboardingCompleted).toBe(true);

    // 再起動（再マウント）: オンボーディングは表示されず即カメラ画面へ（Camera First）
    await saveAppSettings({ showPlacementGuide: false }, saved);
    let shell2!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      shell2 = ReactTestRenderer.create(<AppShell />);
    });
    expect(collectText(shell2)).not.toContain('撮影を始める');
    await ReactTestRenderer.act(async () => {
      shell2.unmount();
    });

    setOrientationAdapter(null);
    setAppSettingsStorageAdapter(null);
    setBrewSessionStorageAdapter(null);
  });
});
