import React, { useEffect, useMemo, useState } from 'react';
import {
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
  applyBeanCatalogEntryToSession,
  applyCustomBeanToSession,
  applyMasterRoasterAndOriginToSession,
  BrewSession,
  BrewSessionPourEvent,
  deleteProcessEventByUser,
  updateSessionBeanSnapshotDetails,
  updateSessionEquipment,
  updateSessionPourEvents,
  updateSessionRecipe,
  updateSessionRoasterLocation,
} from '../../../domain/brewSession';
import { getProcessEventJapaneseLabel } from '../../../domain/brewVideoEdits';
import {
  getRoasterLocationsByRoasterId,
  OriginRecord,
  RoasterLocationRecord,
  RoasterRecord,
  searchOrigins,
  searchRoasters,
} from '../../../domain/coffeeMaster';
import { APP_THEME } from '../../../shared/theme';

export interface RecordMetadataEditorProps {
  session: BrewSession;
  onCommitUpdate: (updated: BrewSession, notice: string) => Promise<void>;
}

interface EditablePourRow {
  startSecText: string;
  endSecText: string;
  gramsText: string;
}

function formatMsToSecText(ms: number): string {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

function toEditablePours(
  pourEvents: readonly BrewSessionPourEvent[],
): EditablePourRow[] {
  return pourEvents.map(ev => ({
    startSecText: formatMsToSecText(ev.startMs),
    endSecText: ev.endMs !== null ? formatMsToSecText(ev.endMs) : '',
    gramsText: String(ev.pouredGrams),
  }));
}

/**
 * RECORD画面の非破壊・事後修正エディタ（設計書 §04.2・§05.3・§06.4・§07.2）
 * - OCR低信頼度時の候補リスト選択 & 全豆カタログ手動確定（MAP座標も連動更新）
 * - レシピ（粉量・総湯量・湯温）事後修正 & 比率自動再計算
 * - 投数タイムスタンプ（開始秒・終了秒）・注湯量の事後修正・追加・削除
 * - 使用器具（ミル・ドリッパー）の手動修正
 */
export function RecordMetadataEditor({
  session,
  onCommitUpdate,
}: RecordMetadataEditorProps): React.JSX.Element {
  const catalog = getDefaultBeanCatalog();

  const [showAllCatalog, setShowAllCatalog] = useState<boolean>(false);
  const [showMasterPicker, setShowMasterPicker] = useState<boolean>(false);
  const [showCustomBeanForm, setShowCustomBeanForm] = useState<boolean>(false);
  const [roasterSearchText, setRoasterSearchText] = useState<string>('');
  const [originSearchText, setOriginSearchText] = useState<string>('');
  const [pickedRoasterId, setPickedRoasterId] = useState<string | null>(
    session.roaster.id,
  );
  const [pickedOriginId, setPickedOriginId] = useState<string | null>(
    session.farm.id,
  );

  const roasterLocations = useMemo(
    () =>
      session.roaster.id
        ? getRoasterLocationsByRoasterId(session.roaster.id)
        : [],
    [session.roaster.id],
  );

  const matchedRoasters: readonly RoasterRecord[] = useMemo(
    () => searchRoasters(roasterSearchText, 8),
    [roasterSearchText],
  );

  const matchedOrigins: readonly OriginRecord[] = useMemo(
    () => searchOrigins(originSearchText, 8),
    [originSearchText],
  );
  const [customRoasterText, setCustomRoasterText] = useState<string>(
    session.roaster.name === '未登録ロースター' ? '' : session.roaster.name,
  );
  const [customBeanText, setCustomBeanText] = useState<string>(
    session.beans.name === '未登録のコーヒー豆' ? '' : session.beans.name,
  );
  const [customCountryText, setCustomCountryText] = useState<string>(
    session.beans.country === 'UNKNOWN' ? '' : session.beans.country,
  );
  const [customFarmText, setCustomFarmText] = useState<string>(
    session.farm.name === '未登録農園' ? '' : session.farm.name,
  );
  const [customProcessText, setCustomProcessText] = useState<string>(
    session.beans.process ?? '',
  );
  const [roastDateText, setRoastDateText] = useState<string>(
    session.beanSnapshot?.roastDate.value ?? '',
  );
  const [purchaseDateText, setPurchaseDateText] = useState<string>(
    session.beanSnapshot?.purchaseDate.value ?? '',
  );
  const [lotNumberText, setLotNumberText] = useState<string>(
    session.beanSnapshot?.lotNumber.value ?? '',
  );
  const [doseText, setDoseText] = useState<string>(
    session.recipe.doseGrams !== null ? String(session.recipe.doseGrams) : '',
  );
  const [waterText, setWaterText] = useState<string>(
    session.recipe.totalWaterGrams !== null
      ? String(session.recipe.totalWaterGrams)
      : '',
  );
  const [tempText, setTempText] = useState<string>(
    session.recipe.waterTempC !== null ? String(session.recipe.waterTempC) : '',
  );
  const [millText, setMillText] = useState<string>(session.equipment.mill.name);
  const [dripperText, setDripperText] = useState<string>(
    session.equipment.dripper.name,
  );
  const [pourRows, setPourRows] = useState<EditablePourRow[]>(() =>
    toEditablePours(session.pourEvents),
  );

  useEffect(() => {
    setDoseText(
      session.recipe.doseGrams !== null ? String(session.recipe.doseGrams) : '',
    );
    setWaterText(
      session.recipe.totalWaterGrams !== null
        ? String(session.recipe.totalWaterGrams)
        : '',
    );
    setTempText(
      session.recipe.waterTempC !== null
        ? String(session.recipe.waterTempC)
        : '',
    );
    setMillText(session.equipment.mill.name);
    setDripperText(session.equipment.dripper.name);
    setPourRows(toEditablePours(session.pourEvents));
    setCustomRoasterText(
      session.roaster.name === '未登録ロースター' ? '' : session.roaster.name,
    );
    setCustomBeanText(
      session.beans.name === '未登録のコーヒー豆' ? '' : session.beans.name,
    );
    setCustomCountryText(
      session.beans.country === 'UNKNOWN' ? '' : session.beans.country,
    );
    setCustomFarmText(
      session.farm.name === '未登録農園' ? '' : session.farm.name,
    );
    setCustomProcessText(session.beans.process ?? '');
    setRoastDateText(session.beanSnapshot?.roastDate.value ?? '');
    setPurchaseDateText(session.beanSnapshot?.purchaseDate.value ?? '');
    setLotNumberText(session.beanSnapshot?.lotNumber.value ?? '');
    setPickedRoasterId(session.roaster.id);
    setPickedOriginId(session.farm.id);
  }, [
    session.sessionId,
    session.recipe.doseGrams,
    session.recipe.totalWaterGrams,
    session.recipe.waterTempC,
    session.equipment.mill.name,
    session.equipment.dripper.name,
    session.pourEvents,
    session.roaster.id,
    session.roaster.name,
    session.beans.name,
    session.beans.country,
    session.beans.process,
    session.beanSnapshot?.roastDate.value,
    session.beanSnapshot?.purchaseDate.value,
    session.beanSnapshot?.lotNumber.value,
    session.farm.id,
    session.farm.name,
  ]);

  const needsBeanConfirm =
    session.beans.status !== 'detected' ||
    (session.beans.ocrConfidence !== null &&
      session.beans.ocrConfidence < 0.72);

  const ocrCandidates = session.beans.ocrCandidates ?? [];

  const handleSelectCatalogBean = async (entry: CoffeeBeanCatalogEntry) => {
    const updated = applyBeanCatalogEntryToSession(session, entry, 1.0);
    await onCommitUpdate(
      updated,
      `豆情報を「${entry.displaySummary}」へ確定しました（MAP座標も更新）`,
    );
    setShowAllCatalog(false);
    setShowCustomBeanForm(false);
  };

  const handleSelectRoasterLocation = async (loc: RoasterLocationRecord) => {
    const updated = updateSessionRoasterLocation(session, loc);
    const hasCoords = updated.roaster.location !== null;
    await onCommitUpdate(
      updated,
      hasCoords
        ? `ロースターMAPピンを「${loc.name}」へ変更しました`
        : `ロースター拠点を「${loc.name}」へ変更しました（座標未登録）`,
    );
  };

  const handleApplyMasterSelection = async () => {
    if (!pickedRoasterId && !pickedOriginId) {
      return;
    }
    const updated = applyMasterRoasterAndOriginToSession(session, {
      roasterId: pickedRoasterId,
      originId: pickedOriginId,
    });
    await onCommitUpdate(
      updated,
      `マスタから「${updated.beans.displaySummary}」を設定しました（拠点は下記から変更可能）`,
    );
    setShowMasterPicker(false);
  };

  const handleSaveCustomBean = async () => {
    const updated = applyCustomBeanToSession(session, {
      roasterName: customRoasterText,
      beanName: customBeanText,
      country: customCountryText,
      farmName: customFarmText,
      process: customProcessText,
    });
    await onCommitUpdate(
      updated,
      `カスタム豆「${updated.beans.displaySummary}」を session.json へ登録しました`,
    );
    setShowCustomBeanForm(false);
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
    await onCommitUpdate(
      updated,
      'レシピ・器具情報を session.json へ非破壊保存しました',
    );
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
        ? (Number.parseInt(last.endSecText || last.startSecText, 10) || 0) + 15
        : 0;
      return [
        ...prev,
        {
          startSecText: String(nextStartSec),
          endSecText: String(nextStartSec + 20),
          gramsText: '60',
        },
      ];
    });
  };

  const handleRemovePourRow = (index: number) => {
    setPourRows(prev => prev.filter((_, i) => i !== index));
  };

  const handleSavePourEvents = async () => {
    const parsed = pourRows.map(row => {
      const startSec = Number.parseFloat(row.startSecText);
      const endSec = Number.parseFloat(row.endSecText);
      const grams = Number.parseFloat(row.gramsText);
      return {
        startMs: Number.isFinite(startSec) ? Math.round(startSec * 1000) : 0,
        endMs:
          row.endSecText.trim() !== '' && Number.isFinite(endSec)
            ? Math.round(endSec * 1000)
            : null,
        pouredGrams: Number.isFinite(grams) ? grams : 0,
      };
    });

    const updated = updateSessionPourEvents(session, parsed);
    await onCommitUpdate(
      updated,
      `投数タイムスタンプ（全${updated.pourEvents.length}投）を session.json へ更新しました`,
    );
  };

  const handleSaveBeanSnapshotDetails = async () => {
    const updated = updateSessionBeanSnapshotDetails(session, {
      roastDate: roastDateText,
      purchaseDate: purchaseDateText,
      lotNumber: lotNumberText,
    });
    await onCommitUpdate(
      updated,
      '焙煎日・購入日・ロット情報を session.json へ保存しました',
    );
  };

  const handleDeleteProcessEvent = async (eventId: string, label: string) => {
    const updated = deleteProcessEventByUser(session, eventId);
    await onCommitUpdate(
      updated,
      `工程イベント「${label}」を削除しました（再解析でも復活しません）`,
    );
  };

  const activeProcessEvents = useMemo(
    () => (session.processEvents ?? []).filter(ev => !ev.deletedByUser),
    [session.processEvents],
  );
  const editHistoryCount = session.editHistory?.length ?? 0;

  return (
    <View style={styles.root}>
      {/* 1. 豆マスタ選択・OCR低信頼度手動確定 */}
      <View style={styles.sectionBox}>
        <View style={styles.headerRow}>
          <Text style={styles.sectionTitle}>
            BEAN CATALOG & OCR MANUAL CONFIRM
          </Text>
          {needsBeanConfirm ? (
            <View style={styles.warnBadge}>
              <Text style={styles.warnBadgeText}>低信頼度 / 手動確認推奨</Text>
            </View>
          ) : (
            <View style={styles.okBadge}>
              <Text style={styles.okBadgeText}>確定済み</Text>
            </View>
          )}
        </View>

        {ocrCandidates.length > 0 ? (
          <View style={styles.candidateGroup}>
            <Text style={styles.subLabel}>OCR複数フレーム集約 候補リスト:</Text>
            <View style={styles.chipWrap}>
              {ocrCandidates.map(cand => {
                const entry = catalog.find(c => c.id === cand.catalogId);
                if (!entry) {
                  return null;
                }
                const isSelected = session.beans.catalogId === entry.id;
                return (
                  <TouchableOpacity
                    key={cand.catalogId}
                    style={[
                      styles.candidateChip,
                      isSelected && styles.candidateChipSelected,
                    ]}
                    onPress={() => handleSelectCatalogBean(entry)}>
                    <Text
                      style={[
                        styles.candidateChipText,
                        isSelected && styles.candidateChipTextSelected,
                      ]}>
                      {cand.displaySummary} ({Math.round(cand.confidence * 100)}
                      %)
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* ロースター拠点（MAPピン位置）変更ピッカー */}
        {roasterLocations.length > 0 ? (
          <View style={styles.candidateGroup}>
            <Text style={styles.subLabel}>
              ロースター拠点（MAPピン位置）
              {roasterLocations.length > 1
                ? ' — 別店舗・焙煎所へ変更可能:'
                : ':'}
            </Text>
            <View style={styles.chipWrap}>
              {roasterLocations.map(loc => {
                const activeLocationId =
                  session.roaster.locationId ??
                  roasterLocations.find(l => l.isPrimary)?.id ??
                  roasterLocations[0]?.id;
                const isSelected = activeLocationId === loc.id;
                const hasCoords =
                  loc.location.precision !== 'unknown' &&
                  loc.location.latitude !== null &&
                  loc.location.longitude !== null;
                return (
                  <TouchableOpacity
                    key={loc.id}
                    accessibilityRole="button"
                    style={[
                      styles.candidateChip,
                      isSelected && styles.candidateChipSelected,
                    ]}
                    onPress={() => handleSelectRoasterLocation(loc)}>
                    <Text
                      style={[
                        styles.candidateChipText,
                        isSelected && styles.candidateChipTextSelected,
                      ]}>
                      {loc.name}
                      {loc.isPrimary ? ' [代表]' : ''}
                      {!hasCoords ? ' (座標未登録)' : ''}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={styles.beanToggleRow}>
          <TouchableOpacity
            style={styles.catalogToggleBtn}
            onPress={() => setShowMasterPicker(prev => !prev)}>
            <Text style={styles.catalogToggleText}>
              {showMasterPicker
                ? '▲ ロースター・農園マスタ検索を閉じる'
                : '▼ ロースター・農園マスタから選択'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.catalogToggleBtn}
            onPress={() => setShowAllCatalog(prev => !prev)}>
            <Text style={styles.catalogToggleText}>
              {showAllCatalog
                ? '▲ 登録済み商品カタログを閉じる'
                : '▼ 登録済み商品カタログから選択'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.catalogToggleBtn}
            onPress={() => setShowCustomBeanForm(prev => !prev)}>
            <Text style={styles.customBeanToggleText}>
              {showCustomBeanForm
                ? '▲ 自由入力フォームを閉じる'
                : '＋ カタログ外の豆を自由入力'}
            </Text>
          </TouchableOpacity>
        </View>

        {showMasterPicker ? (
          <View style={styles.customBeanBox}>
            <Text style={styles.inputLabel}>
              1. ロースター検索（coffee-master/ 登録済み）
            </Text>
            <TextInput
              style={styles.textInput}
              value={roasterSearchText}
              onChangeText={setRoasterSearchText}
              placeholder="例: PHILOCOFFEA / SAZA / GLITCH / 堀口"
              placeholderTextColor={APP_THEME.textMuted}
            />
            <View style={styles.chipWrap}>
              {matchedRoasters.map(r => {
                const selected = pickedRoasterId === r.id;
                return (
                  <TouchableOpacity
                    key={r.id}
                    style={[
                      styles.candidateChip,
                      selected && styles.candidateChipSelected,
                    ]}
                    onPress={() => setPickedRoasterId(r.id)}>
                    <Text
                      style={[
                        styles.candidateChipText,
                        selected && styles.candidateChipTextSelected,
                      ]}>
                      {r.nameJa ? `${r.name} (${r.nameJa})` : r.name}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <Text style={styles.inputLabel}>
              2. 農園・生産地検索（coffee-master/ 登録済み）
            </Text>
            <TextInput
              style={styles.textInput}
              value={originSearchText}
              onChangeText={setOriginSearchText}
              placeholder="例: Inmaculada / El Diviso / Alo / Huila"
              placeholderTextColor={APP_THEME.textMuted}
            />
            <View style={styles.chipWrap}>
              {matchedOrigins.map(o => {
                const selected = pickedOriginId === o.id;
                return (
                  <TouchableOpacity
                    key={o.id}
                    style={[
                      styles.candidateChip,
                      selected && styles.candidateChipSelected,
                    ]}
                    onPress={() => setPickedOriginId(o.id)}>
                    <Text
                      style={[
                        styles.candidateChipText,
                        selected && styles.candidateChipTextSelected,
                      ]}>
                      {o.nameJa ? `${o.name} (${o.nameJa})` : o.name} [{o.countryCode}]
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <TouchableOpacity
              style={styles.saveMiniBtn}
              onPress={handleApplyMasterSelection}>
              <Text style={styles.saveMiniBtnText}>
                選択したロースター・農園を適用（代表拠点を自動設定）
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {showAllCatalog ? (
          <View style={styles.chipWrap}>
            {catalog.map(entry => {
              const isSelected = session.beans.catalogId === entry.id;
              return (
                <TouchableOpacity
                  key={entry.id}
                  style={[
                    styles.candidateChip,
                    isSelected && styles.candidateChipSelected,
                  ]}
                  onPress={() => handleSelectCatalogBean(entry)}>
                  <Text
                    style={[
                      styles.candidateChipText,
                      isSelected && styles.candidateChipTextSelected,
                    ]}>
                    {entry.displaySummary}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        {showCustomBeanForm ? (
          <View style={styles.customBeanBox}>
            <View style={styles.inlineInputsRow}>
              <View style={styles.inputColWide}>
                <Text style={styles.inputLabel}>ロースター名</Text>
                <TextInput
                  style={styles.textInput}
                  value={customRoasterText}
                  onChangeText={setCustomRoasterText}
                  placeholder="例: Glitch Coffee"
                  placeholderTextColor={APP_THEME.textMuted}
                />
              </View>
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
                <Text style={styles.inputLabel}>農園・生産者</Text>
                <TextInput
                  style={styles.textInput}
                  value={customFarmText}
                  onChangeText={setCustomFarmText}
                  placeholder="例: Finca El Paraiso"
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
            <TouchableOpacity
              style={styles.saveMiniBtn}
              onPress={handleSaveCustomBean}>
              <Text style={styles.saveMiniBtnText}>
                カスタム豆情報を保存
              </Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>

      {/* 2. レシピ & 器具の事後修正 */}
      <View style={styles.sectionBox}>
        <Text style={styles.sectionTitle}>
          RECIPE & EQUIPMENT EDITOR（非破壊修正）
        </Text>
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
            <Text style={styles.inputLabel}>ミル（MILL）</Text>
            <TextInput
              style={styles.textInput}
              value={millText}
              onChangeText={setMillText}
              placeholder="例: Comandante C40"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
          <View style={styles.inputColWide}>
            <Text style={styles.inputLabel}>ドリッパー（DRIPPER）</Text>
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
          style={styles.saveMiniBtn}
          onPress={handleSaveRecipeAndEquipment}>
          <Text style={styles.saveMiniBtnText}>レシピ・器具を保存</Text>
        </TouchableOpacity>
      </View>

      {/* 3. 投数タイムスタンプ・注湯量の事後修正 */}
      <View style={styles.sectionBox}>
        <View style={styles.headerRow}>
          <Text style={styles.sectionTitle}>
            POUR TIMESTAMPS EDITOR（投数の事後修正）
          </Text>
          <TouchableOpacity
            style={styles.addPourBtn}
            onPress={handleAddPourRow}>
            <Text style={styles.addPourBtnText}>＋ 投数を追加</Text>
          </TouchableOpacity>
        </View>

        {pourRows.length === 0 ? (
          <Text style={styles.emptyHint}>
            「＋ 投数を追加」で1投目・2投目・3投目のタイムスタンプを手動登録できます
          </Text>
        ) : (
          pourRows.map((row, idx) => (
            <View key={idx} style={styles.pourEditRow}>
              <Text style={styles.pourIdxLabel}>#{idx + 1}</Text>
              <View style={styles.pourField}>
                <Text style={styles.pourFieldLabel}>開始(秒)</Text>
                <TextInput
                  style={styles.pourInput}
                  keyboardType="numeric"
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
                  value={row.gramsText}
                  onChangeText={v => handleChangePourField(idx, 'gramsText', v)}
                />
              </View>
              <TouchableOpacity
                style={styles.delPourBtn}
                onPress={() => handleRemovePourRow(idx)}>
                <Text style={styles.delPourBtnText}>×</Text>
              </TouchableOpacity>
            </View>
          ))
        )}

        <TouchableOpacity
          style={styles.saveMiniBtn}
          onPress={handleSavePourEvents}>
          <Text style={styles.saveMiniBtnText}>投数タイムスタンプを保存</Text>
        </TouchableOpacity>
      </View>

      {/* 4. 購入豆スナップショット詳細（焙煎日・購入日・ロット） */}
      <View style={styles.sectionBox}>
        <Text style={styles.sectionTitle}>
          BEAN SNAPSHOT DETAILS（焙煎日・購入日・ロット）
        </Text>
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
          <View style={styles.inputCol}>
            <Text style={styles.inputLabel}>ロット</Text>
            <TextInput
              style={styles.textInput}
              value={lotNumberText}
              onChangeText={setLotNumberText}
              placeholder="例: LOT-04"
              placeholderTextColor={APP_THEME.textMuted}
            />
          </View>
        </View>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel="焙煎日・購入日・ロットを保存"
          style={styles.saveMiniBtn}
          onPress={handleSaveBeanSnapshotDetails}>
          <Text style={styles.saveMiniBtnText}>焙煎日・購入日・ロットを保存</Text>
        </TouchableOpacity>
      </View>

      {/* 5. 24種工程タイムライン & 修正履歴（再解析保護） */}
      <View style={styles.sectionBox}>
        <View style={styles.headerRow}>
          <Text style={styles.sectionTitle}>
            PROCESS TIMELINE（24種工程・論理削除保護）
          </Text>
          <Text style={styles.subLabel}>修正履歴 {editHistoryCount}件</Text>
        </View>
        {activeProcessEvents.length === 0 ? (
          <Text style={styles.emptyHint}>
            記録された工程イベントはありません
          </Text>
        ) : (
          activeProcessEvents.map(ev => {
            const label = getProcessEventJapaneseLabel(
              ev.eventType,
              ev.pourIndex,
            );
            return (
              <View key={ev.eventId} style={styles.pourEditRow}>
                <Text style={styles.pourIdxLabel}>
                  {formatMsToSecText(ev.startMs)}s
                </Text>
                <Text style={styles.subLabel}>{label}</Text>
                <Text style={styles.emptyHint}>[{ev.source}]</Text>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={`${label} を削除`}
                  style={styles.delPourBtn}
                  onPress={() => handleDeleteProcessEvent(ev.eventId, label)}>
                  <Text style={styles.delPourBtnText}>×</Text>
                </TouchableOpacity>
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 10,
  },
  sectionBox: {
    backgroundColor: APP_THEME.surface2,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 6,
    padding: 10,
    gap: 7,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '800',
    letterSpacing: 1,
  },
  warnBadge: {
    backgroundColor: 'rgba(229, 75, 53, 0.2)',
    borderWidth: 1,
    borderColor: APP_THEME.vermilion,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
  },
  warnBadgeText: {
    color: APP_THEME.vermilion,
    fontSize: 8,
    fontWeight: '800',
  },
  okBadge: {
    backgroundColor: 'rgba(198, 243, 74, 0.14)',
    borderWidth: 1,
    borderColor: APP_THEME.acidLime,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 3,
  },
  okBadgeText: {
    color: APP_THEME.acidLime,
    fontSize: 8,
    fontWeight: '800',
  },
  candidateGroup: {
    gap: 4,
  },
  subLabel: {
    color: APP_THEME.beige,
    fontSize: 9,
    fontWeight: '700',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  candidateChip: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 4,
  },
  candidateChipSelected: {
    backgroundColor: APP_THEME.cobalt,
    borderColor: APP_THEME.cobaltLight,
  },
  candidateChipText: {
    color: APP_THEME.beige,
    fontSize: 9.5,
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
    alignSelf: 'flex-start',
    paddingVertical: 3,
  },
  catalogToggleText: {
    color: APP_THEME.cobaltLight,
    fontSize: 9.5,
    fontWeight: '800',
  },
  customBeanToggleText: {
    color: APP_THEME.acidLime,
    fontSize: 9.5,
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
    gap: 8,
  },
  inputCol: {
    flex: 1,
    gap: 2,
  },
  inputColWide: {
    flex: 1,
    gap: 2,
  },
  inputLabel: {
    color: APP_THEME.textMuted,
    fontSize: 8.5,
    fontWeight: '700',
  },
  numInput: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    color: APP_THEME.ivory,
    fontSize: 11,
    fontFamily: 'Courier',
  },
  textInput: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    color: APP_THEME.ivory,
    fontSize: 10.5,
  },
  saveMiniBtn: {
    alignSelf: 'flex-start',
    backgroundColor: APP_THEME.beige,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 4,
  },
  saveMiniBtnText: {
    color: APP_THEME.black,
    fontSize: 9.5,
    fontWeight: '800',
  },
  addPourBtn: {
    backgroundColor: APP_THEME.cobalt,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 3,
  },
  addPourBtnText: {
    color: '#FFFFFF',
    fontSize: 8.5,
    fontWeight: '800',
  },
  emptyHint: {
    color: APP_THEME.textMuted,
    fontSize: 9.5,
  },
  pourEditRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
  },
  pourIdxLabel: {
    color: APP_THEME.acidLime,
    fontSize: 10,
    fontWeight: '800',
    fontFamily: 'Courier',
    width: 24,
    paddingBottom: 7,
  },
  pourField: {
    flex: 1,
    gap: 2,
  },
  pourFieldLabel: {
    color: APP_THEME.textMuted,
    fontSize: 8,
  },
  pourInput: {
    backgroundColor: APP_THEME.surface0,
    borderWidth: 1,
    borderColor: APP_THEME.edge,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 4,
    color: APP_THEME.ivory,
    fontSize: 10.5,
    fontFamily: 'Courier',
  },
  delPourBtn: {
    width: 26,
    height: 28,
    borderRadius: 4,
    backgroundColor: 'rgba(229, 75, 53, 0.2)',
    borderWidth: 1,
    borderColor: APP_THEME.vermilion,
    alignItems: 'center',
    justifyContent: 'center',
  },
  delPourBtnText: {
    color: APP_THEME.vermilion,
    fontSize: 13,
    fontWeight: '800',
  },
});
