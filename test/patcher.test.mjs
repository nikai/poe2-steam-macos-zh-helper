import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeBundle, encodeRawBundle } from '../src/bundle.mjs';
import { isCompatibleDatcl64Table } from '../src/dat.mjs';
import { murmurPath, parseIndexFile } from '../src/index-file.mjs';
import { applyPatch, checkStatus, restorePatch, sha256File } from '../src/patcher.mjs';

function makeDatcl64(rowsData) {
  const stringOffsets = [];
  const stringChunks = [Buffer.alloc(8, 0xbb)];
  let cursor = 8;
  for (const text of rowsData) {
    stringOffsets.push(cursor);
    const buf = Buffer.alloc((text.length + 1) * 4);
    for (let i = 0; i < text.length; i++) {
      buf.writeUInt32LE(text.codePointAt(i), i * 4);
    }
    stringChunks.push(buf);
    cursor += buf.length;
  }
  const fixed = Buffer.alloc(4 + rowsData.length * 8);
  fixed.writeUInt32LE(rowsData.length, 0);
  for (let i = 0; i < rowsData.length; i++) {
    fixed.writeBigUInt64LE(BigInt(stringOffsets[i]), 4 + i * 8);
  }
  return Buffer.concat([fixed, ...stringChunks]);
}

function buildPathBlock(paths) {
  const parts = [];
  for (const p of paths) {
    const idx = Buffer.alloc(4);
    idx.writeUInt32LE(1, 0);
    parts.push(idx, Buffer.from(p, 'utf8'), Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

function createSyntheticSteamGameDir({
  initialConfig = '\ufeff[DISPLAY]\r\nfullscreen=true\r\n',
  steamStateFlags = null,
  japaneseCsdText = '最大ライフ +{0}',
} = {}) {
  const outer = mkdtempSync(join(tmpdir(), 'poe2-steam-fixture-'));
  const steamAppsDir = join(outer, 'steamapps');
  const root = join(steamAppsDir, 'common', 'Path of Exile 2');
  const bundlesDir = join(root, 'Bundles2');
  const prefsDir = join(root, 'Preferences');
  mkdirSync(bundlesDir, { recursive: true });
  mkdirSync(prefsDir, { recursive: true });

  if (steamStateFlags !== null) {
    writeFileSync(
      join(steamAppsDir, 'appmanifest_2694490.acf'),
      `"AppState"\n{\n\t"appid"\t\t"2694490"\n\t"StateFlags"\t\t"${steamStateFlags}"\n\t"buildid"\t\t"27347227"\n\t"UserConfig"\n\t{\n\t\t"language"\t\t"english"\n\t}\n}\n`,
      'utf8',
    );
  }

  writeFileSync(join(prefsDir, 'poe2_production_Config.ini'), initialConfig, 'utf8');

  const assets = [
    {
      path: 'data/balance/japanese/clientstrings.datcl64',
      data: makeDatcl64(['MenuPlay', 'ItemTooltip']),
    },
    {
      path: 'data/balance/traditional chinese/clientstrings.datcl64',
      data: makeDatcl64(['MenuPlay', 'ItemTooltip']),
    },
    {
      path: 'metadata/ui/uisettings.japanese.xml',
      data: Buffer.from('\ufeff<Props id="PathOfExile"><Font id="Normal" typeface="Koruri Regular"/></Props>', 'utf16le'),
    },
    {
      path: 'metadata/ui/uisettings.traditional chinese.xml',
      data: Buffer.from('\ufeff<Props id="PathOfExile"><Font id="Normal" typeface="Noto Sans CJK TC"/></Props>', 'utf16le'),
    },
    {
      path: 'art/textures/japanese/banner.dds',
      data: Buffer.from('JA-DDS-DATA'),
    },
    {
      path: 'art/textures/japanese/banner.dds.header',
      data: Buffer.from('JA-DDS-HDR'),
    },
    {
      path: 'art/textures/traditional chinese/banner.dds',
      data: Buffer.from('ZH-DDS-DATA'),
    },
    {
      path: 'art/textures/traditional chinese/banner.dds.header',
      data: Buffer.from('ZH-DDS-HDR'),
    },
    {
      path: 'data/statdescriptions/stat_descriptions.csd',
      data: Buffer.from(
        '\ufeff' +
          [
            'description',
            '\t1 increased_life',
            '\t1',
            '\t\t# "+{0} to maximum Life"',
            '\tlang "Japanese"',
            '\t1',
            `\t\t# "${japaneseCsdText}"`,
            '\tlang "Traditional Chinese"',
            '\t1',
            '\t\t# "最大生命 +{0}"',
            '',
          ].join('\r\n'),
        'utf16le',
      ),
    },
  ];

  // Pack all assets into one synthetic base bundle "Base".
  const basePayloads = [];
  const fileEntries = [];
  let offset = 0;
  for (const item of assets) {
    basePayloads.push(item.data);
    const entry = Buffer.alloc(20);
    entry.writeBigUInt64LE(murmurPath(item.path), 0);
    entry.writeUInt32LE(0, 8);
    entry.writeUInt32LE(offset, 12);
    entry.writeUInt32LE(item.data.length, 16);
    fileEntries.push(entry);
    offset += item.data.length;
  }
  const baseRaw = Buffer.concat(basePayloads);
  writeFileSync(join(bundlesDir, 'Base.bundle.bin'), Buffer.concat(encodeRawBundle(baseRaw, { chunkSize: 1024 })));

  // Build _.index.bin
  const pathBlock = buildPathBlock(assets.map(a => a.path));
  const encodedPaths = Buffer.concat(encodeRawBundle(pathBlock, { chunkSize: 1024 }));

  const bundleName = Buffer.from('Base', 'utf8');
  const bundleSection = Buffer.alloc(4 + 4 + bundleName.length + 4);
  bundleSection.writeUInt32LE(1, 0);
  bundleSection.writeUInt32LE(bundleName.length, 4);
  bundleName.copy(bundleSection, 8);
  bundleSection.writeUInt32LE(baseRaw.length, 8 + bundleName.length);

  const fileCountBuf = Buffer.alloc(4);
  fileCountBuf.writeUInt32LE(assets.length, 0);
  const filesBuf = Buffer.concat(fileEntries);

  const dirCountBuf = Buffer.alloc(4);
  dirCountBuf.writeUInt32LE(1, 0);
  const dirEntry = Buffer.alloc(20);
  dirEntry.writeBigUInt64LE(1n, 0);
  dirEntry.writeUInt32LE(0, 8);
  dirEntry.writeUInt32LE(pathBlock.length, 12);
  dirEntry.writeUInt32LE(assets.length, 16);

  const indexRaw = Buffer.concat([bundleSection, fileCountBuf, filesBuf, dirCountBuf, dirEntry, encodedPaths]);
  writeFileSync(join(bundlesDir, '_.index.bin'), Buffer.concat(encodeRawBundle(indexRaw, { chunkSize: 1024 })));

  return { outer, gameDir: root, steamAppsDir };
}

test('isCompatibleDatcl64Table detects mismatched keys', () => {
  const a = makeDatcl64(['KeyA', 'KeyB']);
  const b = makeDatcl64(['KeyA', 'KeyB']);
  const c = makeDatcl64(['KeyA', 'DifferentKey']);
  assert.equal(isCompatibleDatcl64Table('clientstrings.datcl64', a, b), true);
  assert.equal(isCompatibleDatcl64Table('clientstrings.datcl64', a, c), false);
});

test('applyPatch and restorePatch end-to-end on synthetic Steam Bundles2 fixture', () => {
  const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
  try {
    const indexPath = join(gameDir, 'Bundles2/_.index.bin');
    const baseBundlePath = join(gameDir, 'Bundles2/Base.bundle.bin');
    const configPath = join(gameDir, 'Preferences/poe2_production_Config.ini');

    const origIndexSha = sha256File(indexPath);
    const origBaseBundleSha = sha256File(baseBundlePath);
    const origConfig = readFileSync(configPath, 'utf8');

    const preCheck = checkStatus(gameDir, { dryRun: true, readVersion: false });
    assert.equal(preCheck.status, 'unpatched');
    assert.equal(preCheck.plan.tables, 1);
    assert.equal(preCheck.plan.images, 2);
    assert.equal(preCheck.plan.uiSettings, 1);
    assert.equal(preCheck.plan.descriptionChanges, 1);

    // Apply patch
    const applyRes = applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(applyRes.alreadyApplied, false);
    assert.equal(applyRes.state.commitState, 'committed');
    assert.equal(sha256File(baseBundlePath), origBaseBundleSha, 'Original .bundle.bin must never be modified');
    assert.notEqual(sha256File(indexPath), origIndexSha);

    const overlayPath = join(gameDir, 'Bundles2/_poe2_zh_hant/patch.bundle.bin');
    assert.equal(existsSync(overlayPath), true);

    // Inspect patched overlay content
    const overlayDecoded = decodeBundle(readFileSync(overlayPath));
    const csdText = overlayDecoded.data.toString('utf16le', 2);
    assert.ok(csdText.includes('\tlang "Japanese"\r\n\t1\r\n\t\t# "最大生命 +{0}"'));

    // Verify UISettings redirect in patched index
    const patchedIdx = parseIndexFile(readFileSync(indexPath));
    assert.equal(patchedIdx.bundles.length, 2);
    assert.equal(patchedIdx.bundles[1].name, '_poe2_zh_hant/patch');

    // Verify config updated to ja-JP
    assert.ok(readFileSync(configPath, 'utf8').includes('language=ja-JP'));

    // Re-apply should be idempotent
    const secondApply = applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(secondApply.alreadyApplied, true);

    // Restore
    const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(restoreRes.indexAction, 'restored');
    assert.equal(restoreRes.configRestored, true);
    assert.equal(sha256File(indexPath), origIndexSha, 'Restored _.index.bin must be byte-identical to original');
    assert.equal(existsSync(overlayPath), false);
    assert.equal(readFileSync(configPath, 'utf8'), origConfig);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('apply -> Steam update -> apply -> restore preserves original language (unset and existing)', () => {
  for (const [label, initialConfig] of [
    ['no-language-key', '\ufeff[DISPLAY]\r\nfullscreen=true\r\n'],
    ['existing-en-key', '\ufeff[LANGUAGE]\r\nlanguage=en\r\n[DISPLAY]\r\nfullscreen=true\r\n'],
  ]) {
    const { outer, gameDir } = createSyntheticSteamGameDir({ initialConfig, steamStateFlags: '4' });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const configPath = join(gameDir, 'Preferences/poe2_production_Config.ini');

      // 1. Initial apply
      applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
      assert.ok(readFileSync(configPath, 'utf8').includes('language=ja-JP'), label);

      // 2. Simulate Steam updating _.index.bin (clean new index without overlay)
      const origBackup = readFileSync(join(gameDir, '.poe2-steam-zh-backup/_.index.bin.orig'));
      const decodedOrig = decodeBundle(origBackup);
      const steamUpdatedIndex = Buffer.concat(encodeRawBundle(decodedOrig.data, { chunkSize: 512 }));
      writeFileSync(indexPath, steamUpdatedIndex);
      const steamUpdatedSha = sha256File(indexPath);

      // 3. Re-apply after Steam update
      const reapplyRes = applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
      assert.equal(reapplyRes.alreadyApplied, false, label);
      assert.equal(reapplyRes.state.originalIndexSha256, steamUpdatedSha, label);
      assert.ok(readFileSync(configPath, 'utf8').includes('language=ja-JP'), label);

      // 4. Restore must restore the Steam-updated original index AND the pre-first-patch language
      const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
      assert.equal(restoreRes.indexAction, 'restored', label);
      assert.equal(sha256File(indexPath), steamUpdatedSha, label);
      assert.equal(readFileSync(configPath, 'utf8'), initialConfig, `${label}: original config must be restored`);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }
});

test('restorePatch recovers cleanly after interrupted apply (after index swap or before state finalize)', () => {
  for (const hookName of ['afterIndexCommit', 'beforeStateFinalize']) {
    const { outer, gameDir } = createSyntheticSteamGameDir({
      initialConfig: '\ufeff[LANGUAGE]\r\nlanguage=en\r\n',
      steamStateFlags: '4',
    });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const configPath = join(gameDir, 'Preferences/poe2_production_Config.ini');
      const origIndexSha = sha256File(indexPath);
      const origConfig = readFileSync(configPath, 'utf8');

      assert.throws(
        () =>
          applyPatch(gameDir, {
            skipRuntimeChecks: true,
            log: () => {},
            _testHooks: {
              [hookName]: () => {
                throw new Error(`simulated failure at ${hookName}`);
              },
            },
          }),
        new RegExp(`simulated failure at ${hookName}`),
      );

      // Even though apply failed after index swap, restore must recover completely
      const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
      assert.equal(restoreRes.indexAction, 'restored');
      assert.equal(sha256File(indexPath), origIndexSha);
      assert.equal(readFileSync(configPath, 'utf8'), origConfig);
      assert.equal(existsSync(join(gameDir, 'Bundles2/_poe2_zh_hant')), false);
      assert.equal(existsSync(join(gameDir, '.poe2-steam-zh-backup')), false);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }
});

test('applyPatch and restorePatch abort if _.index.bin changes right before final rename', () => {
  // 1. Race during applyPatch
  {
    const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const origDecoded = decodeBundle(readFileSync(indexPath)).data;
      const concurrentSteamIndex = Buffer.concat(encodeRawBundle(origDecoded, { chunkSize: 512 }));
      let concurrentSha = null;

      assert.throws(
        () =>
          applyPatch(gameDir, {
            skipRuntimeChecks: true,
            log: () => {},
            _testHooks: {
              beforeIndexCommit: () => {
                writeFileSync(indexPath, concurrentSteamIndex);
                concurrentSha = sha256File(indexPath);
              },
            },
          }),
        /變動/,
      );
      assert.equal(sha256File(indexPath), concurrentSha, 'Concurrent Steam update must not be overwritten by apply');
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }

  // 2. Race during restorePatch
  {
    const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const origDecoded = decodeBundle(readFileSync(indexPath)).data;
      applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });

      const concurrentSteamIndex = Buffer.concat(encodeRawBundle(origDecoded, { chunkSize: 512 }));
      let concurrentSha = null;

      assert.throws(
        () =>
          restorePatch(gameDir, {
            skipRuntimeChecks: true,
            log: () => {},
            _testHooks: {
              beforeRestoreCommit: () => {
                writeFileSync(indexPath, concurrentSteamIndex);
                concurrentSha = sha256File(indexPath);
              },
            },
          }),
        /變動/,
      );
      assert.equal(sha256File(indexPath), concurrentSha, 'Concurrent Steam update must not be overwritten by restore');
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }
});

test('applyPatch and restorePatch refuse when Steam manifest indicates active update', () => {
  const { outer, gameDir, steamAppsDir } = createSyntheticSteamGameDir({ steamStateFlags: '1026' });
  try {
    assert.throws(
      () => applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
      /StateFlags=1026/,
    );
    // Mark installed, apply, then set updating flag and verify restore refuses
    writeFileSync(
      join(steamAppsDir, 'appmanifest_2694490.acf'),
      '"AppState"\n{\n\t"appid"\t\t"2694490"\n\t"StateFlags"\t\t"4"\n}\n',
      'utf8',
    );
    applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    writeFileSync(
      join(steamAppsDir, 'appmanifest_2694490.acf'),
      '"AppState"\n{\n\t"appid"\t\t"2694490"\n\t"StateFlags"\t\t"1026"\n}\n',
      'utf8',
    );
    assert.throws(
      () => restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
      /StateFlags=1026/,
    );
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('restorePatch does not overwrite a newer clean Steam-updated _.index.bin', () => {
  const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
  try {
    const indexPath = join(gameDir, 'Bundles2/_.index.bin');
    applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });

    const origBackup = readFileSync(join(gameDir, '.poe2-steam-zh-backup/_.index.bin.orig'));
    const decodedOrig = decodeBundle(origBackup);
    const simulatedNewIndex = Buffer.concat(encodeRawBundle(decodedOrig.data, { chunkSize: 512 }));
    writeFileSync(indexPath, simulatedNewIndex);
    const newerSha = sha256File(indexPath);

    const status = checkStatus(gameDir, { dryRun: false, readVersion: false });
    assert.equal(status.status, 'steam-updated');

    const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(restoreRes.indexAction, 'kept-newer-steam-index');
    assert.equal(sha256File(indexPath), newerSha, 'Newer Steam index must not be overwritten');
    assert.equal(existsSync(join(gameDir, 'Bundles2/_poe2_zh_hant')), false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('restorePatch refuses to delete overlay when unknown _.index.bin still references overlay or is corrupt', () => {
  // 1. Re-encoded patched index (hash changed, still references _poe2_zh_hant/patch)
  {
    const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const overlayPath = join(gameDir, 'Bundles2/_poe2_zh_hant/patch.bundle.bin');
      applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });

      const decodedPatched = decodeBundle(readFileSync(indexPath)).data;
      const reencodedPatched = Buffer.concat(encodeRawBundle(decodedPatched, { chunkSize: 512 }));
      writeFileSync(indexPath, reencodedPatched);

      const status = checkStatus(gameDir, { dryRun: false, readVersion: false });
      assert.equal(status.status, 'unknown-patched');

      assert.throws(
        () => restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
        /仍引用補丁疊加封包/,
      );
      assert.equal(existsSync(overlayPath), true, 'Overlay must be preserved when index still references it');
      assert.equal(existsSync(join(gameDir, '.poe2-steam-zh-backup/state.json')), true, 'Backup state must be preserved');
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }

  // 2. Unparseable/corrupt unknown index
  {
    const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
    try {
      const indexPath = join(gameDir, 'Bundles2/_.index.bin');
      const overlayPath = join(gameDir, 'Bundles2/_poe2_zh_hant/patch.bundle.bin');
      applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });

      writeFileSync(indexPath, Buffer.from('CORRUPT-INDEX-DATA'));
      const status = checkStatus(gameDir, { dryRun: false, readVersion: false });
      assert.equal(status.status, 'corrupt-index');

      assert.throws(
        () => restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
        /無法解析/,
      );
      assert.equal(existsSync(overlayPath), true);
      assert.equal(existsSync(join(gameDir, '.poe2-steam-zh-backup/state.json')), true);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }
});

test('concurrent apply or restore on the same gameDir is blocked without corrupting original language snapshot', () => {
  const initialConfig = '\ufeff[LANGUAGE]\r\nlanguage=en\r\n';
  const { outer, gameDir } = createSyntheticSteamGameDir({ initialConfig, steamStateFlags: '4' });
  try {
    const indexPath = join(gameDir, 'Bundles2/_.index.bin');
    const configPath = join(gameDir, 'Preferences/poe2_production_Config.ini');
    const origIndexSha = sha256File(indexPath);

    let concurrentApplyBlocked = false;
    let concurrentRestoreBlocked = false;

    const applyRes = applyPatch(gameDir, {
      skipRuntimeChecks: true,
      log: () => {},
      _testHooks: {
        beforeIndexCommit: () => {
          assert.throws(
            () => applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
            /另一個補丁程序正在操作/,
          );
          concurrentApplyBlocked = true;
          assert.throws(
            () => restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} }),
            /另一個補丁程序正在操作/,
          );
          concurrentRestoreBlocked = true;
        },
      },
    });

    assert.equal(concurrentApplyBlocked, true);
    assert.equal(concurrentRestoreBlocked, true);
    assert.equal(applyRes.state.configLanguageBefore.previousValue, 'en');
    assert.equal(existsSync(join(gameDir, '.poe2-steam-zh.lock')), false);

    // Restore still recovers original en language and original index cleanly
    const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(restoreRes.indexAction, 'restored');
    assert.equal(sha256File(indexPath), origIndexSha);
    assert.equal(readFileSync(configPath, 'utf8'), initialConfig);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('stale lock file fails closed across competing independent processes without auto-unlinking', async () => {
  const { outer, gameDir } = createSyntheticSteamGameDir({ steamStateFlags: '4' });
  const patcherUrl = new URL('../src/patcher.mjs', import.meta.url).href;
  const workerScript = `
    import { applyPatch } from ${JSON.stringify(patcherUrl)};
    try {
      applyPatch(process.argv[1], { skipRuntimeChecks: true, log: () => {} });
      process.stdout.write('OK');
    } catch (err) {
      process.stderr.write(err.message);
      process.exitCode = 1;
    }
  `;

  function runWorker() {
    return new Promise(resolve => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, gameDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
  }

  try {
    const lockPath = join(gameDir, '.poe2-steam-zh.lock');
    const stalePayload = JSON.stringify({ pid: 999999999, createdAt: '2026-01-01T00:00:00.000Z' });
    writeFileSync(lockPath, stalePayload, 'utf8');

    // Two independent processes racing against the same stale lock must both fail closed.
    const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
    assert.equal(r1.code, 1);
    assert.equal(r2.code, 1);
    assert.match(r1.stderr, /鎖檔/);
    assert.match(r2.stderr, /鎖檔/);
    assert.equal(readFileSync(lockPath, 'utf8'), stalePayload, 'Stale lock must remain untouched for manual inspection');
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('two independent processes racing to apply on an unlocked gameDir never both enter critical section', async () => {
  const initialConfig = '\ufeff[LANGUAGE]\r\nlanguage=en\r\n';
  const { outer, gameDir } = createSyntheticSteamGameDir({ initialConfig, steamStateFlags: '4' });
  const patcherUrl = new URL('../src/patcher.mjs', import.meta.url).href;
  const workerScript = `
    import { applyPatch } from ${JSON.stringify(patcherUrl)};
    try {
      const res = applyPatch(process.argv[1], {
        skipRuntimeChecks: true,
        log: () => {},
        _testHooks: {
          beforeIndexCommit: () => {
            const end = Date.now() + 250;
            while (Date.now() < end) {}
          },
        },
      });
      process.stdout.write(res.alreadyApplied ? 'ALREADY' : 'APPLIED');
    } catch (err) {
      process.stderr.write(err.message);
      process.exitCode = 1;
    }
  `;

  function runWorker() {
    return new Promise(resolve => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, gameDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
  }

  try {
    const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
    const appliedCount = [r1, r2].filter(r => r.code === 0 && r.stdout === 'APPLIED').length;
    const blockedOrAlready = [r1, r2].filter(
      r => (r.code === 1 && /另一個補丁程序正在操作/.test(r.stderr)) || (r.code === 0 && r.stdout === 'ALREADY'),
    ).length;
    assert.equal(appliedCount, 1, `Expected exactly one worker to apply, got ${JSON.stringify([r1, r2])}`);
    assert.equal(blockedOrAlready, 1, `Expected the second worker to be blocked or idempotent, got ${JSON.stringify([r1, r2])}`);

    // Restore must still recover the original en language cleanly.
    const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(restoreRes.indexAction, 'restored');
    assert.equal(readFileSync(join(gameDir, 'Preferences/poe2_production_Config.ini'), 'utf8'), initialConfig);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('zero-CSD-change apply (no overlay bundle) passes status, idempotent re-apply, and restore', () => {
  const initialConfig = '\ufeff[DISPLAY]\r\nfullscreen=true\r\n';
  const { outer, gameDir } = createSyntheticSteamGameDir({
    initialConfig,
    steamStateFlags: '4',
    japaneseCsdText: '最大生命 +{0}', // Already identical to Traditional Chinese -> descriptionChanges === 0
  });
  try {
    const indexPath = join(gameDir, 'Bundles2/_.index.bin');
    const configPath = join(gameDir, 'Preferences/poe2_production_Config.ini');
    const origIndexSha = sha256File(indexPath);

    const firstApply = applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(firstApply.alreadyApplied, false);
    assert.equal(firstApply.state.overlayBundleName, null);
    assert.equal(firstApply.state.overlaySha256, null);
    assert.equal(existsSync(join(gameDir, 'Bundles2/_poe2_zh_hant/patch.bundle.bin')), false);

    const status = checkStatus(gameDir, { dryRun: false, readVersion: false });
    assert.equal(status.status, 'patched');

    const secondApply = applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(secondApply.alreadyApplied, true);

    const restoreRes = restorePatch(gameDir, { skipRuntimeChecks: true, log: () => {} });
    assert.equal(restoreRes.indexAction, 'restored');
    assert.equal(sha256File(indexPath), origIndexSha);
    assert.equal(readFileSync(configPath, 'utf8'), initialConfig);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});
