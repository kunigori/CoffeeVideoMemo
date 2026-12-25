import React from 'react';
import { Camera } from 'react-native-vision-camera';
import { TopStatusHud } from '../src/features/camera/components/TopStatusHud';
import { APP_THEME, LIGHT_THEME } from '../src/shared/theme';
import { Alert, StyleSheet, Text, TextInput } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import Video from 'react-native-video';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import {
  BrewSession,
  createBrewSessionFromCapture,
  addProcessEventByUser,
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
          .map(c =>
            typeof c === 'string' || typeof c === 'number' ? String(c) : '',
          )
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

  it('初回は操作後にカメラだけを許可し、マイクは要求しない', async () => {
    const cam = jest
      .spyOn(Camera, 'getCameraPermissionStatus')
      .mockReturnValue('not-determined');
    const mic = jest
      .spyOn(Camera, 'getMicrophonePermissionStatus')
      .mockReturnValue('not-determined');
    const request = jest
      .spyOn(Camera, 'requestCameraPermission')
      .mockResolvedValue('granted');
    const audio = jest
      .spyOn(Camera, 'requestMicrophonePermission')
      .mockResolvedValue('granted');
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    try {
      await ReactTestRenderer.act(async () => {
        renderer = ReactTestRenderer.create(<CameraScreen />);
      });
      expect(request).not.toHaveBeenCalled();
      await ReactTestRenderer.act(async () => {
        renderer.root
          .findByProps({ accessibilityLabel: 'カメラを開く' })
          .props.onPress();
      });
      expect(request).toHaveBeenCalledTimes(1);
      expect(audio).not.toHaveBeenCalled();
    } finally {
      await ReactTestRenderer.act(async () => renderer.unmount());
      cam.mockRestore();
      mic.mockRestore();
      request.mockRestore();
      audio.mockRestore();
    }
  });

  it('重量は表示専用で、ゼロ操作と接続ボタンが独立する', async () => {
    const tare = jest.fn();
    const connect = jest.fn();
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    const hud = (live: boolean) => (
      <TopStatusHud
        isRecording={false}
        elapsedMs={0}
        aeLockState="unlocked"
        scaleConnectionState="connected"
        onTare={tare}
        onPressScaleBadge={connect}
        scaleSnapshot={
          live
            ? {
                weightGrams: 123.4,
                flowRateGramsPerSec: 2.1,
                isStable: true,
                batteryPercent: null,
                autoPourPhase: 'idle',
                autoPourIndex: 0,
              }
            : undefined
        }
      />
    );
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(hud(true));
    });
    const metric = renderer.root
      .findAllByType(Text)
      .find(t => t.props.children.includes('123.4'));
    expect(metric).toBeDefined();
    expect(metric?.props.onPress).toBeUndefined();
    const zero = renderer.root.findAll(
      n =>
        n.props.accessibilityRole === 'button' &&
        n.findAllByType(Text).some(t => t.props.children === 'ゼロにする'),
    )[0];
    zero.props.onPress();
    expect(tare).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
    await ReactTestRenderer.act(async () => renderer.update(hud(false)));
    expect(collectText(renderer)).not.toContain('ゼロにする');
    expect(collectText(renderer)).toContain('受信停止');
    await ReactTestRenderer.act(async () => renderer.unmount());
  });

  it('未保存のメモは別の記録と混ざらずタブ復帰後も残る。公開操作は表示しない', async () => {
    const memory = new Map();
    const first = buildSampleSession();
    const second = buildSampleSession({ sessionId: 'second' });
    const save = jest.fn().mockResolvedValue(undefined);
    const screen = (s: BrewSession) => (
      <LibraryScreen
        memory={memory}
        activeNavTab="library"
        sessions={[s]}
        initialSubMode="record"
        onUpdateSession={save}
        onSelectNavTab={jest.fn()}
      />
    );
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    const open = async (s: BrewSession) => {
      await ReactTestRenderer.act(async () => {
        renderer = ReactTestRenderer.create(screen(s));
      });
      await ReactTestRenderer.act(async () =>
        renderer.root
          .findByProps({ accessibilityLabel: 'メモを編集' })
          .props.onPress(),
      );
      expect(collectText(renderer)).not.toContain('公開設定');
      return renderer.root.findAllByType(TextInput)[0];
    };
    const field = await open(first);
    await ReactTestRenderer.act(async () =>
      field.props.onChangeText('カカオの余韻'),
    );
    await ReactTestRenderer.act(async () => renderer.unmount());
    expect((await open(second)).props.value).not.toBe('カカオの余韻');
    await ReactTestRenderer.act(async () => renderer.unmount());
    expect((await open(first)).props.value).toBe('カカオの余韻');
    expect(save).not.toHaveBeenCalled();
    await ReactTestRenderer.act(async () =>
      renderer.root
        .findByProps({ accessibilityLabel: 'メモを保存' })
        .props.onPress(),
    );
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: first.sessionId,
        memo: expect.objectContaining({ tastingNotes: 'カカオの余韻' }),
        publication: first.publication,
      }),
    );
    await ReactTestRenderer.act(async () => renderer.unmount());
  });

  it('注湯記録の閲覧と編集を分離し、未保存確認・投の削除確認・ミリ秒精度を維持する', async () => {
    const session = buildSampleSession({
      pourEvents: [
        {
          pourIndex: 1,
          label: 'POUR 1',
          startMs: 5123,
          endMs: 20789,
          pouredGrams: 45,
        },
      ],
    });
    const save = jest.fn().mockResolvedValue(undefined);
    const alerts = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <LibraryScreen
          activeNavTab="library"
          sessions={[session]}
          initialSubMode="record"
          onUpdateSession={save}
          onSelectNavTab={jest.fn()}
        />,
      );
    });
    const field = (accessibilityLabel: string) =>
      renderer.root.findByProps({ accessibilityLabel });
    const tap = (label: string) =>
      ReactTestRenderer.act(async () => {
        await field(label).props.onPress();
      });
    const confirm = () =>
      ReactTestRenderer.act(async () => {
        await alerts.mock.calls
          .at(-1)?.[2]
          ?.find(button => button.style === 'destructive')
          ?.onPress?.();
      });
    expect(collectText(renderer)).toContain('00:05');
    expect(collectText(renderer)).not.toContain('POUR 1');
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    await tap('注湯記録を編集');
    expect(field('1投目の開始秒').props.value).toBe('5.123');
    await tap('1投目を削除');
    expect(alerts.mock.calls[0]?.[0]).toContain('削除');
    expect(save).not.toHaveBeenCalled();
    await confirm();
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    await tap('キャンセル');
    expect(alerts.mock.calls[1]?.[0]).toContain('未保存');
    await confirm();
    expect(save).not.toHaveBeenCalled();
    await tap('注湯記録を編集');
    await ReactTestRenderer.act(async () =>
      field('1投目の注湯量').props.onChangeText('46.5'),
    );
    await tap('注湯記録の変更を保存');
    expect(save.mock.calls[0][0].pourEvents[0]).toMatchObject({
      startMs: 5123,
      endMs: 20789,
      pouredGrams: 46.5,
    });
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    await tap('再生位置を5秒進める');
    await tap('現在位置から映像を見る');
    expect(field('再生位置シークバー').props.accessibilityValue.now).toBe(
      session.timing.brewStartOffsetMs + 5000,
    );
    await ReactTestRenderer.act(async () => renderer.unmount());
  });

  it('工程の日本語表示、行からのシーク、編集時の保存失敗・再試行と削除確認', async () => {
    const session = addProcessEventByUser(buildSampleSession(), {
      eventType: 'tare',
      startMs: 1234,
      endMs: 2567,
      deltaWeightGrams: null,
    });
    const save = jest
      .fn()
      .mockRejectedValueOnce(new Error('full'))
      .mockResolvedValue(undefined);
    const alerts = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      renderer = ReactTestRenderer.create(
        <LibraryScreen
          activeNavTab="library"
          sessions={[session]}
          initialSubMode="record"
          onUpdateSession={save}
          onSelectNavTab={jest.fn()}
        />,
      );
    });
    const field = (accessibilityLabel: string) =>
      renderer.root.findByProps({ accessibilityLabel });
    const tap = (label: string) =>
      ReactTestRenderer.act(async () => {
        await field(label).props.onPress();
      });
    await tap('抽出工程');
    expect(collectText(renderer)).toContain('ゼロ点設定');
    expect(collectText(renderer)).not.toMatch(
      /Tare|user_entered|measured|estimated/,
    );
    expect(
      renderer.root.findAllByProps({ accessibilityLabel: 'ゼロ点設定を削除' }),
    ).toHaveLength(0);
    await tap('抽出工程を編集');
    await tap('ゼロ点設定を編集');
    expect(field('工程の開始秒').props.value).toBe('1.234');
    await ReactTestRenderer.act(async () =>
      field('工程の開始秒').props.onChangeText('1.567'),
    );
    await tap('編集した工程イベントを保存');
    expect(alerts.mock.calls[0]?.[0]).toBe('保存できません');
    expect(field('工程の開始秒').props.value).toBe('1.567');
    await tap('編集した工程イベントを保存');
    expect(save.mock.calls[1][0].processEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: 'tare',
          startMs: 1567,
          endMs: 2567,
        }),
      ]),
    );
    await tap('抽出工程を編集');
    await tap('ゼロ点設定を削除');
    expect(save).toHaveBeenCalledTimes(2);
    await ReactTestRenderer.act(async () => {
      await alerts.mock.calls[1]?.[2]
        ?.find(button => button.style === 'destructive')
        ?.onPress?.();
    });
    expect(save.mock.calls[2][0].processEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventType: 'tare', deletedByUser: true }),
      ]),
    );
    const jump = renderer.root
      .findAllByProps({ accessibilityHint: 'この工程から映像を見る' })
      .find(node =>
        node.findAllByType(Text).some(t => t.props.children === 'ゼロ点設定'),
      );
    await ReactTestRenderer.act(async () => jump!.props.onPress());
    expect(field('再生位置シークバー').props.accessibilityValue.now).toBe(1234);
    await ReactTestRenderer.act(async () => renderer.unmount());
  });

  it('LibraryScreen: MEDIA再生コントロール(−5s/＋5s/共有)とRECORD削除確認ダイアログが動作する', async () => {
    const base = updateSessionBeanSnapshotDetails(buildSampleSession(), {
      lotNumber: 'existing-lot',
    });
    const sessionWithExport: BrewSession = {
      ...base,
      video: {
        ...base.video,
        exportedPath:
          'file:///Documents/BrewSessions/brew_integration_001/export.mp4',
      },
    };
    const second = buildSampleSession({
      sessionId: 'brew_integration_002',
      beans: { ...base.beans, displaySummary: '別の抽出セッション' },
      video: { ...base.video, localPath: '/tmp/second.mp4' },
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
    const bar = () =>
      renderer.root.findAllByProps({
        accessibilityLabel: '再生位置シークバー',
      })[0];
    await ReactTestRenderer.act(async () =>
      bar().props.onLayout({ nativeEvent: { layout: { width: 100 } } }),
    );
    await ReactTestRenderer.act(async () =>
      bar().props.onResponderMove({ nativeEvent: { locationX: 50 } }),
    );
    const { now, max } = bar().props.accessibilityValue;
    expect(now).toBe(Math.round(max / 2));
    await ReactTestRenderer.act(async () =>
      bar().props.onAccessibilityAction({
        nativeEvent: { actionName: 'increment' },
      }),
    );
    expect(bar().props.accessibilityValue.now).toBe(Math.min(max, now + 5000));
    expect(mediaText).toContain('−5s');
    expect(mediaText).toContain('＋5s');
    expect(renderer.root.findByType(SafeAreaView).props.edges).toEqual([
      'top',
      'bottom',
    ]);
    const upper = renderer.root.findByProps({ testID: 'media-video-half' });
    const lower = renderer.root.findAllByProps({
      testID: 'media-extraction-half',
    })[0];
    expect(upper.props.style.flexBasis).toBe(0);
    expect(lower.props.style).toEqual(upper.props.style);
    expect(upper.findByType(Video)).toBeDefined();
    expect(
      upper.findAllByProps({ testID: 'session-carousel' }).length,
    ).toBeGreaterThan(0);
    const carouselChoice = (summary: string) =>
      upper.findAll(
        node =>
          node.props.accessibilityRole === 'button' &&
          typeof node.props.accessibilityLabel === 'string' &&
          node.props.accessibilityLabel.endsWith(summary),
      )[0];
    await ReactTestRenderer.act(async () => {
      carouselChoice(second.beans.displaySummary).props.onPress();
    });
    expect(renderer.root.findByType(Video).props.source.uri).toBe(
      'file:///tmp/second.mp4',
    );
    expect(
      carouselChoice(second.beans.displaySummary).props.accessibilityState
        .selected,
    ).toBe(true);
    expect(
      lower
        .findAllByType(Text)
        .some(node => node.props.children === second.beans.displaySummary),
    ).toBe(false);
    expect(
      collectText(renderer).split(second.beans.displaySummary),
    ).toHaveLength(2);
    await ReactTestRenderer.act(async () => {
      carouselChoice(base.beans.displaySummary).props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      renderer.root
        .findByProps({ accessibilityLabel: '再生オプション・書き出し' })
        .props.onPress();
    });
    expect(collectText(renderer)).toContain('写真へ保存');
    expect(collectText(renderer)).toContain('共有');

    // RECORD モードへ切替
    const recordBtn = renderer.root
      .findAll(n => typeof n.props?.onPress === 'function')
      .find(n => {
        try {
          return n
            .findAllByType(Text)
            .some(t => t.props.children === '抽出記録');
        } catch {
          return false;
        }
      });
    expect(recordBtn).toBeDefined();

    await ReactTestRenderer.act(async () => {
      recordBtn!.props.onPress();
    });

    const recordText = collectText(renderer);
    expect(recordText).toContain('抽出サマリー');
    expect(recordText).toContain('注湯記録');
    expect(recordText).toContain('抽出グラフ');
    expect(recordText).not.toContain('入力・修正');
    expect(recordText).not.toContain('記録を削除');
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(0);
    expect(recordText).not.toContain('ON-DEVICE ANALYSIS');
    expect(recordText).not.toContain('実測 29.9fps');
    expect(recordText).not.toContain('レシピ・器具を保存');
    await ReactTestRenderer.act(async () => {
      renderer.root
        .findByProps({ accessibilityLabel: '豆情報を編集' })
        .props.onPress();
      renderer.root
        .findByProps({ accessibilityLabel: '撮影情報' })
        .props.onPress();
    });
    expect(collectText(renderer)).toContain('実測 29.9fps');
    expect(collectText(renderer)).toContain('豆名・銘柄');
    expect(collectText(renderer)).toContain('豆情報を保存');
    expect(renderer.root.findAllByType(TextInput).length).toBeGreaterThan(2);
    expect(collectText(renderer)).toContain('焙煎日・購入日を保存');
    expect(collectText(renderer)).not.toContain('ロット');
    await ReactTestRenderer.act(async () => {
      await renderer.root
        .findByProps({ accessibilityLabel: '焙煎日・購入日を保存' })
        .props.onPress();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        beanSnapshot: expect.objectContaining({
          lotNumber: expect.objectContaining({ value: 'existing-lot' }),
        }),
      }),
    );

    // 削除ボタン押下 → Alert 確認 → onDeleteSession 呼び出し
    const deleteBtn = renderer.root.findByProps({
      accessibilityLabel: '記録のその他の操作',
    });
    await ReactTestRenderer.act(async () => {
      deleteBtn.props.onPress();
    });

    expect(alertSpy.mock.calls.map(call => call[0])).toEqual([
      '抽出記録',
      '抽出記録を削除しますか？',
    ]);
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
    expect(initialText).not.toContain('GOOGLE API KEY');
    expect(initialText).toContain('デモを表示');
    expect(initialText).toContain('抽出 1');
    expect(initialText).toContain('ロースター 1');
    expect(initialText).toContain('原産国 1');
    expect(initialText).toContain(ownSession.beans.country);

    // 公開レイヤーを ON に切替
    const layerBtn = renderer.root
      .findAll(n => typeof n.props?.onPress === 'function')
      .find(n => {
        try {
          return n
            .findAllByType(Text)
            .some(t => t.props.children === 'デモを表示');
        } catch {
          return false;
        }
      });
    expect(layerBtn).toBeDefined();
    await ReactTestRenderer.act(async () => {
      layerBtn!.props.onPress();
    });

    expect(collectText(renderer)).toContain('デモ表示中');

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
      await renderer.root
        .findByProps({ accessibilityLabel: 'オンデバイス再解析を実行' })
        .props.onPress();
    });
    expect(onReanalyzeSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'brew_integration_001' }),
    );

    // ログクリア押下
    const clearBtn = renderer.root.findByProps({
      accessibilityLabel: '診断ログをクリア',
    });
    await ReactTestRenderer.act(async () => {
      clearBtn.props.onPress();
    });
    expect(collectText(renderer)).toContain(
      '診断イベントはまだ記録されていません',
    );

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
    expect(collectText(idleRenderer)).toContain('ミル');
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
    expect(collectText(shell1)).toContain('カメラを開く');

    const startBtn = shell1.root.findByProps({
      accessibilityLabel: 'カメラを開く',
    });
    await ReactTestRenderer.act(async () => {
      startBtn.props.onPress();
    });
    await ReactTestRenderer.act(async () => {
      shell1.unmount();
    });

    const saved = await loadAppSettings();
    expect(saved.onboardingCompleted).toBe(true);
    expect(saved.colorMode).toBe('dark');

    // 再起動（再マウント）: オンボーディングは表示されず即カメラ画面へ（Camera First）
    await saveAppSettings({ showPlacementGuide: false }, saved);
    let shell2!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
      shell2 = ReactTestRenderer.create(<AppShell />);
    });
    expect(collectText(shell2)).not.toContain('カメラを開く');

    const background = () =>
      StyleSheet.flatten(
        shell2.root.findByProps({ testID: 'app-shell' }).props.style,
      ).backgroundColor;
    const press = (accessibilityLabel: string) =>
      ReactTestRenderer.act(async () => {
        shell2.root.findByProps({ accessibilityLabel }).props.onPress();
      });
    expect(background()).toBe(APP_THEME.black);
    await press('設定');
    await press('ライト');
    expect(background()).toBe(LIGHT_THEME.black);
    expect((await loadAppSettings()).colorMode).toBe('light');
    await ReactTestRenderer.act(async () => {
      shell2.unmount();
      shell2 = ReactTestRenderer.create(<AppShell />);
    });
    expect(background()).toBe(LIGHT_THEME.black);
    await press('設定');
    await press('ダーク');
    expect(background()).toBe(APP_THEME.black);
    expect(await loadAppSettings()).toMatchObject({
      colorMode: 'dark',
      showPlacementGuide: false,
      onboardingCompleted: true,
    });
    await ReactTestRenderer.act(async () => {
      shell2.unmount();
    });

    setOrientationAdapter(null);
    setAppSettingsStorageAdapter(null);
    setBrewSessionStorageAdapter(null);
  });
});
