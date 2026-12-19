import { NativeModules } from 'react-native';
import { logDiagnostic } from '../shared/diagnostics/diagnosticLogger';

/**
 * 画面方向制御サービス（UIUX.md §5 準拠）
 *
 * - CAMERA（撮影画面）: 横画面固定 (`landscape`)
 * - MEDIA（動画再生フルスクリーン時）: 縦横両対応 (`all-but-upside-down`)
 * - RECORD / MAP / SETTINGS: 縦画面基本 (`portrait`)
 *
 * 録画中に画面方向が意図せず変化して画角が崩れるのを防ぐ。
 */
export type ScreenOrientationPolicy =
  | 'landscape'
  | 'portrait'
  | 'all-but-upside-down';

export interface OrientationAdapter {
  setOrientationPolicy: (policy: ScreenOrientationPolicy) => Promise<boolean>;
}

interface NativeOrientationModule {
  setOrientationPolicy?: (policy: string) => Promise<boolean>;
}

function getNativeOrientationModule(): NativeOrientationModule | null {
  const mods = NativeModules as Record<string, unknown>;
  const candidate =
    mods.CameraView ?? mods.CameraViewModule ?? mods.CameraViewManager ?? null;
  return (candidate as NativeOrientationModule | null) ?? null;
}

export function createNativeOrientationAdapter(): OrientationAdapter {
  return {
    async setOrientationPolicy(
      policy: ScreenOrientationPolicy,
    ): Promise<boolean> {
      const mod = getNativeOrientationModule();
      if (!mod || typeof mod.setOrientationPolicy !== 'function') {
        return false;
      }
      return Boolean(await mod.setOrientationPolicy(policy));
    },
  };
}

let activeOrientationAdapter: OrientationAdapter =
  createNativeOrientationAdapter();

export function setOrientationAdapter(adapter: OrientationAdapter | null): void {
  activeOrientationAdapter = adapter ?? createNativeOrientationAdapter();
}

export function resolveOrientationPolicyForTab(
  tab: 'camera' | 'library' | 'map' | 'settings',
  options?: { readonly allowMediaLandscape?: boolean },
): ScreenOrientationPolicy {
  if (tab === 'camera') {
    return 'landscape';
  }
  if (tab === 'library' && options?.allowMediaLandscape) {
    return 'all-but-upside-down';
  }
  return 'portrait';
}

export async function applyScreenOrientationPolicy(
  policy: ScreenOrientationPolicy,
): Promise<boolean> {
  try {
    return await activeOrientationAdapter.setOrientationPolicy(policy);
  } catch (err) {
    logDiagnostic({
      category: 'camera',
      level: 'warn',
      code: 'orientation/apply-failed',
      message:
        err instanceof Error
          ? err.message
          : `画面方向 (${policy}) の適用に失敗しました。`,
    });
    return false;
  }
}
