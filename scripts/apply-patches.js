#!/usr/bin/env node
/**
 * ゼロ依存の冪等パッチ適用スクリプト（npm install / npm ci の postinstall で実行）
 * patches/*.patch を検証し、未適用の場合のみ自動適用する。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const patchesDir = path.join(rootDir, 'patches');

if (!fs.existsSync(patchesDir)) {
  process.exit(0);
}

const patchFiles = fs
  .readdirSync(patchesDir)
  .filter(name => name.endsWith('.patch'))
  .sort();

for (const fileName of patchFiles) {
  const patchPath = path.join(patchesDir, fileName);
  const patchContent = fs.readFileSync(patchPath, 'utf8');

  // 既に適用済みかを reverse dry-run で確認
  const alreadyApplied = spawnSync(
    'patch',
    ['-p1', '-R', '--dry-run', '--silent', '--fuzz=0'],
    {
      cwd: rootDir,
      input: patchContent,
      encoding: 'utf8',
    },
  );

  if (alreadyApplied.status === 0) {
    console.log(`[apply-patches] Already applied: ${fileName}`);
    continue;
  }

  // 未適用なら forward dry-run で安全確認してから適用
  const canApply = spawnSync(
    'patch',
    ['-p1', '--dry-run', '--silent', '--fuzz=0'],
    {
      cwd: rootDir,
      input: patchContent,
      encoding: 'utf8',
    },
  );

  if (canApply.status !== 0) {
    const verboseDryRun = spawnSync(
      'patch',
      ['-p1', '--dry-run', '--fuzz=0'],
      {
        cwd: rootDir,
        input: patchContent,
        encoding: 'utf8',
      },
    );
    console.error(
      `[apply-patches] ERROR: Failed dry-run for ${fileName} (target version mismatch or patch conflict):`,
      verboseDryRun.stdout || verboseDryRun.stderr || canApply.stderr || canApply.stdout,
    );
    process.exit(1);
  }

  const applyRes = spawnSync('patch', ['-p1', '--silent', '--fuzz=0'], {
    cwd: rootDir,
    input: patchContent,
    encoding: 'utf8',
  });

  if (applyRes.status !== 0) {
    console.error(
      `[apply-patches] Failed to apply ${fileName}:`,
      applyRes.stderr || applyRes.stdout,
    );
    process.exit(1);
  }
  console.log(`[apply-patches] Applied successfully: ${fileName}`);
}
