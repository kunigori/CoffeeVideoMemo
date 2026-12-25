import { beanTitle, clockText, stageTitle } from '../recordLabels';
import {
  draftGroup,
  useSessionDraft,
  useDraftField,
} from '../hooks/useSessionDraft';
import React, { useMemo, useState } from 'react';
import {
  Alert,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  CoffeeBeanCatalogEntry,
  getDefaultBeanCatalog,
} from '../../../domain/beanMatcher';
import {
  addProcessEventByUser,
  applyBeanCatalogEntryToSession,
  BREW_PROCESS_EVENT_TYPES,
  BrewProcessEventType,
  BrewSession,
  BrewSessionPourEvent,
  deleteProcessEventByUser,
  updateProcessEventByUser,
  updateSessionBeanSnapshotDetails,
  updateSessionEquipment,
  updateSessionExtendedDetails,
  updateSessionPourEvents,
  updateSessionRecipe,
} from '../../../domain/brewSession';
import { getProcessEventJapaneseLabel } from '../../../domain/brewVideoEdits';
import {
  findOriginById,
  getDefaultCoffeeMasterIndex,
} from '../../../domain/coffeeMaster';
import {
  recordOrigins,
  recordRoasters,
  recordRoasterLocations,
  checkBeanSelection,
  saveRecordBean,
} from '../../../domain/recordBeanSelection';
import {
  createThemedStyles,
  Palette,
  useAppTheme,
} from '../../../shared/theme';
import { PlaybackSteps, type EditSection } from './RecordDetails';

export interface RecordMetadataEditorProps {
  session: BrewSession;
  section: EditSection;
  currentPlaybackMs?: number;
  onSeekPlaybackMs?: (ms: number) => void;
  onSaved: () => void;
  onCommitUpdate: (updated: BrewSession, notice: string) => Promise<boolean>;
}

interface EditablePourRow {
  startSecText: string;
  endSecText: string;
  gramsText: string;
}

function formatMsToSecText(ms: number): string {
  return String(ms / 1000);
}

function toEditablePours(
  pourEvents: readonly BrewSessionPourEvent[],
): EditablePourRow[] {
  return pourEvents.map(ev => ({
    startSecText: formatMsToSecText(ev.startMs),
    endSecText: ev.endMs !== null ? formatMsToSecText(ev.endMs) : '',
    gramsText: ev.pouredGrams !== null ? String(ev.pouredGrams) : '',
  }));
}

/**
 * RECORD画面の非破壊・事後修正エディタ（設計書 §04.2・§05.3・§06.4・§07.2 / 第2回レビュー §4・§7）
 * - OCR低信頼度時の候補リスト選択 & 全豆カタログ手動確定（MAP座標も連動更新）
 * - レシピ（粉量・総湯量・湯温）・拡張指標（豆重量・粉重量・挽き目・抽出方式・フィルター・水質・抽出液重量・TDS）
 * - 投数タイムスタンプ（開始秒・終了秒）・注湯量の事後修正・追加・削除
 * - 24種工程イベントの追加・種別変更・開始終了時刻修正・論理削除（動画再生位置と連動）
 * - 使用器具（ミル・ドリッパー）の手動修正
 */
