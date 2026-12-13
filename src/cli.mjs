#!/usr/bin/env node
import { resolve } from 'node:path';
import { DEFAULT_STEAM_GAME_DIR } from './config.mjs';
import { applyPatch, checkStatus, restorePatch } from './patcher.mjs';

function printHelp() {
  console.log(`PoE 2 Steam macOS 繁中補丁助手 (poe2-steam-macos-zh-helper)

用法：
  node src/cli.mjs <command> [options]

指令：
  apply      套用可還原繁中補丁（複用遊戲內建繁中譯文與 Noto Sans CJK TC 字體設定）
  restore    還原原版 _.index.bin、移除疊加封包並恢復原語言設定
  status     檢查目前套用狀態（--dry-run 可同步預檢配對數）
  check      同 status --dry-run

選項：
  --game-dir <path>   指定 Steam 版 Path of Exile 2 目錄
                      預設：${DEFAULT_STEAM_GAME_DIR}
  --launch            操作完成後透過 Steam (steam://rungameid/2694490) 啟動遊戲
  --no-launch         操作完成後不自動啟動遊戲（預設）
  --dry-run           status 模式下預檢所有表與 .csd 配對
  -h, --help          顯示說明`);
}

function parseArgs(argv) {
  let command = null;
  let gameDir = DEFAULT_STEAM_GAME_DIR;
  let launch = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      return { help: true };
    }
    if (!command && ['apply', 'restore', 'status', 'check'].includes(arg)) {
      command = arg;
      continue;
    }
    if (arg === '--launch') {
      launch = true;
    } else if (arg === '--no-launch') {
      launch = false;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--game-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error('--game-dir 需要指定目錄路徑');
      }
      gameDir = resolve(next);
    } else {
      throw new Error(`無法識別的參數：${arg}`);
    }
  }

  if (!command) {
    return { help: true };
  }
  if (command === 'check') {
    command = 'status';
    dryRun = true;
  }
  return { help: false, command, gameDir, launch, dryRun };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  if (options.command === 'status') {
    const result = checkStatus(options.gameDir, { dryRun: options.dryRun });
    console.log(`遊戲目錄：${result.paths.gameDir}`);
    console.log(`客戶端版本：${result.appVersion ?? 'unknown'}`);
    if (result.steamManifest) {
      console.log(
        `Steam Manifest：buildid=${result.steamManifest.buildId}, TargetBuildID=${result.steamManifest.targetBuildId}, StateFlags=${result.steamManifest.stateFlags}, language=${result.steamManifest.steamLanguage}`,
      );
    }
    console.log(`補丁狀態：${result.status}`);
    console.log(`索引 SHA-256：${result.currentIndexSha256} (${result.currentIndexSize} bytes)`);
    console.log(`Config 語言：${result.configLanguage.hadLanguageKey ? result.configLanguage.value : '(未設定，預設英文)'}`);
    if (result.plan) {
      const p = result.plan;
      console.log(
        `預檢結果：文字表=${p.tables}、圖片=${p.images}、UI設定=${p.uiSettings}、待重導=${p.redirects}、.csd 異動=${p.descriptionChanges}/${p.descriptions}（繁中段=${p.localizedSegments}、補插入=${p.insertedSegments}、缺譯回退=${p.fallbackSegments}）`,
      );
      if (p.skipped.length > 0) {
        console.log(`略過不相容文字表：${p.skipped.join(', ')}`);
      }
    }
    return;
  }

  if (options.command === 'apply') {
    applyPatch(options.gameDir, { launch: options.launch });
    return;
  }

  if (options.command === 'restore') {
    restorePatch(options.gameDir, { launch: options.launch });
    return;
  }
}

try {
  main();
} catch (error) {
  console.error(`執行中止：${error.message}`);
  process.exitCode = 1;
}
