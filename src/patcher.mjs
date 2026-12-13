import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { decodeBundle, encodeRawBundle, parseBundleHeader } from './bundle.mjs';
import {
  assertGameNotRunning,
  assertSteamNotUpdating,
  DEFAULT_STEAM_GAME_DIR,
  launchSteamGame,
  planConfigLanguageChange,
  readAppVersion,
  readConfigLanguageState,
  readSteamManifest,
  restoreConfigLanguage,
  setConfigLanguage,
  writeFileAtomicSync,
} from './config.mjs';
import { injectTraditionalChineseIntoCsd } from './csd.mjs';
import { isCompatibleDatcl64Table, parseDatcl64Layout } from './dat.mjs';
import {
  iterAllIndexPaths,
  locateAssets,
  parseIndexFile,
  readFileEntry,
  serializeIndexParts,
  writeFileEntryLocation,
} from './index-file.mjs';

export const TARGET_LOCALE_SLOT = 'Japanese';
export const TARGET_LANGUAGE_CODE = 'ja-JP';
export const OVERLAY_DIR_NAME = '_poe2_zh_hant';
export const OVERLAY_BUNDLE_NAME = `${OVERLAY_DIR_NAME}/patch`;
export const BACKUP_DIR_NAME = '.poe2-steam-zh-backup';
export const LOCK_FILE_NAME = '.poe2-steam-zh.lock';
export const INDEX_FILE_NAME = '_.index.bin';
export const UI_SETTINGS_JA = 'metadata/ui/uisettings.japanese.xml';
export const UI_SETTINGS_ZH = 'metadata/ui/uisettings.traditional chinese.xml';

const LOCALE_FOLDER_RE = /(^|\/)(japanese|traditional chinese)(?=\/)/;

export function sha256Buffer(bufferOrList) {
  const hash = createHash('sha256');
  if (Array.isArray(bufferOrList)) {
    for (const part of bufferOrList) hash.update(part);
  } else {
    hash.update(bufferOrList);
  }
  return hash.digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function fileRevision(filePath) {
  const st = lstatSync(filePath, { bigint: true });
  if (!st.isFile()) {
    throw new Error(`目標不是一般檔案：${filePath}`);
  }
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
  };
}

function assertFileUnchanged(filePath, expected) {
  const current = fileRevision(filePath);
  if (
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.size !== expected.size ||
    current.mtimeNs !== expected.mtimeNs ||
    current.ctimeNs !== expected.ctimeNs
  ) {
    throw new Error(`處理期間檔案發生變動（可能 Steam 正在更新）：${filePath}`);
  }
}

export function resolveGamePaths(gameDirInput = DEFAULT_STEAM_GAME_DIR) {
  const gameDir = realpathSync(gameDirInput);
  const bundlesDir = join(gameDir, 'Bundles2');
  const indexPath = join(bundlesDir, INDEX_FILE_NAME);
  const overlayDir = join(bundlesDir, OVERLAY_DIR_NAME);
  const overlayBundlePath = join(bundlesDir, `${OVERLAY_BUNDLE_NAME}.bundle.bin`);
  const backupDir = join(gameDir, BACKUP_DIR_NAME);
  const backupIndexPath = join(backupDir, `${INDEX_FILE_NAME}.orig`);
  const statePath = join(backupDir, 'state.json');
  const lockPath = join(gameDir, LOCK_FILE_NAME);
  const configIniPath = join(gameDir, 'Preferences', 'poe2_production_Config.ini');

  if (!existsSync(indexPath)) {
    throw new Error(`找不到 Steam Bundles2 索引檔：${indexPath}`);
  }
  return {
    gameDir,
    bundlesDir,
    indexPath,
    overlayDir,
    overlayBundlePath,
    backupDir,
    backupIndexPath,
    statePath,
    lockPath,
    configIniPath,
  };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function withGameLock(lockPath, fn) {
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        const payload = Buffer.from(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
        writeSync(fd, payload, 0, payload.length, 0);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let holderPid = null;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (Number.isInteger(parsed?.pid)) holderPid = parsed.pid;
      } catch {}
      if (holderPid !== null && !isProcessAlive(holderPid)) {
        try { unlinkSync(lockPath); } catch {}
        continue;
      }
      const holderInfo = holderPid !== null ? `（PID ${holderPid}）` : '';
      throw new Error(`另一個補丁程序正在操作此遊戲目錄${holderInfo}，請等待其完成後再試。`);
    }
  }
  if (!acquired) {
    throw new Error(`無法取得遊戲目錄操作鎖：${lockPath}`);
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch {}
  }
}