export function RecordMetadataEditor({
  session,
  section,
  currentPlaybackMs = 0,
  onSeekPlaybackMs,
  onSaved,
  onCommitUpdate,
}: RecordMetadataEditorProps): React.JSX.Element {
  const styles = useStyles();
  const APP_THEME = useAppTheme();
  const drafts = draftGroup(useSessionDraft(session.sessionId), section);
  const catalog = session.beans.catalogId ? getDefaultBeanCatalog() : [];

  const [showAllCatalog, setShowAllCatalog] = useState<boolean>(false);
  const [focusedSearch, setFocusedSearch] = useState<'farm' | 'roaster' | null>(
    null,
  );
  const [pickedRoasterId, setPickedRoasterId] = useDraftField<string | null>(
    drafts,
    'pickedRoasterId',
    session.roaster.id,
  );
  const [pickedOriginId, setPickedOriginId] = useDraftField<string | null>(
    drafts,
    'pickedOriginId',
    session.farm.id,
  );

  const [otherOrigins, setOtherOrigins] = useState(() => {
    const origin = pickedOriginId ? findOriginById(pickedOriginId) : null;
    return !!origin && origin.type !== 'farm' && origin.type !== 'estate';
  });
  const originLabel = otherOrigins ? '地域・精製所・組合' : '農園・生産者';
  const [locationId, setLocationId] = useDraftField<string | null>(
    drafts,
    'pickedLocationId',
    session.roaster.locationId ?? null,
  );
  const [customRoasterText, setCustomRoasterText] = useDraftField<string>(
    drafts,
    'customRoasterText',
    session.roaster.name === '未登録ロースター' ? '' : session.roaster.name,
  );
  const [customBeanText, setCustomBeanText] = useDraftField<string>(
    drafts,
    'customBeanText',
    session.beans.name === '未登録のコーヒー豆' ? '' : session.beans.name,
  );
  const [customCountryText, setCustomCountryText] = useDraftField<string>(
    drafts,
    'customCountryText',
    session.beans.country === 'UNKNOWN' ? '' : session.beans.country,
  );
  const [customFarmText, setCustomFarmText] = useDraftField<string>(
    drafts,
    'customFarmText',
    session.farm.name === '未登録農園' ? '' : session.farm.name,
  );
  const [customRegionText, setCustomRegionText] = useDraftField(
    drafts,
    'customRegionText',
    session.beans.region ?? '',
  );
  const [customVarietyText, setCustomVarietyText] = useDraftField(
    drafts,
    'customVarietyText',
    session.beans.variety ?? '',
  );
  const [customRoastLevelText, setCustomRoastLevelText] = useDraftField(
    drafts,
    'customRoastLevelText',
    session.beans.roastLevel ?? '',
  );
  const [customProcessText, setCustomProcessText] = useDraftField<string>(
    drafts,
    'customProcessText',
    session.beans.process ?? '',
  );
  const [roastDateText, setRoastDateText] = useDraftField<string>(
    drafts,
    'roastDateText',
    session.beanSnapshot?.roastDate.value ?? '',
  );
  const [purchaseDateText, setPurchaseDateText] = useDraftField<string>(
    drafts,
    'purchaseDateText',
    session.beanSnapshot?.purchaseDate.value ?? '',
  );
  const [doseText, setDoseText] = useDraftField<string>(
    drafts,
    'doseText',
    session.recipe.doseGrams !== null ? String(session.recipe.doseGrams) : '',
  );
  const [waterText, setWaterText] = useDraftField<string>(
    drafts,
    'waterText',
    session.recipe.totalWaterGrams !== null
      ? String(session.recipe.totalWaterGrams)
      : '',
  );
  const [tempText, setTempText] = useDraftField<string>(
    drafts,
    'tempText',
    session.recipe.waterTempC !== null ? String(session.recipe.waterTempC) : '',
  );
  const [millText, setMillText] = useDraftField<string>(
    drafts,
    'millText',
    session.equipment.mill.name,
  );
  const [dripperText, setDripperText] = useDraftField<string>(
    drafts,
    'dripperText',
    session.equipment.dripper.name,
  );
  const [pourRows, setPourRows] = useDraftField<EditablePourRow[]>(
    drafts,
    'pourRows',
    toEditablePours(session.pourEvents),
  );

  // 拡張抽出詳細（豆重量・粉重量・挽き目・抽出方式・フィルター・水質・抽出液重量・TDS）
  const [beanWeightText, setBeanWeightText] = useDraftField<string>(
    drafts,
    'beanWeightText',
    session.actualSummary?.beanWeightGrams?.value != null
      ? String(session.actualSummary.beanWeightGrams.value)
      : '',
  );
  const [groundsWeightText, setGroundsWeightText] = useDraftField<string>(
    drafts,
    'groundsWeightText',
    session.actualSummary?.groundsWeightGrams?.value != null
      ? String(session.actualSummary.groundsWeightGrams.value)
      : '',
  );
  const [grindSettingText, setGrindSettingText] = useDraftField<string>(
    drafts,
    'grindSettingText',
    session.actualSummary?.grindSetting?.value ?? '',
  );
  const [brewMethodText, setBrewMethodText] = useDraftField<string>(
    drafts,
    'brewMethodText',
    session.actualSummary?.brewMethod?.value ?? '',
  );
  const [filterTypeText, setFilterTypeText] = useDraftField<string>(
    drafts,
    'filterTypeText',
    session.actualSummary?.filterType?.value ?? '',
  );
  const [waterProfileText, setWaterProfileText] = useDraftField<string>(
    drafts,
    'waterProfileText',
    session.actualSummary?.waterProfile?.value ?? '',
  );
  const [beverageWeightText, setBeverageWeightText] = useDraftField<string>(
    drafts,
    'beverageWeightText',
    session.actualSummary?.beverageWeightGrams?.value != null
      ? String(session.actualSummary.beverageWeightGrams.value)
      : '',
  );
  const [tdsText, setTdsText] = useDraftField<string>(
    drafts,
    'tdsText',
    session.actualSummary?.tdsPercent?.value != null
      ? String(session.actualSummary.tdsPercent.value)
      : '',
  );

  // 24種工程イベント追加・編集ステート（動画再生位置連動）
  const [showAddEventForm, setShowAddEventForm] = useState(() =>
    [...drafts.keys()].some(key => key.startsWith('newEvent')),
  );
  const [newEventType, setNewEventType] = useDraftField<BrewProcessEventType>(
    drafts,
    'newEventType',
    'paper_rinse',
  );
  const [addStart, setAddStart] = useState(currentPlaybackMs);
  const [newEventStartSec, setNewEventStartSec] = useDraftField<string>(
    drafts,
    'newEventStartSec',
    formatMsToSecText(addStart),
  );
  const [newEventEndSec, setNewEventEndSec] = useDraftField<string>(
    drafts,
    'newEventEndSec',
    '',
  );
  const [newEventGrams, setNewEventGrams] = useDraftField<string>(
    drafts,
    'newEventGrams',
    '',
  );

  const [editingEventId, setEditingEventId] = useDraftField<string | null>(
    drafts,
    'editingEventId',
    null,
  );
  const editing = session.processEvents?.find(
    ev => ev.eventId === editingEventId,
  );
  const [editEventType, setEditEventType] = useDraftField<BrewProcessEventType>(
    drafts,
    'editEventType',
    editing?.eventType ?? 'brew_pour',
  );
  const [editEventStartSec, setEditEventStartSec] = useDraftField<string>(
    drafts,
    'editEventStartSec',
    formatMsToSecText(editing?.startMs ?? 0),
  );
  const [editEventEndSec, setEditEventEndSec] = useDraftField<string>(
    drafts,
    'editEventEndSec',
    editing?.endMs == null ? '' : formatMsToSecText(editing.endMs),
  );
  const [editEventGrams, setEditEventGrams] = useDraftField<string>(
    drafts,
    'editEventGrams',
    String(editing?.metrics.deltaWeightGrams ?? ''),
  );

  const scannedBean = session.beanSnapshot?.ocrFields;
  const needsBeanConfirm =
    session.beanSnapshot?.bagRecognitionStage !== 'user_confirmed' &&
    (session.beans.status !== 'detected' ||
      (session.beans.ocrConfidence !== null &&
        session.beans.ocrConfidence < 0.72));

  const legacyCatalog = !!session.beans.catalogId && !scannedBean;
  const ocrCandidates = legacyCatalog ? session.beans.ocrCandidates ?? [] : [];

  const commit = async (
    keys: string[],
    updated: BrewSession,
    notice: string,
  ) => {
    const before = new Map(drafts);
    if (!(await onCommitUpdate(updated, notice))) return false;
    keys.forEach(key => {
      if (drafts.get(key) === before.get(key)) drafts.delete(key);
    });
    if (!drafts.size) onSaved();
    return true;
  };
  const handleSelectCatalogBean = async (entry: CoffeeBeanCatalogEntry) => {
    const updated = applyBeanCatalogEntryToSession(session, entry, 1.0);
    if (
      !(await commit(
        [
          'pickedRoasterId',
          'pickedOriginId',
          'pickedLocationId',
          'customRoasterText',
          'customBeanText',
          'customCountryText',
          'customFarmText',
          'customRegionText',
          'customVarietyText',
          'customRoastLevelText',
          'customProcessText',
        ],
        updated,
        `豆情報を「${entry.displaySummary}」へ確定しました（MAP座標も更新）`,
      ))
    )
      return;
    setShowAllCatalog(false);
    setFocusedSearch(null);
  };

  const selection = {
    roasterId: pickedRoasterId,
    originId: pickedOriginId,
    locationId,
    roasterName: customRoasterText,
    farmName: customFarmText,
  };
  const checked = checkBeanSelection(session, selection);
  const canSaveBean = checked.roasterValid && checked.farmValid;
  const roasterLocations = useMemo(
    () => recordRoasterLocations(pickedRoasterId),
    [pickedRoasterId],
  );
  const matchedRoasters = useMemo(
    () => recordRoasters(customRoasterText),
    [customRoasterText],
  );
  const matchedOrigins = useMemo(
    () => recordOrigins(customFarmText, !otherOrigins),
    [customFarmText, otherOrigins],
  );
  const handleSaveCustomBean = async () => {
    const updated = saveRecordBean(session, {
      ...selection,
      beanName: customBeanText,
      country: customCountryText,
      process: customProcessText,
      region: customRegionText,
      variety: customVarietyText,
      roastLevel: customRoastLevelText,
    });
    if (!updated) return;
    if (
      !(await commit(
        [
          'pickedRoasterId',
          'pickedOriginId',
          'pickedLocationId',
          'customRoasterText',
          'customBeanText',
          'customCountryText',
          'customFarmText',
          'customRegionText',
          'customVarietyText',
          'customRoastLevelText',
          'customProcessText',
        ],
        updated,
        '豆情報を保存しました',
      ))
    )
      return;
    setFocusedSearch(null);
  };

  const handleSaveRecipeAndEquipment = async () => {
    const trimmedDose = doseText.trim();
    const trimmedWater = waterText.trim();
    const trimmedTemp = tempText.trim();
    const dose = trimmedDose ? Number.parseFloat(trimmedDose) : NaN;
    const water = trimmedWater ? Number.parseFloat(trimmedWater) : NaN;
    const temp = trimmedTemp ? Number.parseFloat(trimmedTemp) : NaN;

    let updated = updateSessionRecipe(session, {
      doseGrams:
        trimmedDose === ''
          ? null
          : Number.isFinite(dose)
          ? dose
          : session.recipe.doseGrams,
      totalWaterGrams:
        trimmedWater === ''
          ? null
          : Number.isFinite(water)
          ? water
          : session.recipe.totalWaterGrams,
      waterTempC:
        trimmedTemp === ''
          ? null
          : Number.isFinite(temp)
          ? temp
          : session.recipe.waterTempC,
    });
    updated = updateSessionEquipment(updated, {
      millName: millText,
      dripperName: dripperText,
    });
    if (
      !(await commit(
        ['doseText', 'waterText', 'tempText', 'millText', 'dripperText'],
        updated,
        'レシピ・器具情報を session.json へ非破壊保存しました',
      ))
    )
      return;
  };

  const handleChangePourField = (
    index: number,
    field: keyof EditablePourRow,
    value: string,
  ) => {
    setPourRows(prev =>
      prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    );
  };

  const handleAddPourRow = () => {
    setPourRows(prev => {
      const last = prev[prev.length - 1];
      const nextStartSec = last
        ? (Number.parseFloat(last.endSecText || last.startSecText) || 0) + 15
        : 0;
      return [
        ...prev,
        {
          startSecText: String(nextStartSec),
          endSecText: String(nextStartSec + 20),
          gramsText: '',
        },
      ];
    });
  };

  const handleRemovePourRow = (index: number) => {
    setPourRows(prev => prev.filter((_, i) => i !== index));
  };

  const handleSavePourEvents = async () => {
    const invalid = pourRows.some(row => {
      const start = Number(row.startSecText);
      const end = Number(row.endSecText);
      const grams = Number(row.gramsText);
      return (
        !row.startSecText.trim() ||
        !Number.isFinite(start) ||
        start < 0 ||
        (row.endSecText.trim() !== '' &&
          (!Number.isFinite(end) || end < start)) ||
        !Number.isFinite(grams) ||
        grams < 0
      );
    });
    if (invalid) {
      Alert.alert(
        '注湯記録を確認してください',
        '開始時刻と注湯量は0以上、終了時刻は開始以降で入力してください。',
      );
      return;
    }
    const parsed = pourRows.map(row => {
      const startSec = Number.parseFloat(row.startSecText);
      const endSec = Number.parseFloat(row.endSecText);
      const trimmedGrams = row.gramsText.trim();
      const grams = trimmedGrams !== '' ? Number.parseFloat(trimmedGrams) : NaN;
      return {
        startMs: Number.isFinite(startSec) ? Math.round(startSec * 1000) : 0,
        endMs:
          row.endSecText.trim() !== '' && Number.isFinite(endSec)
            ? Math.round(endSec * 1000)
            : null,
        pouredGrams: Number.isFinite(grams) && grams >= 0 ? grams : null,
      };
    });

    const updated = updateSessionPourEvents(session, parsed);
    if (
      !(await commit(
        ['pourRows'],
        updated,
        `投数タイムスタンプ（全${updated.pourEvents.length}投）を session.json へ更新しました`,
      ))
    )
      return;
  };

  const handleSaveExtendedDetails = async () => {
    const parseOptNum = (txt: string): number | null => {
      const t = txt.trim();
      if (!t) {
        return null;
      }
      const n = Number.parseFloat(t);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const updated = updateSessionExtendedDetails(session, {
      beanWeightGrams: parseOptNum(beanWeightText),
      groundsWeightGrams: parseOptNum(groundsWeightText),
      grindSetting: grindSettingText.trim() || null,
      brewMethod: brewMethodText.trim() || null,
      filterType: filterTypeText.trim() || null,
      waterProfile: waterProfileText.trim() || null,
      beverageWeightGrams: parseOptNum(beverageWeightText),
      tdsPercent: parseOptNum(tdsText),
    });
    if (
      !(await commit(
        [
          'beanWeightText',
          'groundsWeightText',
          'grindSettingText',
          'brewMethodText',
          'filterTypeText',
          'waterProfileText',
          'beverageWeightText',
          'tdsText',
        ],
        updated,
        '拡張抽出詳細（豆/粉重量・挽き目・抽出方式・TDS等）を保存しました',
      ))
    )
      return;
  };

  const handleOpenAddEventForm = () => {
    setAddStart(currentPlaybackMs);
    setShowAddEventForm(true);
  };
  const handleAddProcessEvent = async () => {
    const startSec = Number.parseFloat(newEventStartSec);
    const endSec = Number.parseFloat(newEventEndSec);
    const grams = Number.parseFloat(newEventGrams);
    const startMs = Number.isFinite(startSec)
      ? Math.max(0, Math.round(startSec * 1000))
      : 0;
    const endMs =
      newEventEndSec.trim() !== '' && Number.isFinite(endSec)
        ? Math.max(startMs, Math.round(endSec * 1000))
        : null;
    const deltaWeightGrams =
      newEventGrams.trim() !== '' && Number.isFinite(grams) && grams >= 0
        ? grams
        : null;

    const updated = addProcessEventByUser(session, {
      eventType: newEventType,
      startMs,
      endMs,
      deltaWeightGrams,
    });
    const label = getProcessEventJapaneseLabel(newEventType);
    if (
      !(await commit(
        ['newEventType', 'newEventStartSec', 'newEventEndSec', 'newEventGrams'],
        updated,
        `工程「${label}」(${formatMsToSecText(
          startMs,
        )}s) を追加し集計を再計算しました`,
      ))
    )
      return;
    onSeekPlaybackMs?.(startMs);
    setShowAddEventForm(false);
  };

  const handleStartEditProcessEvent = (ev: {
    eventId: string;
    startMs: number;
  }) => {
    setEditingEventId(ev.eventId);
    onSeekPlaybackMs?.(ev.startMs);
  };

  const handleSaveEditProcessEvent = async (eventId: string) => {
    const startSec = Number.parseFloat(editEventStartSec);
    const endSec = Number.parseFloat(editEventEndSec);
    const grams = Number.parseFloat(editEventGrams);
    const startMs = Number.isFinite(startSec)
      ? Math.max(0, Math.round(startSec * 1000))
      : 0;
    const endMs =
      editEventEndSec.trim() !== '' && Number.isFinite(endSec)
        ? Math.max(startMs, Math.round(endSec * 1000))
        : null;
    const deltaWeightGrams =
      editEventGrams.trim() !== '' && Number.isFinite(grams) && grams >= 0
        ? grams
        : null;

    const updated = updateProcessEventByUser(session, eventId, {
      eventType: editEventType,
      startMs,
      endMs,
      deltaWeightGrams,
    });
    const label = getProcessEventJapaneseLabel(editEventType);
    if (
      !(await commit(
        [
          'editingEventId',
          'editEventType',
          'editEventStartSec',
          'editEventEndSec',
          'editEventGrams',
        ],
        updated,
        `工程を「${label}」(${formatMsToSecText(
          startMs,
        )}s) へ更新し集計を再計算しました`,
      ))
    )
      return;
    onSeekPlaybackMs?.(startMs);
    setEditingEventId(null);
  };

  const handleSaveBeanSnapshotDetails = async () => {
    const updated = updateSessionBeanSnapshotDetails(session, {
      roastDate: roastDateText,
      purchaseDate: purchaseDateText,
    });
    if (
      !(await commit(
        ['roastDateText', 'purchaseDateText'],
        updated,
        '焙煎日・購入日情報を session.json へ保存しました',
      ))
    )
      return;
  };

  const handleDeleteProcessEvent = async (eventId: string, label: string) => {
    const updated = deleteProcessEventByUser(session, eventId);
    if (
      !(await commit(
        [],
        updated,
        `工程イベント「${label}」を削除しました（再解析でも復活しません）`,
      ))
    )
      return;
  };

  const activeProcessEvents = useMemo(
    () =>
      (session.processEvents ?? [])
        .filter(ev => !ev.deletedByUser)
        .sort((a, b) => a.startMs - b.startMs),
    [session.processEvents],
  );
  const editHistoryCount = session.editHistory?.length ?? 0;

  const confirmRemoval = (name: string, onPress: () => void) =>
    Alert.alert(
      name + 'を削除しますか？',
      section === 'pours'
        ? '変更を保存すると反映されます。'
        : '記録からこの工程を削除します。',
      [
        { text: 'キャンセル', style: 'cancel' },
        { text: '削除', style: 'destructive', onPress },
      ],
    );
  if (section === 'pours') {
    return (
      <View style={styles.root}>
        {/* 3. 投数タイムスタンプ・注湯量の事後修正 */}
        <View style={styles.sectionBox}>
          <View style={styles.headerRow}>
            <Text style={styles.subLabel}>時刻は秒で入力</Text>
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.addPourBtn}
              onPress={handleAddPourRow}
            >
              <Text style={styles.addPourBtnText}>＋ 投数を追加</Text>
            </TouchableOpacity>
          </View>

          {pourRows.length === 0 ? (
            <Text style={styles.emptyHint}>
              「投数を追加」で開始・終了時刻と湯量を入力できます。
            </Text>
          ) : (
            pourRows.map((row, idx) => (
              <View key={idx} style={styles.processEventBlock}>
                <View style={styles.headerRow}>
                  <Text style={styles.subLabel}>{idx + 1}投目</Text>
                  <TouchableOpacity
                    accessibilityRole="button"
                    style={styles.delPourBtn}
                    accessibilityLabel={String(idx + 1) + '投目を削除'}
                    onPress={() =>
                      confirmRemoval(String(idx + 1) + '投目', () =>
                        handleRemovePourRow(idx),
                      )
                    }
                  >
                    <Text style={styles.delPourBtnText}>×</Text>
                  </TouchableOpacity>
                </View>
                <View style={styles.pourEditRow}>
                  <View style={styles.pourField}>
                    <Text style={styles.pourFieldLabel}>開始(秒)</Text>
                    <TextInput
                      style={styles.pourInput}
                      keyboardType="numeric"
                      accessibilityLabel={String(idx + 1) + '投目の開始秒'}
                      value={row.startSecText}
                      onChangeText={v =>
                        handleChangePourField(idx, 'startSecText', v)
                      }
                    />
                  </View>
                  <View style={styles.pourField}>
                    <Text style={styles.pourFieldLabel}>終了(秒)</Text>
                    <TextInput
                      style={styles.pourInput}
                      keyboardType="numeric"
                      accessibilityLabel={String(idx + 1) + '投目の終了秒'}
                      value={row.endSecText}
                      onChangeText={v =>
                        handleChangePourField(idx, 'endSecText', v)
                      }
                    />
                  </View>
                  <View style={styles.pourField}>
                    <Text style={styles.pourFieldLabel}>注湯(g)</Text>
                    <TextInput
                      style={styles.pourInput}
                      keyboardType="numeric"
                      accessibilityLabel={String(idx + 1) + '投目の注湯量'}
                      value={row.gramsText}
                      onChangeText={v =>
                        handleChangePourField(idx, 'gramsText', v)
                      }
                    />
                  </View>
                </View>
              </View>
            ))
          )}

          <TouchableOpacity
            accessibilityRole="button"
            style={styles.saveMiniBtn}
            accessibilityLabel="注湯記録の変更を保存"
            onPress={handleSavePourEvents}
          >
            <Text style={styles.saveMiniBtnText}>変更を保存</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }
  if (section === 'measurements')
    return (
      <View style={styles.customBeanBox}>
        <View style={styles.inlineInputsRow}>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>豆重量 (g)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={beanWeightText}
              onChangeText={setBeanWeightText}
              placeholder="例: 15.2"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>グラインド後粉 (g)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={groundsWeightText}
              onChangeText={setGroundsWeightText}
              placeholder="例: 15.0"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>挽き目</Text>
            <TextInput
              style={styles.textInput}
              value={grindSettingText}
              onChangeText={setGrindSettingText}
              placeholder="例: 24クリック"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>
        <View style={styles.inlineInputsRow}>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>抽出方式</Text>
            <TextInput
              style={styles.textInput}
              value={brewMethodText}
              onChangeText={setBrewMethodText}
              placeholder="例: 透過式 / 浸漬"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>フィルター</Text>
            <TextInput
              style={styles.textInput}
              value={filterTypeText}
              onChangeText={setFilterTypeText}
              placeholder="例: アバカ 01"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>水質</Text>
            <TextInput
              style={styles.textInput}
              value={waterProfileText}
              onChangeText={setWaterProfileText}
              placeholder="例: 軟水 40ppm"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>
        <View style={styles.inlineInputsRow}>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>抽出液重量 (g)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={beverageWeightText}
              onChangeText={setBeverageWeightText}
              placeholder="例: 215"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>TDS (%)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={tdsText}
              onChangeText={setTdsText}
              placeholder="例: 1.38"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="変更を保存"
          style={styles.saveMiniBtn}
          onPress={handleSaveExtendedDetails}
        >
          <Text style={styles.saveMiniBtnText}>変更を保存</Text>
        </TouchableOpacity>
      </View>
    );
  if (section === 'process') {
    return (
      <View>
        <View style={styles.sectionBox}>
          <View style={styles.headerRow}>
            <Text style={styles.subLabel}>
              再生位置 {clockText(currentPlaybackMs)} ・ 履歴 {editHistoryCount}
              件
            </Text>
            {!editingEventId && !showAddEventForm && (
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel="工程イベントを追加"
                style={styles.addPourBtn}
                onPress={handleOpenAddEventForm}
              >
                <Text style={styles.addPourBtnText}>＋ 工程を追加</Text>
              </TouchableOpacity>
            )}
          </View>

          {(showAddEventForm || editingEventId) && onSeekPlaybackMs && (
            <PlaybackSteps
              position={currentPlaybackMs}
              onSeek={onSeekPlaybackMs}
            />
          )}
          {showAddEventForm ? (
            <View style={styles.customBeanBox}>
              <Text style={styles.inputLabel}>工程を選択</Text>
              <View style={styles.chipWrap}>
                {BREW_PROCESS_EVENT_TYPES.map(evType => {
                  const selected = newEventType === evType;
                  return (
                    <TouchableOpacity
                      key={evType}
                      accessibilityRole="button"
                      style={[
                        styles.candidateChip,
                        selected && styles.candidateChipSelected,
                      ]}
                      onPress={() => setNewEventType(evType)}
                    >
                      <Text
                        style={[
                          styles.candidateChipText,
                          selected && styles.candidateChipTextSelected,
                        ]}
                      >
                        {stageTitle(getProcessEventJapaneseLabel(evType))}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              <View style={styles.inlineInputsRow}>
                <View style={styles.inputCol}>
                  <Text style={styles.inputLabel}>開始(秒)</Text>
                  <TextInput
                    style={styles.pourInput}
                    keyboardType="numeric"
                    accessibilityLabel="追加する工程の開始秒"
                    value={newEventStartSec}
                    onChangeText={setNewEventStartSec}
                  />
                </View>
                <View style={styles.inputCol}>
                  <Text style={styles.inputLabel}>終了(秒・任意)</Text>
                  <TextInput
                    style={styles.pourInput}
                    keyboardType="numeric"
                    value={newEventEndSec}
                    onChangeText={setNewEventEndSec}
                  />
                </View>
                <View style={styles.inputCol}>
                  <Text style={styles.inputLabel}>重量差分(g・任意)</Text>
                  <TextInput
                    style={styles.pourInput}
                    keyboardType="numeric"
                    value={newEventGrams}
                    onChangeText={setNewEventGrams}
                  />
                </View>
              </View>
              <View style={styles.beanToggleRow}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="現在再生位置を開始時刻に反映"
                  style={styles.candidateChip}
                  onPress={() =>
                    setNewEventStartSec(formatMsToSecText(currentPlaybackMs))
                  }
                >
                  <Text style={styles.candidateChipText}>
                    開始←現在位置 ({formatMsToSecText(currentPlaybackMs)}s)
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="現在再生位置を終了時刻に反映"
                  style={styles.candidateChip}
                  onPress={() =>
                    setNewEventEndSec(formatMsToSecText(currentPlaybackMs))
                  }
                >
                  <Text style={styles.candidateChipText}>
                    終了←現在位置 ({formatMsToSecText(currentPlaybackMs)}s)
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel="新しい工程イベントを保存"
                  style={styles.saveMiniBtn}
                  onPress={handleAddProcessEvent}
                >
                  <Text style={styles.saveMiniBtnText}>変更を保存</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {showAddEventForm ? null : activeProcessEvents.length === 0 ? (
            <Text style={styles.emptyHint}>工程はまだ記録されていません</Text>
          ) : (
            activeProcessEvents
              .filter(ev => !editingEventId || ev.eventId === editingEventId)
              .map(ev => {
                const label = getProcessEventJapaneseLabel(
                  ev.eventType,
                  ev.pourIndex,
                );
                const isEditing = editingEventId === ev.eventId;
                return (
                  <View key={ev.eventId} style={styles.processEventBlock}>
                    <View style={styles.eventRow}>
                      <TouchableOpacity
                        accessibilityRole="button"
                        style={styles.eventTime}
                        onPress={() => onSeekPlaybackMs?.(ev.startMs)}
                      >
                        <Text style={styles.subLabel}>
                          {clockText(ev.startMs)}　{stageTitle(label)}
                        </Text>
                      </TouchableOpacity>
                      {!isEditing && (
                        <>
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel={stageTitle(label) + 'を編集'}
                            style={styles.miniActionBtn}
                            onPress={() => handleStartEditProcessEvent(ev)}
                          >
                            <Text style={styles.miniActionText}>編集</Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel={stageTitle(label) + 'を削除'}
                            style={styles.delPourBtn}
                            onPress={() =>
                              confirmRemoval(stageTitle(label), () =>
                                handleDeleteProcessEvent(ev.eventId, label),
                              )
                            }
                          >
                            <Text style={styles.delPourBtnText}>×</Text>
                          </TouchableOpacity>
                        </>
                      )}
                    </View>
                    {isEditing ? (
                      <View style={styles.customBeanBox}>
                        <Text style={styles.inputLabel}>工程種別を変更</Text>
                        <View style={styles.chipWrap}>
                          {BREW_PROCESS_EVENT_TYPES.map(evType => {
                            const selected = editEventType === evType;
                            return (
                              <TouchableOpacity
                                key={evType}
                                accessibilityRole="button"
                                style={[
                                  styles.candidateChip,
                                  selected && styles.candidateChipSelected,
                                ]}
                                onPress={() => setEditEventType(evType)}
                              >
                                <Text
                                  style={[
                                    styles.candidateChipText,
                                    selected &&
                                      styles.candidateChipTextSelected,
                                  ]}
                                >
                                  {stageTitle(
                                    getProcessEventJapaneseLabel(evType),
                                  )}
                                </Text>
                              </TouchableOpacity>
                            );
                          })}
                        </View>
                        <View style={styles.inlineInputsRow}>
                          <View style={styles.inputCol}>
                            <Text style={styles.inputLabel}>開始(秒)</Text>
                            <TextInput
                              style={styles.pourInput}
                              keyboardType="numeric"
                              accessibilityLabel="工程の開始秒"
                              value={editEventStartSec}
                              onChangeText={setEditEventStartSec}
                            />
                          </View>
                          <View style={styles.inputCol}>
                            <Text style={styles.inputLabel}>終了(秒)</Text>
                            <TextInput
                              style={styles.pourInput}
                              keyboardType="numeric"
                              value={editEventEndSec}
                              onChangeText={setEditEventEndSec}
                            />
                          </View>
                          <View style={styles.inputCol}>
                            <Text style={styles.inputLabel}>重量差分(g)</Text>
                            <TextInput
                              style={styles.pourInput}
                              keyboardType="numeric"
                              value={editEventGrams}
                              onChangeText={setEditEventGrams}
                            />
                          </View>
                        </View>
                        <View style={styles.beanToggleRow}>
                          <TouchableOpacity
                            accessibilityRole="button"
                            style={styles.candidateChip}
                            onPress={() =>
                              setEditEventStartSec(
                                formatMsToSecText(currentPlaybackMs),
                              )
                            }
                          >
                            <Text style={styles.candidateChipText}>
                              開始←現在位置
                            </Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            accessibilityRole="button"
                            style={styles.candidateChip}
                            onPress={() =>
                              setEditEventEndSec(
                                formatMsToSecText(currentPlaybackMs),
                              )
                            }
                          >
                            <Text style={styles.candidateChipText}>
                              終了←現在位置
                            </Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel="編集した工程イベントを保存"
                            style={styles.saveMiniBtn}
                            onPress={() =>
                              handleSaveEditProcessEvent(ev.eventId)
                            }
                          >
                            <Text style={styles.saveMiniBtnText}>
                              変更を保存
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    ) : null}
                  </View>
                );
              })
          )}
        </View>
      </View>
    );
  }

  const beanEditor = (
    <>
      {/* 1. 豆マスタ選択・OCR低信頼度手動確定 */}
      <View style={styles.sectionBox}>
        <View style={styles.headerRow}>
          <Text style={styles.sectionTitle}>読み取り結果</Text>
          {needsBeanConfirm ? (
            <View style={styles.warnBadge}>
              <Text style={styles.warnBadgeText}>
                {session.beans.status === 'unrecognized' &&
                !session.beanSnapshot?.rawOcrLines.length
                  ? '未入力'
                  : '要確認'}
              </Text>
            </View>
          ) : (
            <View style={styles.okBadge}>
              <Text style={styles.okBadgeText}>確定済み</Text>
            </View>
          )}
        </View>

        <Text style={styles.subLabel}>{beanTitle(session)}</Text>
        {ocrCandidates.length > 0 ? (
          <View style={styles.candidateGroup}>
            <Text style={styles.subLabel}>以前の記録にある候補</Text>
            <View style={styles.chipWrap}>
              {ocrCandidates.map(cand => {
                const entry = catalog.find(c => c.id === cand.catalogId);
                if (!entry) {
                  return null;
                }
                const isSelected = session.beans.catalogId === entry.id;
                return (
                  <TouchableOpacity
                    accessibilityRole="button"
                    key={cand.catalogId}
                    style={[
                      styles.candidateChip,
                      isSelected && styles.candidateChipSelected,
                    ]}
                    onPress={() => handleSelectCatalogBean(entry)}
                  >
                    <Text
                      style={[
                        styles.candidateChipText,
                        isSelected && styles.candidateChipTextSelected,
                      ]}
                    >
                      {cand.displaySummary}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={styles.beanToggleRow}>
          {legacyCatalog ? (
            <TouchableOpacity
              accessibilityRole="button"
              style={styles.catalogToggleBtn}
              onPress={() => setShowAllCatalog(prev => !prev)}
            >
              <Text style={styles.catalogToggleText}>
                {showAllCatalog
                  ? '▲ 登録済み商品カタログを閉じる'
                  : '▼ 登録済み商品カタログから選択'}
              </Text>
            </TouchableOpacity>
          ) : null}
        </View>
        {legacyCatalog && showAllCatalog ? (
          <View style={styles.chipWrap}>
            {catalog.map(entry => {
              const isSelected = session.beans.catalogId === entry.id;
              return (
                <TouchableOpacity
                  accessibilityRole="button"
                  key={entry.id}
                  style={[
                    styles.candidateChip,
                    isSelected && styles.candidateChipSelected,
                  ]}
                  onPress={() => handleSelectCatalogBean(entry)}
                >
                  <Text
                    style={[
                      styles.candidateChipText,
                      isSelected && styles.candidateChipTextSelected,
                    ]}
                  >
                    {entry.displaySummary}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        <View style={styles.customBeanBox}>
          <Text style={styles.subLabel}>
            ロースターと農園は候補から選択してください。どちらも空欄で保存できます。
          </Text>
          <Text style={styles.inputLabel}>ロースター名</Text>
          <TextInput
            style={styles.textInput}
            accessibilityLabel="ロースター名"
            autoCorrect={false}
            value={customRoasterText}
            placeholder="名称・別名で検索"
            placeholderTextColor={APP_THEME.textMuted}
            onFocus={() => setFocusedSearch('roaster')}
            onChangeText={value => {
              setCustomRoasterText(value);
              setPickedRoasterId(null);
              setLocationId(null);
              setFocusedSearch('roaster');
            }}
          />
          {customRoasterText.trim() &&
          (!checked.roasterValid ||
            (focusedSearch === 'roaster' && !pickedRoasterId)) ? (
            <View style={styles.candidateGroup}>
              <Text accessibilityLiveRegion="polite" style={styles.subLabel}>
                {matchedRoasters.length ? '候補から選択' : '該当なし'}
              </Text>
              {matchedRoasters.map(r => {
                const primary = recordRoasterLocations(r.id)[0];
                return (
                  <TouchableOpacity
                    key={r.id}
                    accessibilityRole="button"
                    accessibilityLabel={r.name}
                    style={styles.candidateChip}
                    onPress={() => {
                      setCustomRoasterText(r.name);
                      setPickedRoasterId(r.id);
                      setLocationId(
                        r.id === session.roaster.id
                          ? session.roaster.locationId ?? primary.id
                          : primary.id,
                      );
                      setFocusedSearch(null);
                    }}
                  >
                    <Text style={styles.candidateChipText}>{r.name}</Text>
                    <Text style={styles.subLabel}>
                      {[r.nameJa, primary.region, primary.city]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : null}
          {roasterLocations.length > 0 && (
            <View style={styles.candidateGroup}>
              <Text style={styles.inputLabel}>地図に表示する店舗</Text>
              <View style={styles.chipWrap}>
                {roasterLocations.map(loc => {
                  const active = checked.location?.id === loc.id;
                  return (
                    <TouchableOpacity
                      key={loc.id}
                      accessibilityRole="button"
                      accessibilityLabel={loc.name}
                      accessibilityState={{ selected: active }}
                      style={[
                        styles.candidateChip,
                        active && styles.candidateChipSelected,
                      ]}
                      onPress={() => setLocationId(loc.id)}
                    >
                      <Text
                        style={[
                          styles.candidateChipText,
                          active && styles.candidateChipTextSelected,
                        ]}
                      >
                        {loc.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          )}
          <Text style={styles.inputLabel}>{originLabel}</Text>
          <TextInput
            style={styles.textInput}
            accessibilityLabel={originLabel}
            autoCorrect={false}
            value={customFarmText}
            placeholder={
              otherOrigins
                ? '地域・精製所・組合で検索'
                : '農園名・生産者名で検索'
            }
            placeholderTextColor={APP_THEME.textMuted}
            onFocus={() => setFocusedSearch('farm')}
            onChangeText={value => {
              setCustomFarmText(value);
              setPickedOriginId(null);
              setFocusedSearch('farm');
            }}
          />
          {customFarmText.trim() &&
          (!checked.farmValid ||
            (focusedSearch === 'farm' && !pickedOriginId)) ? (
            <View style={styles.candidateGroup}>
              <Text accessibilityLiveRegion="polite" style={styles.subLabel}>
                {matchedOrigins.length ? '候補から選択' : '該当なし'}
              </Text>
              {matchedOrigins.map(o => {
                const country =
                  getDefaultCoffeeMasterIndex().countriesByCode.get(
                    o.countryCode,
                  );
                return (
                  <TouchableOpacity
                    key={o.id}
                    accessibilityRole="button"
                    accessibilityLabel={
                      otherOrigins
                        ? [
                            o.name,
                            country?.nameJa,
                            o.region,
                            ...o.producers.map(p => p.name),
                          ]
                            .filter(Boolean)
                            .join('、')
                        : o.name
                    }
                    style={styles.candidateChip}
                    onPress={() => {
                      setCustomFarmText(o.name);
                      setPickedOriginId(o.id);
                      setCustomCountryText(country?.name ?? o.countryCode);
                      setCustomRegionText(
                        [o.region, o.subRegion].filter(Boolean).join(' / '),
                      );
                      setFocusedSearch(null);
                    }}
                  >
                    <Text style={styles.candidateChipText}>{o.name}</Text>
                    <Text style={styles.subLabel}>
                      {[
                        o.type === 'cooperative'
                          ? '組合'
                          : ['washing_station', 'factory', 'mill'].includes(
                              o.type,
                            )
                          ? '精製所'
                          : null,
                        country?.nameJa,
                        o.region,
                        o.subRegion,
                        ...o.producers.map(p => p.name),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : null}
          <TouchableOpacity
            accessibilityRole="button"
            style={styles.catalogToggleBtn}
            onPress={() => setOtherOrigins(value => !value)}
          >
            <Text style={styles.catalogToggleText}>
              {otherOrigins ? '農園・生産者を検索' : '地域・精製所・組合を検索'}
            </Text>
          </TouchableOpacity>
          <View style={styles.inlineInputsRow}>
            <View style={styles.inputColWide}>
              <Text style={styles.inputLabel}>豆名・銘柄</Text>
              <TextInput
                style={styles.textInput}
                value={customBeanText}
                onChangeText={setCustomBeanText}
                placeholder="例: Colombia Huila Pink Bourbon"
                placeholderTextColor={APP_THEME.textMuted}
              />
            </View>
          </View>
          <View style={styles.inlineInputsRow}>
            <View style={styles.inputCol}>
              <Text style={styles.inputLabel}>産地国</Text>
              <TextInput
                style={styles.textInput}
                value={customCountryText}
                onChangeText={setCustomCountryText}
                placeholder="例: Colombia"
                placeholderTextColor={APP_THEME.textMuted}
              />
            </View>
            <View style={styles.inputCol}>
              <Text style={styles.inputLabel}>精製方法</Text>
              <TextInput
                style={styles.textInput}
                value={customProcessText}
                onChangeText={setCustomProcessText}
                placeholder="例: Washed / Natural"
                placeholderTextColor={APP_THEME.textMuted}
              />
            </View>
          </View>
          <View style={styles.inlineInputsRow}>
            {(
              [
                ['生産地域', customRegionText, setCustomRegionText],
                ['品種', customVarietyText, setCustomVarietyText],
                ['焙煎度', customRoastLevelText, setCustomRoastLevelText],
              ] as const
            ).map(([label, value, setValue]) => (
              <View key={label} style={styles.inputColWide}>
                <Text style={styles.inputLabel}>{label}</Text>
                <TextInput
                  style={styles.textInput}
                  value={value}
                  onChangeText={setValue}
                />
              </View>
            ))}
          </View>
          {!canSaveBean && (
            <Text style={styles.subLabel}>
              候補を選ぶか、未選択の入力を消してください。
            </Text>
          )}
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="豆情報を保存"
            disabled={!canSaveBean}
            accessibilityState={{ disabled: !canSaveBean }}
            style={[styles.saveMiniBtn, !canSaveBean && styles.disabledSave]}
            onPress={handleSaveCustomBean}
          >
            <Text style={styles.saveMiniBtnText}>豆情報を保存</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* 4. 購入豆スナップショット詳細（焙煎日・購入日） */}
      <View style={styles.sectionBox}>
        <Text style={styles.sectionTitle}>焙煎日・購入日</Text>
        <View style={styles.inlineInputsRow}>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>焙煎日</Text>
            <TextInput
              style={styles.textInput}
              value={roastDateText}
              onChangeText={setRoastDateText}
              placeholder="YYYY-MM-DD"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>購入日</Text>
            <TextInput
              style={styles.textInput}
              value={purchaseDateText}
              onChangeText={setPurchaseDateText}
              placeholder="YYYY-MM-DD"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="焙煎日・購入日を保存"
          style={styles.saveMiniBtn}
          onPress={handleSaveBeanSnapshotDetails}
        >
          <Text style={styles.saveMiniBtnText}>焙煎日・購入日を保存</Text>
        </TouchableOpacity>
      </View>
    </>
  );
  const recipeEditor = (
    <>
      {/* 2. レシピ & 器具の事後修正 */}
      <View style={styles.sectionBox}>
        <Text style={styles.sectionTitle}>粉量・湯量・器具</Text>
        <View style={styles.inlineInputsRow}>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>粉量 (g)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={doseText}
              onChangeText={setDoseText}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>総湯量 (g)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={waterText}
              onChangeText={setWaterText}
            />
          </View>
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>湯温 (℃)</Text>
            <TextInput
              style={styles.numInput}
              keyboardType="numeric"
              value={tempText}
              onChangeText={setTempText}
            />
          </View>
        </View>

        <View style={styles.inlineInputsRow}>
          <View style={styles.inputColWide}>
            <Text style={styles.inputLabel}>グラインダー</Text>
            <TextInput
              style={styles.textInput}
              value={millText}
              onChangeText={setMillText}
              placeholder="例: Comandante C40"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputColWide}>
            <Text style={styles.inputLabel}>ドリッパー</Text>
            <TextInput
              style={styles.textInput}
              value={dripperText}
              onChangeText={setDripperText}
              placeholder="例: HARIO V60 01"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>

        <TouchableOpacity
          accessibilityRole="button"
          style={styles.saveMiniBtn}
          onPress={handleSaveRecipeAndEquipment}
        >
          <Text style={styles.saveMiniBtnText}>レシピ・器具を保存</Text>
        </TouchableOpacity>
      </View>
    </>
  );
  return section === 'beans' ? beanEditor : recipeEditor;
}

const makeStyles = (APP_THEME: Palette) =>
  StyleSheet.create({
    root: {
      gap: 10,
    },
    sectionBox: { gap: 12, paddingVertical: 8 },
    eventRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    eventTime: { flex: 1, minHeight: 44, justifyContent: 'center' },
    headerRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    sectionTitle: {
      color: APP_THEME.textMuted,
      fontSize: 17,
      fontWeight: '800',
      letterSpacing: 1,
    },
    warnBadge: {
      backgroundColor: APP_THEME.surface2,
      borderWidth: 1,
      borderColor: APP_THEME.cobaltLight,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 8,
    },
    warnBadgeText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    okBadge: {
      backgroundColor: 'rgba(198, 243, 74, 0.14)',
      borderWidth: 1,
      borderColor: APP_THEME.cobaltLight,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 8,
    },
    okBadgeText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    candidateGroup: {
      gap: 4,
    },
    subLabel: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '700',
    },
    chipWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    candidateChip: {
      justifyContent: 'center',
      minHeight: 44,
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      paddingHorizontal: 8,
      paddingVertical: 5,
      borderRadius: 8,
    },
    candidateChipSelected: {
      backgroundColor: APP_THEME.cobalt,
      borderColor: APP_THEME.cobaltLight,
    },
    candidateChipText: {
      color: APP_THEME.beige,
      fontSize: 17,
      fontWeight: '700',
    },
    candidateChipTextSelected: {
      color: '#FFFFFF',
      fontWeight: '800',
    },
    beanToggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 14,
    },
    catalogToggleBtn: {
      minHeight: 44,
      justifyContent: 'center',
      alignSelf: 'flex-start',
      paddingVertical: 3,
    },
    catalogToggleText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    customBeanToggleText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    customBeanBox: {
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 5,
      padding: 8,
      gap: 7,
    },
    inlineInputsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    inputCol: {
      flexGrow: 1,
      flexBasis: 114,
      gap: 2,
    },
    inputColWide: {
      flexGrow: 1,
      flexBasis: 145,
      gap: 2,
    },
    inputLabel: {
      color: APP_THEME.textMuted,
      fontSize: 17,
      fontWeight: '700',
    },
    numInput: {
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 5,
      color: APP_THEME.ivory,
      fontSize: 17,
      fontFamily: 'Courier',
    },
    textInput: {
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 5,
      color: APP_THEME.ivory,
      fontSize: 17,
    },
    disabledSave: { opacity: 0.45 },
    saveMiniBtn: {
      minHeight: 44,
      justifyContent: 'center',
      alignSelf: 'flex-start',
      backgroundColor: APP_THEME.cobalt,
      paddingHorizontal: 11,
      paddingVertical: 5,
      borderRadius: 8,
    },
    saveMiniBtnText: {
      color: APP_THEME.onCobalt,
      fontSize: 17,
      fontWeight: '800',
    },
    addPourBtn: {
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.cobalt,
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 8,
    },
    addPourBtnText: {
      color: '#FFFFFF',
      fontSize: 17,
      fontWeight: '800',
    },
    emptyHint: {
      color: APP_THEME.textMuted,
      fontSize: 17,
    },
    pourEditRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'flex-end',
      gap: 6,
    },
    processEventBlock: {
      gap: 6,
      borderBottomWidth: 1,
      borderBottomColor: APP_THEME.edge,
      paddingBottom: 6,
    },
    miniActionBtn: {
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 8,
      paddingHorizontal: 7,
      paddingVertical: 4,
    },
    miniActionText: {
      color: APP_THEME.cobaltLight,
      fontSize: 17,
      fontWeight: '800',
    },
    pourField: {
      flexGrow: 1,
      flexBasis: 75,
      gap: 2,
    },
    pourFieldLabel: {
      color: APP_THEME.textMuted,
      fontSize: 17,
    },
    pourInput: {
      minHeight: 44,
      justifyContent: 'center',
      backgroundColor: APP_THEME.surface0,
      borderWidth: 1,
      borderColor: APP_THEME.edge,
      borderRadius: 8,
      paddingHorizontal: 6,
      paddingVertical: 4,
      color: APP_THEME.ivory,
      fontSize: 17,
      fontFamily: 'Courier',
    },
    delPourBtn: {
      width: 44,
      height: 44,
      borderRadius: 8,
      backgroundColor: 'rgba(229, 75, 53, 0.2)',
      borderWidth: 1,
      borderColor: APP_THEME.vermilion,
      alignItems: 'center',
      justifyContent: 'center',
    },
    delPourBtnText: {
      color: APP_THEME.vermilion,
      fontSize: 17,
      fontWeight: '800',
    },
  });

const useStyles = createThemedStyles(makeStyles);
