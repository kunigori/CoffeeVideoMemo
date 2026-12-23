import { readBeanBagFields } from '../src/domain/beanBagOcr';
import {
  applyCustomBeanToSession,
  createBrewSessionFromCapture,
  migrateBrewSession,
} from '../src/domain/brewSession';

it('corrects specialist terms and preserves unknown labeled names without deriving a SKU', () => {
  const fields = readBeanBagFields([
    [
      'Roaster:',
      'Bespoke Roasters',
      'ETH10P1A',
      'Y1RGACHEFFE',
      'HE1RLOOM',
      'Process: WASHED',
      '1,950 MASL',
      'Farm: New Farm',
      'Roast date: 2026/12/5',
    ],
  ]);
  expect(
    Object.fromEntries(
      Object.entries(fields).map(([field, reading]) => [field, reading.value]),
    ),
  ).toEqual({
    roasterName: 'Bespoke Roasters',
    country: 'Ethiopia',
    region: 'Yirgacheffe',
    variety: 'Heirloom',
    process: 'Washed',
    altitude: '1,950 MASL',
    farmOrProducer: 'New Farm',
    roastDate: '2026-12-05',
  });
});

it('uses a majority of independent frames and leaves conflicting fields unknown on a tie', () => {
  expect(
    readBeanBagFields([['NATURAL', 'NATURAL'], ['Washed']]).process,
  ).toBeUndefined();
  expect(
    readBeanBagFields([['NATURAL'], ['Washed'], ['WASHED']]).process?.value,
  ).toBe('Washed');
});

it('keeps OCR provenance and a confirmed correction through serialization and reuses it on the next scan', () => {
  const rawLines = ['GLITCH', 'ETHIOPIA', 'Farm: V1LLAGE X'];
  const session = createBrewSessionFromCapture({
    sessionId: 'ocr-local',
    videoPath: '/tmp/demo.mp4',
    recordedAtEpochMs: 0,
    storageStatus: 'persisted',
    width: 3840,
    height: 2160,
    fps: 30,
    durationMs: 8000,
    matchedBean: null,
    ocrConfidence: null,
    ocrFields: readBeanBagFields([rawLines]),
    rawOcrLines: rawLines,
    scaleConnected: false,
    scaleSamples: [],
    pourIntervals: [],
  });
  expect(session.beans.catalogId).toBeNull();
  expect(session.beanSnapshot?.productName.value).toBeNull();
  expect(session.beanSnapshot?.farmOrProducer).toMatchObject({
    value: 'V1LLAGE X',
    source: 'estimated',
  });
  const edited = applyCustomBeanToSession(session, {
    roasterName: '',
    beanName: '',
    country: 'Ethiopia',
    farmName: 'VILLAGE X',
  });
  const reopened = migrateBrewSession(
    JSON.parse(JSON.stringify(edited)),
  ).session;
  expect(reopened.beanSnapshot?.rawOcrLines).toEqual(rawLines);
  expect(reopened.beanSnapshot?.ocrCorrections).toEqual([
    {
      field: 'farmOrProducer',
      rawText: 'V1LLAGE X',
      correctedText: 'VILLAGE X',
    },
  ]);
  expect(reopened.beanSnapshot?.productName.value).toBeNull();
  expect(
    readBeanBagFields([rawLines], reopened.beanSnapshot?.ocrCorrections)
      .farmOrProducer?.value,
  ).toBe('VILLAGE X');
});
