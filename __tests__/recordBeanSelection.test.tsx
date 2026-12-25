import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Text, TextInput } from 'react-native';
import { resolveOriginEffectiveLocation } from '../src/domain/coffeeMaster';
import {
  createBrewSessionFromCapture,
  migrateBrewSession,
} from '../src/domain/brewSession';
import {
  recordOrigins,
  recordRoasters,
  saveRecordBean,
} from '../src/domain/recordBeanSelection';
import { RecordMetadataEditor } from '../src/features/library/components/RecordMetadataEditor';

it.each([
  ['タトマラ', 'ethiopia-tatmara-coffee-farm', 'approximate'],
  ['又吉', 'japan-matayoshi-coffee-farm', 'approximate'],
  ['Mukhlis M', 'indonesia-ht-farm', 'region'],
  ['Ratnagiri', 'india-ratnagiri-estate', 'region'],
  ['卓武山', 'taiwan-zhuo-wu-mountain-coffee-farm', 'locality'],
  ['ガッタ', 'ethiopia-gatta-farm', 'region'],
])('%s の農園候補で概算点と地域代表点を区別する', (query, key, precision) => {
  const id = 'origin-' + key;
  const farm = recordOrigins(query, true).find(o => o.id === id);
  expect(farm).toBeDefined();
  const resolved = resolveOriginEffectiveLocation(id);
  expect(resolved?.location.precision).toBe(precision);
  expect(resolved?.resolvedFromOriginId === id).toBe(
    precision === 'approximate',
  );
  expect(resolved?.location.sourceUrl).toMatch(/^https:/);
});

it.each([
  ['Bombe WS', 'ethiopia-bombe-washing-station', 'approximate'],
  ['Gakenke CWS', 'burundi-gakenke-washing-station', 'region'],
  ['Murundo', 'rwanda-murundo-coffee-washing-station', 'approximate'],
  ['Klasik Beans', 'indonesia-koperasi-produsen-klasik-beans', 'region'],
  ['Don Mayo Micro Mill', 'costa-rica-don-mayo-micromill', 'approximate'],
  ['Brumas del Zurquí', 'costa-rica-brumas-del-zurqui-micromill', 'region'],
])('%s を精製所・組合の候補から選んで保存できる', (query, key, precision) => {
  const id = 'origin-' + key;
  const origin = recordOrigins(query, false).find(o => o.id === id)!;
  expect(origin).toBeDefined();
  const saved = saveRecordBean(capture(), {
    ...selection,
    country: origin.countryCode,
    originId: id,
    farmName: origin.name,
  });
  expect(saved?.beanSnapshot?.originIds).toEqual([id]);
  expect(saved?.farm.location?.precision).toBe(precision);
  expect(resolveOriginEffectiveLocation(id)?.location.sourceUrl).toMatch(
    /^https:/,
  );
});

it('Don Mayo と Kiaguthu の施設座標を親地域からの補完と区別する', () => {
  for (const [id, latitude, longitude] of [
    ['origin-costa-rica-don-mayo-micromill', 9.686513, -84.001694],
    ['origin-kenya-nyeri-kiaguthu-factory', -0.590222, 36.952028],
  ] as const) {
    expect(resolveOriginEffectiveLocation(id)).toMatchObject({
      resolvedFromOriginId: id,
      location: { latitude, longitude, precision: 'approximate' },
    });
  }
});

it('国の異なる同名のBuhoro精製所を区別できる', () => {
  const hits = recordOrigins('Buhoro Washing Station', false);
  expect(hits.map(o => o.countryCode).sort()).toEqual(['BI', 'RW']);
  expect(new Set(hits.map(o => o.id)).size).toBe(2);
});

function capture() {
  return createBrewSessionFromCapture({
    recordedAtEpochMs: 1700000000000,
    videoPath: 'file:///tmp/selection.mp4',
    storageStatus: 'persisted',
    width: 3840,
    height: 2160,
    fps: 30,
    durationMs: 90000,
    matchedBean: null,
    ocrConfidence: null,
    scaleConnected: false,
    scaleSamples: [],
    pourIntervals: [],
  });
}
const selection = {
  roasterId: 'roaster-shrub',
  roasterName: 'SHRUB COFFEE',
  locationId: 'location-shrub-fushimi',
  farmName: 'Munasccachay',
  originId: 'origin-peru-munasccachay',
  beanName: 'Test lot',
  country: 'Peru',
  variety: 'Bourbon',
};

