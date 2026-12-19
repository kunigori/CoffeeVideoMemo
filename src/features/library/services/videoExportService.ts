import { NativeModules } from 'react-native';
import {
  BrewSession,
  buildExportOverlayKeyframes,
} from '../../../domain/brewSession';

export type VideoExportState =
  | 'idle'
  | 'preparing'
  | 'rendering'
  | 'completed'
  | 'error';

export interface VideoExportResult {
  readonly exportedPath: string;
  readonly savedToPhotoLibrary: boolean;
}

export interface VideoExportAdapter {
  exportComposedVideo: (
    videoPath: string,
    overlaySpecJson: string,
    sessionId: string,
  ) => Promise<string>;
}

interface NativeVideoExportModule {
  exportComposedVideo?: (
    videoPath: string,
    overlaySpecJson: string,
    sessionId: string,
  ) => Promise<string>;
}

function getNativeVideoExportModule(): NativeVideoExportModule | null {
  const modules = NativeModules as Record<string, unknown>;
  const candidate =
    modules.CameraView ??
    modules.CameraViewModule ??
    modules.CameraViewManager ??
    null;
  return (candidate as NativeVideoExportModule | null) ?? null;
}

export function createNativeVideoExportAdapter(): VideoExportAdapter {
  return {
    async exportComposedVideo(videoPath, overlaySpecJson, sessionId) {
      const mod = getNativeVideoExportModule();
      if (!mod || typeof mod.exportComposedVideo !== 'function') {
        throw new Error(
          'オフライン動画書き出しブリッジ (exportComposedVideo) が未リンクです。ネイティブ再ビルドを行ってください。',
        );
      }
      return mod.exportComposedVideo(videoPath, overlaySpecJson, sessionId);
    },
  };
}

let activeVideoExportAdapter: VideoExportAdapter =
  createNativeVideoExportAdapter();

export function setVideoExportAdapter(
  adapter: VideoExportAdapter | null,
): void {
  activeVideoExportAdapter = adapter ?? createNativeVideoExportAdapter();
}

/**
 * 原本動画 (video.mp4) は一切上書きせず、JSONタイムラインから生成した
 * Stagger Animation オーバーレイ設計図を焼き込んだ公開用動画 (export.mp4) を書き出す（設計書 §08.3）。
 */
export async function exportBrewSessionVideo(
  session: BrewSession,
): Promise<VideoExportResult> {
  const sourcePath = session.video.localPath?.trim();
  if (!sourcePath) {
    throw new Error('書き出し元の原本動画パスが存在しません。');
  }

  const overlaySpec = buildExportOverlayKeyframes(session);
  const specJson = JSON.stringify(overlaySpec);
  const exportedPath = await activeVideoExportAdapter.exportComposedVideo(
    sourcePath,
    specJson,
    session.sessionId,
  );

  if (!exportedPath || exportedPath.trim() === '') {
    throw new Error('書き出し動画パスの取得に失敗しました。');
  }

  return {
    exportedPath,
    savedToPhotoLibrary: false,
  };
}
