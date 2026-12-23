import equipmentLabelSpec from '../ml/labels.json';
import {
  getDefaultBeanCatalog,
  type CoffeeBeanCatalogEntry,
} from '../src/domain/beanMatcher';
import { createBrewSessionFromCapture } from '../src/domain/brewSession';
import {
  captureMultiFrameAndRecognizeBeanInfo,
  setBeanOcrAdapter,
} from '../src/features/camera/services/beanOcrService';
import {
  DRIPPER_CLASSIFIER_LABELS,
  formatEquipmentDisplayNames,
  MILL_CLASSIFIER_LABELS,
  runPatternAEquipmentInference,
  combineEquipmentInference,
  setEquipmentInferenceAdapter,
} from '../src/features/camera/services/equipmentInferenceService';
import {
  generateSessionThumbnail,
  setThumbnailGeneratorAdapter,
} from '../src/features/camera/services/recordingService';
import {
  exportBrewSessionVideo,
  setVideoExportAdapter,
} from '../src/features/library/services/videoExportService';

describe('Phase 2-3 Services: TFLite inference, multi-frame OCR, thumbnail & video export', () => {
  afterEach(() => {
    setEquipmentInferenceAdapter(null);
    setBeanOcrAdapter(null);
    setThumbnailGeneratorAdapter(null);
    setVideoExportAdapter(null);
  });

  it('runs Pattern A TFLite equipment model inference, maps brand/shape, and rejects low-confidence or none_or_other', async () => {
    // ml/labels.json とアプリ側のクラス順序が厳密一致していること
    expect(Array.from(MILL_CLASSIFIER_LABELS)).toEqual(
      equipmentLabelSpec.models.mill.labels,
    );
    expect(Array.from(DRIPPER_CLASSIFIER_LABELS)).toEqual(
      equipmentLabelSpec.models.dripper.labels,
    );

    setEquipmentInferenceAdapter({
      getEquipmentModelStatus: jest.fn().mockResolvedValue({
        millModelBundled: true,
        dripperModelBundled: true,
      }),
      classifyEquipmentInRegions: jest.fn().mockResolvedValue({
        status: 'inferred',
        millModelBundled: true,
        dripperModelBundled: true,
        runtimeLinked: true,
        millLabel: 'comandante',
        millConfidence: 0.91,
        dripperLabel: 'april_plastic_brewer',
        dripperConfidence: 0.42, // しきい値0.60未満 → 無理に分類せず未判定(null)にする
      }),
    });

    const snapshot = await runPatternAEquipmentInference('/tmp/frame.jpg');
    expect(snapshot.readiness).toBe('inferred');
    expect(snapshot.millLabel).toBe('comandante');
    expect(snapshot.resolvedMillName).toBe('Comandante');
    expect(snapshot.dripperLabel).toBeNull();
    expect(snapshot.resolvedDripperName).toBeNull();
    expect(snapshot.resolvedDripperShape).toBeNull();

    // 高信頼度のドリッパー（TIMEMORE B75 / CAFEC フラワードリッパー等）は名称と形状を自動解決する
    setEquipmentInferenceAdapter({
      getEquipmentModelStatus: jest.fn().mockResolvedValue({
        millModelBundled: true,
        dripperModelBundled: true,
      }),
      classifyEquipmentInRegions: jest.fn().mockResolvedValue({
        status: 'inferred',
        millModelBundled: true,
        dripperModelBundled: true,
        runtimeLinked: true,
        millLabel: '1zpresso',
        millConfidence: 0.84,
        dripperLabel: 'timemore_b75',
        dripperConfidence: 0.88,
      }),
    });
    const matched = await runPatternAEquipmentInference('/tmp/frame2.jpg');
    expect(matched.resolvedMillName).toBe('1Zpresso');
    expect(matched.resolvedDripperName).toBe('TIMEMORE B75');
    expect(matched.resolvedDripperShape).toBe('フラットボトム');

    const combined = combineEquipmentInference([matched, snapshot, matched]);
    expect(combined.resolvedMillName).toBe('1Zpresso');
    expect(combined.resolvedDripperName).toBe('TIMEMORE B75');
    expect(combineEquipmentInference([matched, snapshot]).resolvedMillName).toBeNull();

    // none_or_other は高信頼度でも機種名として登録しない
    const emptyDisplay = formatEquipmentDisplayNames({
      millLabel: 'none_or_other',
      dripperLabel: 'none_or_other',
    });
    expect(emptyDisplay).toEqual({
      millName: null,
      dripperName: null,
      dripperShape: null,
    });

    // 全6ドリッパーの表示名・形状マッピング確認
    expect(
      formatEquipmentDisplayNames({
        millLabel: 'timemore',
        dripperLabel: 'hario_v60',
      }),
    ).toEqual({
      millName: 'TIMEMORE',
      dripperName: 'HARIO V60',
      dripperShape: '円錐',
    });
    expect(
      formatEquipmentDisplayNames({
        millLabel: null,
        dripperLabel: 'hario_switch',
      }).dripperName,
    ).toBe('HARIO V60 Immersion Switch');
    expect(
      formatEquipmentDisplayNames({
        millLabel: null,
        dripperLabel: 'kalita_wave',
      }).dripperShape,
    ).toBe('フラットボトム');
    expect(
      formatEquipmentDisplayNames({
        millLabel: null,
        dripperLabel: 'cafec_flower',
      }).dripperName,
    ).toBe('CAFEC フラワードリッパー');
    expect(
      formatEquipmentDisplayNames({
        millLabel: null,
        dripperLabel: 'april_plastic_brewer',
      }).dripperName,
    ).toBe('April Plastic Brewer');
  });

  it('reports runtime-not-linked honestly when .tflite models exist but native TFLite runtime is not linked', async () => {
    setEquipmentInferenceAdapter({
      getEquipmentModelStatus: jest.fn().mockResolvedValue({
        millModelBundled: true,
        dripperModelBundled: true,
      }),
      classifyEquipmentInRegions: jest.fn().mockResolvedValue({
        status: 'runtime-not-linked',
        millModelBundled: true,
        dripperModelBundled: true,
        runtimeLinked: false,
      }),
    });

    const snapshot = await runPatternAEquipmentInference('/tmp/frame.jpg');
    expect(snapshot.readiness).toBe('runtime-not-linked');
    expect(snapshot.millLabel).toBeNull();
    expect(snapshot.dripperLabel).toBeNull();
  });

  it('captures multiple frames and aggregates OCR results cleanly', async () => {
    let callIdx = 0;
    const mockCamera = {
      takePhoto: jest.fn(async () => ({
        path: `/tmp/bean_${++callIdx}.jpg`,
      })),
    };

    const frameOutputs = [
      ['GL1TCH', 'ETH10P1A', 'GLARE_NOISE'],
      ['GLITCH', 'TAMIRU', 'ETHIOPIA'],
      ['GL1TCH', 'TAMIRU'],
    ];
    let ocrIdx = 0;
    setBeanOcrAdapter({
      recognizeTextInRegion: jest.fn(async () => ({
        engine: 'ios-vision',
        lines: frameOutputs[ocrIdx++] ?? [],
        fullText: '',
      })),
    });

    const result = await captureMultiFrameAndRecognizeBeanInfo(mockCamera, {
      frameCount: 3,
      intervalMs: 0,
    });
    expect(mockCamera.takePhoto).toHaveBeenCalledTimes(3);
    expect(result.state).toBe('parsed');
    expect(result.frameCount).toBe(3);
    expect(result.fields.country?.value).toBe('Ethiopia');
    expect(result.fields.productName).toBeUndefined();
    expect(result.needsManualConfirmation).toBe(true);
  });

  it('generates thumbnail.jpg and exports composed video via native bridges', async () => {
    setThumbnailGeneratorAdapter({
      generateVideoThumbnail: jest
        .fn()
        .mockResolvedValue('file:///docs/BrewSessions/s1/thumbnail.jpg'),
    });

    const thumbPath = await generateSessionThumbnail(
      'file:///tmp/raw.mp4',
      's1',
      1000,
    );
    expect(thumbPath).toBe('file:///docs/BrewSessions/s1/thumbnail.jpg');

    const exportSpy = jest
      .fn()
      .mockResolvedValue('file:///docs/BrewSessions/s1/export.mp4');
    setVideoExportAdapter({
      exportComposedVideo: exportSpy,
    });

    const bean: CoffeeBeanCatalogEntry = getDefaultBeanCatalog()[0]!;
    const session = createBrewSessionFromCapture({
      sessionId: 's1',
      recordedAtEpochMs: Date.parse('2026-12-08T09:00:00.000Z'),
      videoPath: 'file:///tmp/raw.mp4',
      storageStatus: 'temporary',
      width: 3840,
      height: 2160,
      fps: 30,
      durationMs: 120000,
      matchedBean: bean,
      ocrConfidence: 0.9,
      scaleConnected: true,
      scaleSamples: [],
      pourIntervals: [
        {
          pourIndex: 1,
          startMs: 4000,
          endMs: 18000,
          startWeightGrams: 0,
          endWeightGrams: 45,
          pouredGrams: 45,
        },
      ],
    });

    const exported = await exportBrewSessionVideo(session);
    expect(exported.exportedPath).toBe(
      'file:///docs/BrewSessions/s1/export.mp4',
    );
    expect(exportSpy).toHaveBeenCalledWith(
      'file:///tmp/raw.mp4',
      expect.stringContaining('"brandTitle":"COFFEE VIDEO MEMO"'),
      's1',
    );
  });
});
