import {
  applyCustomBeanToSession,
  createTrackedValue,
  updateSessionRoasterLocation,
  type BrewSession,
  type CustomBeanRegistrationInput,
} from './brewSession';
import {
  findOriginById,
  findRoasterById,
  getDefaultCoffeeMasterIndex,
  getRoasterLocationsByRoasterId,
  originToGeoLocation,
  roasterLocationToGeoLocation,
  searchOrigins,
  searchRoasters,
} from './coffeeMaster';

export interface BeanSelection {
  roasterId: string | null;
  originId: string | null;
  locationId: string | null;
  roasterName: string;
  farmName: string;
}

export function recordRoasterLocations(id: string | null) {
  return id
    ? getRoasterLocationsByRoasterId(id).filter(loc =>
        roasterLocationToGeoLocation(loc),
      )
    : [];
}

export function recordRoasters(query: string) {
  if (!query.trim()) return [];
  return searchRoasters(query, Infinity)
    .filter(r => recordRoasterLocations(r.id).length > 0)
    .slice(0, 8);
}

export function recordOrigins(query: string, farmsOnly: boolean) {
  if (!query.trim()) return [];
  return searchOrigins(query, Infinity)
    .filter(o => (o.type === 'farm' || o.type === 'estate') === farmsOnly)
    .filter(o => originToGeoLocation(o.id))
    .slice(0, 8);
}

// Unchanged legacy/OCR values can be retained, but cannot be entered as a new link.
export function checkBeanSelection(session: BrewSession, draft: BeanSelection) {
  const keepRoaster =
    session.roaster.id === draft.roasterId &&
    draft.roasterName ===
      (session.roaster.name === '未登録ロースター'
        ? ''
        : session.roaster.name) &&
    draft.locationId === (session.roaster.locationId ?? null);
  const keepFarm =
    session.farm.id === draft.originId &&
    draft.farmName ===
      (session.farm.name === '未登録農園' ? '' : session.farm.name);
  const roaster = draft.roasterId ? findRoasterById(draft.roasterId) : null;
  const origin = draft.originId ? findOriginById(draft.originId) : null;
  const locations = recordRoasterLocations(roaster?.id ?? null);
  const location = draft.locationId
    ? locations.find(l => l.id === draft.locationId)
    : locations.find(l => l.isPrimary) ?? locations[0];
  const farmLocation = origin ? originToGeoLocation(origin.id) : null;
  const roasterValid =
    keepRoaster ||
    (roaster
      ? roaster.name === draft.roasterName && !!location
      : !draft.roasterName.trim() && !draft.roasterId && !draft.locationId);
  const farmValid =
    keepFarm ||
    (origin
      ? origin.name === draft.farmName && !!farmLocation
      : !draft.farmName.trim() && !draft.originId);
  return {
    keepRoaster,
    keepFarm,
    roasterValid,
    farmValid,
    roaster,
    origin,
    location,
    farmLocation,
  };
}

export function saveRecordBean(
  session: BrewSession,
  input: CustomBeanRegistrationInput & BeanSelection,
): BrewSession | null {
  const checked = checkBeanSelection(session, input);
  if (!checked.roasterValid || !checked.farmValid) return null;
  const { keepRoaster, keepFarm, roaster, location, origin, farmLocation } =
    checked;
  const { beans } = session;
  if (
    keepFarm &&
    location &&
    session.roaster.id === input.roasterId &&
    session.roaster.name === input.roasterName &&
    input.beanName ===
      (beans.name === '未登録のコーヒー豆' ? '' : beans.name) &&
    input.country === (beans.country === 'UNKNOWN' ? '' : beans.country) &&
    (input.region ?? '') === (beans.region ?? '') &&
    (input.variety ?? '') === (beans.variety ?? '') &&
    (input.process ?? '') === (beans.process ?? '') &&
    (input.roastLevel ?? '') === (beans.roastLevel ?? '') &&
    !input.roastDate &&
    !input.purchaseDate &&
    !input.lotNumber
  ) {
    return keepRoaster
      ? session
      : updateSessionRoasterLocation(session, location);
  }
  const edited = applyCustomBeanToSession(session, input);
  const snapshot = edited.beanSnapshot;
  if (!snapshot) return null;
  const prev = session.beanSnapshot;
  const linkedRoaster = keepRoaster
    ? session.roaster
    : {
        id: roaster?.id ?? null,
        name: edited.roaster.name,
        locationId: location?.id ?? null,
        locationName: location?.name ?? null,
        location: roasterLocationToGeoLocation(location ?? null),
      };
  const farm = keepFarm
    ? session.farm
    : {
        id: origin?.id ?? null,
        name: edited.farm.name,
        location: farmLocation,
      };
  return {
    ...edited,
    roaster: linkedRoaster,
    farm,
    beans: { ...edited.beans, variety: input.variety?.trim() || null },
    beanSnapshot: {
      ...snapshot,
      masterDataVersion:
        keepRoaster && keepFarm
          ? snapshot.masterDataVersion
          : getDefaultCoffeeMasterIndex().metadata.dataVersion,
      roasterId: linkedRoaster.id,
      roasterLocationId: linkedRoaster.locationId ?? null,
      roasterName:
        keepRoaster && prev ? prev.roasterName : snapshot.roasterName,
      roasterLocationName:
        keepRoaster && prev
          ? prev.roasterLocationName
          : linkedRoaster.locationName
          ? createTrackedValue(linkedRoaster.locationName, 'user_entered', {
              confirmationStatus: 'edited',
            })
          : snapshot.roasterLocationName,
      originIds: keepFarm && prev ? prev.originIds : farm.id ? [farm.id] : [],
      farmOrProducer:
        keepFarm && prev ? prev.farmOrProducer : snapshot.farmOrProducer,
    },
  };
}