function isOverlayValid(paths, state) {
  if (!state.overlayBundleName) {
    return true;
  }
  return existsSync(paths.overlayBundlePath) && sha256File(paths.overlayBundlePath) === state.overlaySha256;
}

export function readState(statePath) {
  if (!existsSync(statePath)) return null;
  const raw = readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed?.format !== 1) {
    throw new Error(`無法識別的備份狀態檔格式：${statePath}`);
  }
  return parsed;
}

export function collectLocalizationTargets(index) {
  const japanese = new Set();
  const traditional = new Set();
  const descriptions = new Set();
  let hasUiJapanese = false;
  let hasUiTraditional = false;

  iterAllIndexPaths(index, path => {
    if (path === UI_SETTINGS_JA) {
      hasUiJapanese = true;
      return;
    }
    if (path === UI_SETTINGS_ZH) {
      hasUiTraditional = true;
      return;
    }
    if (/^data\/statdescriptions\/.+\.csd$/.test(path)) {
      descriptions.add(path);
      return;
    }
    const match = LOCALE_FOLDER_RE.exec(path);
    if (!match || !/\.(?:datcl64|dds|dds\.header)$/.test(path)) return;
    if (match[2] === 'japanese') {
      japanese.add(path);
    } else {
      traditional.add(path);
    }
  });

  const pairs = [];
  let unmatched = 0;

  for (const target of [...japanese].sort()) {
    const source = target.replace(LOCALE_FOLDER_RE, '$1traditional chinese');
    const isTable = target.endsWith('.datcl64');
    if (isTable) {
      if (!traditional.has(source)) {
        unmatched++;
        continue;
      }
      pairs.push({ target, source, kind: 'table' });
    } else {
      const targetImage = target.replace(/\.header$/, '');
      const sourceImage = source.replace(/\.header$/, '');
      const pairedImage =
        japanese.has(targetImage) &&
        traditional.has(sourceImage) &&
        japanese.has(`${targetImage}.header`) === traditional.has(`${sourceImage}.header`);
      if (!traditional.has(source) || !pairedImage) {
        unmatched++;
        continue;
      }
      pairs.push({ target, source, kind: 'image' });
    }
  }

  if (hasUiJapanese && hasUiTraditional) {
    pairs.push({ target: UI_SETTINGS_JA, source: UI_SETTINGS_ZH, kind: 'ui' });
  }

  if (!pairs.some(pair => pair.kind === 'table') || descriptions.size === 0) {
    throw new Error('Bundles2 索引中找不到可配對的日文/繁中 .datcl64 文字表或 .csd 說明檔');
  }

  return {
    pairs,
    descriptions: [...descriptions].sort(),
    unmatched,
    hasUiSettingsPair: hasUiJapanese && hasUiTraditional,
  };
}

function createBundleReader(bundlesDir, index, maxCacheEntries = 8) {
  const cache = new Map();
  return function readAssetByCursor(cursor) {
    const entry = readFileEntry(index, cursor);
    const bundle = index.bundles[entry.bundleIndex];
    if (!bundle) {
      throw new Error(`Invalid bundle index ${entry.bundleIndex}`);
    }
    let payload = cache.get(entry.bundleIndex);
    if (!payload) {
      const bundleFile = join(bundlesDir, `${bundle.name}.bundle.bin`);
      const decoded = decodeBundle(readFileSync(bundleFile));
      if (decoded.data.length !== bundle.size) {
        throw new Error(`Bundle 大小與索引不符：${bundle.name} (${decoded.data.length} !== ${bundle.size})`);
      }
      payload = decoded.data;
      if (cache.size >= maxCacheEntries) {
        cache.delete(cache.keys().next().value);
      }
      cache.set(entry.bundleIndex, payload);
    }
    if (entry.offset + entry.size > payload.length) {
      throw new Error(`Asset range outside bundle ${bundle.name}`);
    }
    return payload.subarray(entry.offset, entry.offset + entry.size);
  };
}