it('候補の部分一致、名前・IDの整合、別ブランドの店舗を検証する', () => {
  const session = capture();
  expect(recordRoasters('hrub').map(r => r.id)).toContain(selection.roasterId);
  expect(recordOrigins('Lidia Venero', true).map(o => o.id)).toContain(
    selection.originId,
  );
  expect(
    recordOrigins('Sidama', true).every(
      o => o.type === 'estate' || o.type === 'farm',
    ),
  ).toBe(true);
  for (const invalid of [
    { roasterId: null, locationId: null },
    { originId: null },
    { roasterName: '別名' },
    { farmName: '別農園' },
    { originId: 'absent' },
    { locationId: 'location-glitch-jimbocho' },
  ]) {
    expect(saveRecordBean(session, { ...selection, ...invalid })).toBeNull();
  }
});

it('店舗・産地代表点・品種を再読込後も保持し、空欄への変更は明示した側だけ解除する', () => {
  const edited = saveRecordBean(capture(), selection)!;
  const session = migrateBrewSession(
    JSON.parse(JSON.stringify(edited)),
  ).session;
  expect(session.roaster.location?.latitude).toBe(35.171364);
  expect(session.farm.location?.precision).toBe('region');
  expect(session.beanSnapshot).toMatchObject({
    roasterId: selection.roasterId,
    roasterLocationId: selection.locationId,
    originIds: [selection.originId],
  });
  const cleared = saveRecordBean(session, {
    ...selection,
    farmName: '',
    originId: null,
  })!;
  expect(cleared.roaster).toEqual(session.roaster);
  expect(cleared.beans.variety).toBe('Bourbon');
  expect(cleared.farm.location).toBeNull();
  expect(cleared.beanSnapshot?.originIds).toEqual([]);
});

it('店舗だけ変更したときは豆情報と読み取り履歴を再作成しない', () => {
  const session = saveRecordBean(capture(), selection)!;
  const updated = saveRecordBean(session, {
    ...selection,
    locationId: 'location-shrub-nagoya',
  })!;
  expect(updated.roaster.locationId).toBe('location-shrub-nagoya');
  expect(updated.beans).toBe(session.beans);
  expect(updated.beanSnapshot?.productName).toBe(
    session.beanSnapshot?.productName,
  );
  expect(updated.beanSnapshot?.ocrCorrections).toBe(
    session.beanSnapshot?.ocrCorrections,
  );
});

it('従来の未登録名を残したまま豆名を編集でき、新しい未登録名は拒否する', () => {
  const session = capture();
  const old = {
    ...session,
    roaster: { ...session.roaster, name: '以前の名前' },
  };
  const data = {
    ...selection,
    roasterId: null,
    locationId: null,
    roasterName: old.roaster.name,
  };
  expect(saveRecordBean(old, data)?.roaster).toEqual(old.roaster);
  expect(
    saveRecordBean(old, { ...data, roasterName: '未登録の別店舗' }),
  ).toBeNull();
});

it('編集シートで該当なしと再入力を拒否し、両候補と伏見店をまとめて保存する', async () => {
  const commit = jest.fn(async () => true);
  let ui!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    ui = TestRenderer.create(
      <RecordMetadataEditor
        section="beans"
        session={capture()}
        onSaved={jest.fn()}
        onCommitUpdate={commit}
      />,
    );
  });
  const field = (label: string) =>
    ui.root
      .findAllByType(TextInput)
      .find(x => x.props.accessibilityLabel === label)!;
  const button = (label: string) =>
    ui.root.findByProps({ accessibilityLabel: label });
  const enter = async (label: string, value: string) => {
    await act(async () => {
      field(label).props.onChangeText(value);
    });
  };
  const tap = async (label: string) => {
    await act(async () => {
      await button(label).props.onPress();
    });
  };
  await enter('ロースター名', '登録のない文字列xyz');
  expect(
    ui.root.findAllByType(Text).some(n => n.props.children === '該当なし'),
  ).toBe(true);
  await tap('豆情報を保存');
  expect(commit).not.toHaveBeenCalled();
  await enter('ロースター名', 'SHRUB COFFEE');
  expect(button('豆情報を保存').props.disabled).toBe(true);
  await tap('SHRUB COFFEE');
  await tap('SHRUB COFFEE FUSHIMI');
  await enter('農園・生産者', 'Lidia Venero');
  await tap('Munasccachay');
  await enter('農園・生産者', 'MunasccachayX');
  expect(button('豆情報を保存').props.disabled).toBe(true);
  await enter('農園・生産者', 'Munascca');
  await tap('Munasccachay');
  await tap('豆情報を保存');
  expect(commit).toHaveBeenCalledWith(
    expect.objectContaining({
      roaster: expect.objectContaining({ locationId: selection.locationId }),
      farm: expect.objectContaining({ id: selection.originId }),
    }),
    expect.any(String),
  );
  await act(async () => {
    ui.unmount();
  });
});

