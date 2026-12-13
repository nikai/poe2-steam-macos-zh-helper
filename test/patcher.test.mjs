import test from 'node:test';
import assert from 'node:assert/strict';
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

function createSyntheticSteamGameDir() {
  const root = mkdtempSync(join(tmpdir(), 'poe2-steam-fixture-'));
  const bundlesDir = join(root, 'Bundles2');
  const prefsDir = join(root, 'Preferences');
  mkdirSync(bundlesDir, { recursive: true });
  mkdirSync(prefsDir, { recursive: true });

  writeFileSync(
    join(prefsDir, 'poe2_production_Config.ini'),
    '\ufeff[DISPLAY]\r\nfullscreen=true\r\n',
    'utf8',
  );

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
            '\t\t# "最大ライフ +{0}"',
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

  return root;
}

test('isCompatibleDatcl64Table detects mismatched keys', () => {
  const a = makeDatcl64(['KeyA', 'KeyB']);
  const b = makeDatcl64(['KeyA', 'KeyB']);
  const c = makeDatcl64(['KeyA', 'DifferentKey']);
  assert.equal(isCompatibleDatcl64Table('clientstrings.datcl64', a, b), true);
  assert.equal(isCompatibleDatcl64Table('clientstrings.datcl64', a, c), false);
});

test('applyPatch and restorePatch end-to-end on synthetic Steam Bundles2 fixture', () => {
  const gameDir = createSyntheticSteamGameDir();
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
    rmSync(gameDir, { recursive: true, force: true });
  }
});

test('restorePatch does not overwrite a newer Steam-updated _.index.bin', () => {
  const gameDir = createSyntheticSteamGameDir();
  try {
    const indexPath = join(gameDir, 'Bundles2/_.index.bin');
    applyPatch(gameDir, { skipRuntimeChecks: true, log: () => {} });

    // Simulate Steam updating _.index.bin with a valid newly built bundle (different chunkSize -> different bytes/hash)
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
    rmSync(gameDir, { recursive: true, force: true });
  }
});