export function planIndexPatch(bundlesDir, index, { mutate = false } = {}) {
  const { pairs, descriptions, unmatched, hasUiSettingsPair } = collectLocalizationTargets(index);
  const allPaths = [...pairs.flatMap(({ target, source }) => [target, source]), ...descriptions];
  const locations = locateAssets(index, allPaths);
  const readAsset = createBundleReader(bundlesDir, index);

  const skipped = [];
  let tables = 0;
  let images = 0;
  let uiSettings = 0;
  let redirects = 0;

  for (const { target, source, kind } of pairs) {
    const targetCursor = locations.get(target);
    const sourceCursor = locations.get(source);
    const oldPointer = index.files.subarray(targetCursor + 8, targetCursor + 20);
    const newPointer = index.files.subarray(sourceCursor + 8, sourceCursor + 20);
    const alreadyRedirected = oldPointer.equals(newPointer);

    if (kind === 'table') {
      const translated = readAsset(sourceCursor);
      if (alreadyRedirected) {
        parseDatcl64Layout(translated);
      } else {
        const original = readAsset(targetCursor);
        if (!isCompatibleDatcl64Table(basename(target), original, translated)) {
          skipped.push(target);
          continue;
        }
      }
      tables++;
    } else if (kind === 'image') {
      images++;
    } else if (kind === 'ui') {
      uiSettings++;
    }

    if (alreadyRedirected) continue;
    redirects++;
    if (mutate) {
      newPointer.copy(oldPointer);
    }
  }

  let localizedSegments = 0;
  let insertedSegments = 0;
  let fallbackSegments = 0;
  let descriptionChanges = 0;
  const overlayItems = [];
  let overlayTotalBytes = 0;

  for (const csdPath of descriptions) {
    const cursor = locations.get(csdPath);
    const originalAsset = readAsset(cursor);
    const { data, statistics } = injectTraditionalChineseIntoCsd(originalAsset, csdPath, TARGET_LOCALE_SLOT);
    localizedSegments += statistics.withTraditional;
    insertedSegments += statistics.inserted;
    fallbackSegments += statistics.fallback;

    if (statistics.changed === 0) {
      if (!data.equals(originalAsset)) {
        throw new Error(`CSD 無變更但內容不一致：${csdPath}`);
      }
      continue;
    }

    descriptionChanges++;
    if (mutate) {
      overlayItems.push({
        path: csdPath,
        cursor,
        offset: overlayTotalBytes,
        data,
      });
      overlayTotalBytes += data.length;
    }
  }

  if (localizedSegments === 0) {
    throw new Error('共用 .csd 說明檔中沒有任何可用的官方繁中段落');
  }

  return {
    tables,
    images,
    uiSettings,
    hasUiSettingsPair,
    descriptions: descriptions.length,
    redirects,
    descriptionChanges,
    localizedSegments,
    insertedSegments,
    fallbackSegments,
    unmatched,
    skipped,
    overlayItems,
    overlayTotalBytes,
  };
}