it('所属精製所が8件以上でも組合を優先し、同名の精製所は別々に選べる', () => {
  const matches = recordOrigins('Othaya Farmers', false);
  expect(matches).toHaveLength(8);
  expect(matches[0].type).toBe('cooperative');
  expect(matches[1].type).toBe('washing_station');
  expect(recordOrigins('Rungeto FCS', false)[0].type).toBe('cooperative');
  expect(
    recordOrigins('Kagumo Factory', false)
      .map(o => o.region)
      .sort(),
  ).toEqual(['Kirinyaga', 'Nyeri']);
  expect(recordOrigins('Kokowagayo', false)[0].countryCode).toBe('ID');
  expect(recordOrigins('YCFCU', false)[0].countryCode).toBe('ET');
  expect(recordOrigins('Kokowagayo', true)).toEqual([]);
});

it('編集画面で組合を選んで保存し、再編集では精製所を選択できる', async () => {
  let session = capture();
  const commit = jest.fn(async (next: typeof session) => {
    session = migrateBrewSession(JSON.parse(JSON.stringify(next))).session;
    return true;
  });
  for (const [query, name, precision] of [
    ['Kokowagayo', 'Koperasi Kopi Wanita Gayo', 'region'],
    ['Mbilima', 'Mbilima Washing Station', 'approximate'],
  ]) {
    let ui!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      ui = TestRenderer.create(
        <RecordMetadataEditor
          section="beans"
          session={session}
          onSaved={jest.fn()}
          onCommitUpdate={commit}
        />,
      );
    });
    if (!session.farm.id) {
      const toggle = ui.root
        .findAllByType(Text)
        .find(t => t.props.children === '地域・精製所・組合を検索')!;
      await act(async () => {
        let parent = toggle.parent;
        while (parent && !parent.props.onPress) parent = parent.parent;
        parent!.props.onPress();
      });
    }
    const field = ui.root
      .findAllByType(TextInput)
      .find(t => t.props.accessibilityLabel === '地域・精製所・組合')!;
    await act(async () => {
      field.props.onChangeText(query);
    });
    await act(async () => {
      ui.root
        .findAll(
          n =>
            n.props.onPress &&
            n.props.accessibilityLabel?.startsWith(name + '、'),
        )[0]
        .props.onPress();
    });
    await act(async () => {
      await ui.root
        .findByProps({ accessibilityLabel: '豆情報を保存' })
        .props.onPress();
    });
    expect(session.farm.name).toBe(name);
    expect(session.farm.location?.precision).toBe(precision);
    expect(session.beanSnapshot?.originIds).toEqual([session.farm.id]);
    await act(async () => {
      ui.unmount();
    });
  }
});

it.each([
  ['イチャママ精', 'kenya-nyeri-ichamama-factory'],
  ['いちゃ・まま 精製所', 'kenya-nyeri-ichamama-factory'],
  ['ｲﾁｬﾏﾏ Ｃ．Ｗ．Ｓ．', 'kenya-nyeri-ichamama-factory'],
  ['Ichamama Fact', 'kenya-nyeri-ichamama-factory'],
  ['ぎちゃさいに', 'kenya-nyeri-gichathaini-factory'],
  ['ギチャタイニWS', 'kenya-nyeri-gichathaini-factory'],
  ['Gakundu F.C.S.', 'kenya-gakundu-farmers-cooperative-society'],
  ['ガクンドゥ農協', 'kenya-gakundu-farmers-cooperative-society'],
  ['ガクンドゥ精製所', 'kenya-embu-gakundu-factory'],
  ['ドン・マジョ マイクロミル', 'costa-rica-don-mayo-micromill'],
  ['Brumas del Zurqui', 'costa-rica-brumas-del-zurqui-micromill'],
  ['ソロク ラジョ 組合', 'indonesia-koperasi-serba-usaha-solok-radjo'],
  ['ムルンド', 'rwanda-murundo-coffee-washing-station'],
  ['ルゴザ精製所', 'burundi-rugoza-washing-station'],
])('手入力検索で %s の表記を吸収する', (query, key) => {
  expect(recordOrigins(query, false).map(o => o.id)).toContain('origin-' + key);
});

it('カナの検索別名を正式名称に混ぜず、改善した施設の概算座標を保存する', () => {
  const origin = recordOrigins('きえに', false)[0];
  expect(origin.name).toBe('Kieni Factory');
  expect(origin.aliases).not.toContain('キエニ');
  const edited = saveRecordBean(capture(), {
    ...selection,
    country: 'Kenya',
    originId: origin.id,
    farmName: origin.name,
  });
  expect(edited?.farm.location).toMatchObject({
    latitude: -0.531274,
    longitude: 37.121173,
    precision: 'approximate',
  });
  expect(recordRoasters('しゅらぶ・こーひー').map(r => r.id)).toContain(
    'roaster-shrub',
  );
  expect(recordRoasters('ＳＨＲＵＢ').map(r => r.id)).toContain(
    'roaster-shrub',
  );
  expect(recordOrigins(' ・ ', false)).toEqual([]);
});
