import {
  createBrewSessionFromCapture,
  updateSessionBeanSnapshotDetails,
} from '../src/domain/brewSession';
import {
  buildHighlightClipSegments,
  buildProcessChapters,
  generateRecipeSummaryText,
  isVideoExportSupportedOnPlatform,
  resolveNextHighlightSeekMs,
} from '../src/domain/brewVideoEdits';
import { computeCoffeeJourneyStats } from '../src/features/map/mapProjection';

describe('Phase E: 24種工程チャプター・ハイライト抽出・レシピ要約・OS別書き出し可否・ID基準統計', () => {
  const sampleSession = createBrewSessionFromCapture({
    sessionId: 'brew_phase_e_001',
    recordedAtEpochMs: Date.parse('2026-12-19T09:00:00.000Z'),
    videoPath: 'ph://phase-e-001',
    storageStatus: 'persisted',
    width: 3840,
    height: 2160,
    fps: 30,
    durationMs: 240000,
    matchedBean: null,
    ocrConfidence: null,
    scaleConnected: true,
    scaleSamples: [],
    rinsePours: [
      {
        startMs: 5000,
        endMs: 12000,
        startWeightGrams: 0,
        endWeightGrams: 120,
        rinsedGrams: 120,
      },
    ],
    pourIntervals: [
      { pourIndex: 1, startMs: 30000, endMs: 42000, startWeightGrams: 0, endWeightGrams: 50, pouredGrams: 50 },
      { pourIndex: 2, startMs: 70000, endMs: 90000, startWeightGrams: 50, endWeightGrams: 150, pouredGrams: 100 },
      { pourIndex: 3, startMs: 110000, endMs: 130000, startWeightGrams: 150, endWeightGrams: 250, pouredGrams: 100 },
    ],
    extraProcessEvents: [
      {
        eventId: 'ev_grind_e',
        eventType: 'grinding',
        startMs: 2000,
        endMs: 14000,
        pourIndex: null,
        metrics: {},
        source: 'estimated',
        confidence: 0.9,
        evidenceIds: [],
        recognitionModelVersion: 'audio-v1',
        confirmationStatus: 'unconfirmed',
        revision: 1,
      },
    ],
    brewStartOffsetMs: 30000,
    brewEndOffsetMs: 160000,
  });

  it('builds ordered Japanese process chapters from 24-type processEvents', () => {
    const chapters = buildProcessChapters(sampleSession);
    expect(chapters.map(c => c.eventType)).toEqual([
      'grinding',
      'paper_rinse',
      'bloom_pour',
      'brew_pour',
      'brew_pour',
    ]);
    expect(chapters[0]?.label).toBe('グラインド');
    expect(chapters[1]?.label).toBe('リンス');
    expect(chapters[2]?.label).toBe('蒸らし (1投目)');
    expect(chapters[4]?.label).toBe('注湯 3投目');
  });

  it('builds non-destructive highlight segments and resolves next seek position over idle gaps', () => {
    const segments = buildHighlightClipSegments(sampleSession, 1000);
    expect(segments.length).toBeGreaterThanOrEqual(2);
    // 160s以降の抽出後アイドル映像はハイライトに含まれない
    expect(segments[segments.length - 1]!.endMs).toBeLessThanOrEqual(132000);

    // 準備と1投目の間(20s)にいる時は1投目ハイライト開始へスキップ先を返す
    const skip = resolveNextHighlightSeekMs(20000, segments);
    expect(skip).toBe(29000);

    // ハイライト区間内(35s)にいる時はスキップ不要 (null)
    expect(resolveNextHighlightSeekMs(35000, segments)).toBeNull();
  });

  it('generates recipe summary without fabricating 15g/92C defaults and notes rinse exclusion', () => {
    const summary = generateRecipeSummaryText(sampleSession);
    expect(summary).toContain('粉 --g');
    expect(summary).toContain('湯 250g');
    expect(summary).toContain('湯温 --℃');
    expect(summary).toContain('リンス水量: 120g');
    expect(summary).toContain('グラインド時間: 00:12');
    expect(summary).toContain('#3 01:50 (+100g)');
  });

  it('reports video export support honestly per OS (iOS=true, Android=false)', () => {
    expect(isVideoExportSupportedOnPlatform('ios')).toBe(true);
    expect(isVideoExportSupportedOnPlatform('android')).toBe(false);
  });

  it('updates roastDate, purchaseDate, and lotNumber non-destructively with editHistory', () => {
    const updated = updateSessionBeanSnapshotDetails(sampleSession, {
      roastDate: '2026-12-10',
      purchaseDate: '2026-12-15',
      lotNumber: 'LOT-26A',
    });

    expect(updated.beanSnapshot?.roastDate.value).toBe('2026-12-10');
    expect(updated.beanSnapshot?.roastDate.source).toBe('user_entered');
    expect(updated.beanSnapshot?.roastDate.confirmationStatus).toBe('edited');
    expect(updated.beanSnapshot?.purchaseDate.value).toBe('2026-12-15');
    expect(updated.beanSnapshot?.lotNumber.value).toBe('LOT-26A');
    expect(updated.video.localPath).toBe('ph://phase-e-001');
    expect(updated.editHistory?.length).toBeGreaterThanOrEqual(1);
  });

  it('computes journey stats by master ID so different branches of the same roaster count as 1 roaster', () => {
    const branchA = {
      ...sampleSession,
      sessionId: 'branch_a',
      roaster: {
        id: 'roaster-philocoffea',
        name: 'PHILOCOFFEA 201',
        location: null,
      },
    };
    const branchB = {
      ...sampleSession,
      sessionId: 'branch_b',
      roaster: {
        id: 'roaster-philocoffea',
        name: 'PHILOCOFFEA 本社・新焙煎所',
        location: null,
      },
    };
    const stats = computeCoffeeJourneyStats([branchA, branchB]);
    expect(stats.totalBrews).toBe(2);
    expect(stats.uniqueRoasters).toBe(1);
  });
});