export function checkStatus(gameDirInput = DEFAULT_STEAM_GAME_DIR, { dryRun = false, readVersion = true } = {}) {
  const paths = resolveGamePaths(gameDirInput);
  const appVersion = readVersion ? readAppVersion(paths.gameDir) : null;
  const steamManifest = readSteamManifest(paths.gameDir);
  const indexBuffer = readFileSync(paths.indexPath);
  const currentIndexSha256 = sha256Buffer(indexBuffer);
  const state = readState(paths.statePath);
  const overlayExists = existsSync(paths.overlayBundlePath);
  const backupExists = existsSync(paths.backupIndexPath);
  const configLanguage = readConfigLanguageState(paths.configIniPath);

  let status = 'unpatched';
  if (state) {
    if (currentIndexSha256 === state.patchedIndexSha256) {
      status = isOverlayValid(paths, state) ? 'patched' : 'patched-missing-overlay';
    } else if (currentIndexSha256 === state.originalIndexSha256) {
      status = 'unpatched';
    } else {
      status = 'steam-updated';
    }
  }

  let plan = null;
  let indexHasOverlayBundle = false;
  if (dryRun || status === 'unpatched' || status === 'steam-updated') {
    let index;
    try {
      index = parseIndexFile(indexBuffer);
    } catch (error) {
      if (dryRun) throw error;
      status = 'corrupt-index';
      index = null;
    }
    if (index) {
      indexHasOverlayBundle = index.bundles.some(b => b.name === OVERLAY_BUNDLE_NAME);
      if (indexHasOverlayBundle && status !== 'patched') {
        status = 'unknown-patched';
      }
      if (dryRun) {
        plan = planIndexPatch(paths.bundlesDir, index, { mutate: false });
      }
    }
  }

  return {
    status,
    paths,
    appVersion,
    steamManifest,
    currentIndexSha256,
    currentIndexSize: indexBuffer.length,
    overlayExists,
    backupExists,
    indexHasOverlayBundle,
    configLanguage,
    state,
    plan,
  };
}

export function applyPatch(
  gameDirInput = DEFAULT_STEAM_GAME_DIR,
  { launch = false, skipRuntimeChecks = false, log = console.log, _testHooks = null } = {},
) {
  if (!skipRuntimeChecks && process.platform !== 'darwin') {
    throw new Error('此工具僅支援 macOS Steam 版 Path of Exile 2');
  }
  const paths = resolveGamePaths(gameDirInput);
  const result = withGameLock(paths.lockPath, () => {
    if (!skipRuntimeChecks) {
      assertGameNotRunning(paths.gameDir);
    }
    assertSteamNotUpdating(paths.gameDir);

    const appVersion = skipRuntimeChecks ? 'test' : readAppVersion(paths.gameDir);
    const steamManifest = readSteamManifest(paths.gameDir);
    const initialRevision = fileRevision(paths.indexPath);
    const originalBuffer = readFileSync(paths.indexPath);
    const originalIndexSha256 = sha256Buffer(originalBuffer);
    const existingState = readState(paths.statePath);
    const existingStateRaw = existingState ? readFileSync(paths.statePath, 'utf8') : null;

    if (existingState && originalIndexSha256 === existingState.patchedIndexSha256) {
      if (isOverlayValid(paths, existingState)) {
        const currentConfig = readConfigLanguageState(paths.configIniPath);
        if (currentConfig.value !== TARGET_LANGUAGE_CODE) {
          setConfigLanguage(paths.configIniPath, TARGET_LANGUAGE_CODE);
        }
        if (existingState.commitState !== 'committed') {
          const finalizedState = { ...existingState, commitState: 'committed' };
          writeFileAtomicSync(paths.statePath, `${JSON.stringify(finalizedState, null, 2)}\n`);
          log(`已補完先前中斷的套用狀態（PoE 2 ${appVersion}）。`);
          return { alreadyApplied: true, appVersion, state: finalizedState };
        }
        log(`目前 Steam 版 PoE 2 (${appVersion}) 已套用繁中補丁，無需重複修改。`);
        return { alreadyApplied: true, appVersion, state: existingState };
      }
      throw new Error('偵測到已套用補丁的索引但缺少對應疊加封包，請先執行 restore 還原後再重新套用。');
    }

    log(`正在解析 Steam Bundles2 索引（版本 ${appVersion}）...`);
    const index = parseIndexFile(originalBuffer);
    if (index.bundles.some(b => b.name === OVERLAY_BUNDLE_NAME)) {
      throw new Error(
        '目前的 _.index.bin 已含補丁疊加紀錄，但找不到相符的備份狀態。請先在 Steam 驗證遊戲檔案完整性後再執行。',
      );
    }

    const plan = planIndexPatch(paths.bundlesDir, index, { mutate: true });
    log(
      `已配對 ${plan.tables} 張繁中文字表、${plan.images} 個圖片資源、${plan.uiSettings} 份繁中 UI 字体設定，以及 ${plan.descriptionChanges}/${plan.descriptions} 個 .csd 說明檔（${plan.localizedSegments} 段官方繁中）。`,
    );
    if (plan.skipped.length > 0) {
      log(`已略過結構不相容的文字表 (${plan.skipped.length})：${plan.skipped.join(', ')}`);
    }

    // Preserve the original pre-first-patch language snapshot when re-applying after a Steam update.
    const plannedConfig = planConfigLanguageChange(paths.configIniPath, TARGET_LANGUAGE_CODE);
    const configLanguageBefore = existingState?.configLanguageBefore ?? plannedConfig.snapshot;

    // 1. Save verified backup of the original _.index.bin before touching anything.
    mkdirSync(paths.backupDir, { recursive: true });
    writeFileAtomicSync(paths.backupIndexPath, originalBuffer);
    const backupSha = sha256File(paths.backupIndexPath);
    if (backupSha !== originalIndexSha256) {
      throw new Error('原版 _.index.bin 備份校驗失敗');
    }

    // 2. Build and write single overlay bundle for all modified .csd files.
    let overlaySha256 = null;
    let overlayFileSize = 0;
    if (plan.overlayItems.length > 0) {
      const overlaySegments = encodeRawBundle(
        plan.overlayItems.map(item => item.data),
        {
          chunkSize: index.header.chunkSize,
          compressor: index.header.compressor,
          unk10: index.header.unk10,
          codec: index.codec,
        },
      );
      mkdirSync(paths.overlayDir, { recursive: true });
      writeFileAtomicSync(paths.overlayBundlePath, overlaySegments);
      const writtenOverlay = readFileSync(paths.overlayBundlePath);
      const parsedOverlayHeader = parseBundleHeader(writtenOverlay);
      if (parsedOverlayHeader.uncompressedSize !== plan.overlayTotalBytes) {
        throw new Error('疊加封包讀回大小不符');
      }
      overlaySha256 = sha256Buffer(writtenOverlay);
      overlayFileSize = writtenOverlay.length;

      const overlayBundleIndex = index.bundles.length;
      index.bundles.push({ name: OVERLAY_BUNDLE_NAME, size: plan.overlayTotalBytes });
      for (const item of plan.overlayItems) {
        writeFileEntryLocation(index, item.cursor, overlayBundleIndex, item.offset, item.data.length);
      }
    }

    // 3. Serialize & encode new _.index.bin into a staged temp file and verify read-back.
    const indexPayloadParts = serializeIndexParts(index);
    const encodedIndexSegments = encodeRawBundle(indexPayloadParts, {
      chunkSize: index.header.chunkSize,
      compressor: index.header.compressor,
      unk10: index.header.unk10,
      codec: index.codec,
    });

    const stagedIndexPath = join(paths.bundlesDir, `.poe2-zh-index-${process.pid}-${Date.now()}.tmp`);
    let state;
    let indexCommitted = false;
    try {
      writeFileAtomicSync(stagedIndexPath, encodedIndexSegments);
      const stagedBuffer = readFileSync(stagedIndexPath);
      const patchedIndexSha256 = sha256Buffer(stagedBuffer);
      const patchedIndexSize = stagedBuffer.length;

      log('正在讀回驗證新版 _.index.bin 與疊加封包...');
      const verifiedIndex = parseIndexFile(stagedBuffer);
      const verifiedPlan = planIndexPatch(paths.bundlesDir, verifiedIndex, { mutate: false });
      if (
        verifiedPlan.redirects !== 0 ||
        verifiedPlan.descriptionChanges !== 0 ||
        verifiedPlan.tables !== plan.tables ||
        verifiedPlan.images !== plan.images ||
        verifiedPlan.uiSettings !== plan.uiSettings ||
        verifiedPlan.descriptions !== plan.descriptions ||
        verifiedPlan.localizedSegments !== plan.localizedSegments ||
        verifiedPlan.skipped.join('\n') !== plan.skipped.join('\n')
      ) {
        throw new Error('新版 _.index.bin 讀回驗證未通過，已中止套用（原版檔案未更動）。');
      }

      // 4. Persist recovery state BEFORE swapping _.index.bin or modifying Config.ini.
      state = {
        format: 1,
        commitState: 'pending',
        createdAt: new Date().toISOString(),
        appVersion,
        steamBuildId: steamManifest?.buildId ?? null,
        targetLocaleSlot: TARGET_LOCALE_SLOT,
        targetLanguageCode: TARGET_LANGUAGE_CODE,
        originalIndexSha256,
        originalIndexSize: originalBuffer.length,
        patchedIndexSha256,
        patchedIndexSize,
        overlayBundleName: plan.overlayItems.length > 0 ? OVERLAY_BUNDLE_NAME : null,
        overlaySha256,
        overlayFileSize,
        stats: {
          tables: plan.tables,
          images: plan.images,
          uiSettings: plan.uiSettings,
          descriptions: plan.descriptions,
          descriptionChanges: plan.descriptionChanges,
          localizedSegments: plan.localizedSegments,
          insertedSegments: plan.insertedSegments,
          fallbackSegments: plan.fallbackSegments,
          unmatched: plan.unmatched,
          skipped: plan.skipped,
        },
        configLanguageBefore,
      };
      writeFileAtomicSync(paths.statePath, `${JSON.stringify(state, null, 2)}\n`);

      // 5. Final race checks immediately before single atomic rename of already-staged index.
      _testHooks?.beforeIndexCommit?.();
      if (!skipRuntimeChecks) {
        assertGameNotRunning(paths.gameDir);
      }
      assertSteamNotUpdating(paths.gameDir);
      assertFileUnchanged(paths.indexPath, initialRevision);
      renameSync(stagedIndexPath, paths.indexPath);
      indexCommitted = true;

      if (sha256File(paths.indexPath) !== patchedIndexSha256) {
        throw new Error('寫入 _.index.bin 後校驗不符');
      }
    } catch (error) {
      if (!indexCommitted && existingStateRaw !== null) {
        try { writeFileAtomicSync(paths.statePath, existingStateRaw); } catch {}
      }
      throw error;
    } finally {
      if (existsSync(stagedIndexPath)) {
        try { unlinkSync(stagedIndexPath); } catch {}
      }
    }

    if (plan.overlayItems.length === 0 && existsSync(paths.overlayDir)) {
      rmSync(paths.overlayDir, { recursive: true, force: true });
    }

    // 6. Switch Preferences/poe2_production_Config.ini to ja-JP and finalize state.
    _testHooks?.afterIndexCommit?.();
    writeFileAtomicSync(paths.configIniPath, plannedConfig.content);
    _testHooks?.beforeStateFinalize?.();
    state = { ...state, commitState: 'committed' };
    writeFileAtomicSync(paths.statePath, `${JSON.stringify(state, null, 2)}\n`);

    log(`繁中補丁套用完成！原版索引已備份至 ${paths.backupIndexPath}`);
    log(`語言設定已切換為 ${TARGET_LANGUAGE_CODE}，從 Steam 啟動即可顯示繁體中文。`);
    return { alreadyApplied: false, appVersion, state };
  });

  if (launch) launchSteamGame();
  return result;
}

export function restorePatch(
  gameDirInput = DEFAULT_STEAM_GAME_DIR,
  { launch = false, skipRuntimeChecks = false, log = console.log, _testHooks = null } = {},
) {
  if (!skipRuntimeChecks && process.platform !== 'darwin') {
    throw new Error('此工具僅支援 macOS Steam 版 Path of Exile 2');
  }
  const paths = resolveGamePaths(gameDirInput);
  const result = withGameLock(paths.lockPath, () => {
    if (!skipRuntimeChecks) {
      assertGameNotRunning(paths.gameDir);
    }
    assertSteamNotUpdating(paths.gameDir);

    const state = readState(paths.statePath);
    if (!state) {
      throw new Error(`找不到補丁備份紀錄（${paths.statePath}）。若需要重置，請使用 Steam「驗證遊戲檔案完整性」。`);
    }

    const initialRevision = fileRevision(paths.indexPath);
    const currentIndexBuffer = readFileSync(paths.indexPath);
    const currentIndexSha256 = sha256Buffer(currentIndexBuffer);
    let indexAction = 'unchanged';

    if (currentIndexSha256 === state.patchedIndexSha256) {
      if (!existsSync(paths.backupIndexPath)) {
        throw new Error(`找不到原版索引備份檔：${paths.backupIndexPath}`);
      }
      const backupBuffer = readFileSync(paths.backupIndexPath);
      const backupSha = sha256Buffer(backupBuffer);
      if (backupSha !== state.originalIndexSha256) {
        throw new Error('原版索引備份檔校驗不符，已停止還原以避免覆蓋損毀資料。');
      }

      const stagedRestorePath = join(paths.bundlesDir, `.poe2-zh-restore-${process.pid}-${Date.now()}.tmp`);
      try {
        writeFileAtomicSync(stagedRestorePath, backupBuffer);
        if (sha256File(stagedRestorePath) !== state.originalIndexSha256) {
          throw new Error('還原暫存檔校驗不符');
        }
        _testHooks?.beforeRestoreCommit?.();
        if (!skipRuntimeChecks) {
          assertGameNotRunning(paths.gameDir);
        }
        assertSteamNotUpdating(paths.gameDir);
        assertFileUnchanged(paths.indexPath, initialRevision);
        renameSync(stagedRestorePath, paths.indexPath);
        if (sha256File(paths.indexPath) !== state.originalIndexSha256) {
          throw new Error('還原 _.index.bin 後校驗不符');
        }
      } finally {
        if (existsSync(stagedRestorePath)) {
          try { unlinkSync(stagedRestorePath); } catch {}
        }
      }

      indexAction = 'restored';
      log('已逐字節還原原版 Bundles2/_.index.bin。');
    } else if (currentIndexSha256 === state.originalIndexSha256) {
      indexAction = 'already-original';
      log('Bundles2/_.index.bin 已是原版內容，略過覆蓋。');
    } else {
      let parsedCurrent;
      try {
        parsedCurrent = parseIndexFile(currentIndexBuffer);
      } catch {
        throw new Error(
          '目前的 _.index.bin 無法解析且與備份紀錄不符，為避免破壞遊戲檔案，已保留疊加封包與備份。請使用 Steam「驗證遊戲檔案完整性」。',
        );
      }
      if (parsedCurrent.bundles.some(b => b.name === OVERLAY_BUNDLE_NAME)) {
        throw new Error(
          '目前的 _.index.bin 雜湊與備份紀錄不符，但仍引用補丁疊加封包，無法安全自動清理。已保留現有檔案與備份，請使用 Steam「驗證遊戲檔案完整性」。',
        );
      }
      indexAction = 'kept-newer-steam-index';
      log('偵測到 Steam 已更新或重驗過 Bundles2/_.index.bin，保留新版索引不予回退，僅清理殘留疊加封包與語言設定。');
    }

    if (existsSync(paths.overlayDir)) {
      rmSync(paths.overlayDir, { recursive: true, force: true });
      log(`已移除疊加封包目錄 ${paths.overlayDir}`);
    }

    const configRestored = restoreConfigLanguage(paths.configIniPath, state.configLanguageBefore);
    if (configRestored) {
      log('已還原 Preferences/poe2_production_Config.ini 語言設定。');
    }

    rmSync(paths.backupDir, { recursive: true, force: true });
    log('已清理備份目錄，遊戲目錄已還原。');
    return { indexAction, configRestored };
  });

  if (launch) launchSteamGame();
  return result;
}
