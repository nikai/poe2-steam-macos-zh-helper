import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, writeSync, fsyncSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const STEAM_APP_ID = '2694490';
export const STEAM_GAME_APP = 'PathOfExileClient.app';
export const DEFAULT_STEAM_GAME_DIR = join(
  homedir(),
  'Library/Application Support/Steam/steamapps/common/Path of Exile 2',
);

const LOCALE_VALUE = /^[A-Za-z]{2}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

export function readAppVersion(gameDir) {
  const plist = join(gameDir, STEAM_GAME_APP, 'Contents/Info.plist');
  if (!existsSync(plist)) {
    throw new Error(`找不到 Steam 版 PoE 2 應用程式：${plist}`);
  }
  const output = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleVersion', plist], {
    encoding: 'utf8',
  }).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(output)) {
    throw new Error(`無法辨識 PoE 2 版本號：${output}`);
  }
  return output;
}

export function readSteamManifest(gameDir) {
  const steamAppsDir = resolve(gameDir, '..', '..');
  const manifestPath = join(steamAppsDir, `appmanifest_${STEAM_APP_ID}.acf`);
  if (!existsSync(manifestPath)) {
    return null;
  }
  const text = readFileSync(manifestPath, 'utf8');
  const readKey = key => text.match(new RegExp(`"${key}"\\s+"([^"]*)"`))?.[1] ?? null;
  const userConfigBlock = text.match(/"UserConfig"\s*\{([^}]*)\}/s)?.[1] ?? '';
  const steamLanguage = userConfigBlock.match(/"language"\s+"([^"]*)"/)?.[1] ?? null;
  return {
    manifestPath,
    buildId: readKey('buildid'),
    targetBuildId: readKey('TargetBuildID'),
    stateFlags: readKey('StateFlags'),
    steamLanguage,
  };
}

export function assertSteamNotUpdating(gameDir) {
  const manifest = readSteamManifest(gameDir);
  if (!manifest || !manifest.stateFlags) return;
  if (manifest.stateFlags !== '4') {
    throw new Error(
      `Steam 正在更新或驗證 Path of Exile 2（StateFlags=${manifest.stateFlags}），請等待 Steam 完成後再執行。`,
    );
  }
}

export function assertGameNotRunning(gameDir) {
  const appMacOsPrefix = join(gameDir, STEAM_GAME_APP, 'Contents/MacOS') + '/';
  const output = execFileSync('/bin/ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' });
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, pid, command] = match;
    if (
      command.startsWith(appMacOsPrefix) ||
      /(?:^|\/)(?:PathOfExileClient\.app\/Contents\/MacOS\/)?Path of Exile 2$/.test(command)
    ) {
      throw new Error(`Path of Exile 2 仍在執行中（PID ${pid}），請先完全關閉遊戲再繼續。`);
    }
  }
}

export function writeFileAtomicSync(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(tempPath, 'wx', 0o644);
  try {
    const buffers = Array.isArray(data) ? data : [Buffer.isBuffer(data) ? data : Buffer.from(data)];
    let offset = 0;
    for (const buf of buffers) {
      let written = 0;
      while (written < buf.length) {
        const n = writeSync(fd, buf, written, buf.length - written, offset);
        written += n;
        offset += n;
      }
    }
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(tempPath); } catch {}
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(tempPath, targetPath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function splitIniPreservingStyle(rawText) {
  const hasBom = rawText.startsWith('\ufeff');
  const body = hasBom ? rawText.slice(1) : rawText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = body.endsWith('\n');
  const lines = body.length === 0 ? [] : body.split(/\r\n|\n/);
  if (hasTrailingEol && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return { hasBom, eol, hasTrailingEol, lines };
}

function joinIniPreservingStyle({ hasBom, eol, hasTrailingEol, lines }) {
  const joined = lines.join(eol) + (hasTrailingEol || lines.length > 0 ? eol : '');
  return (hasBom ? '\ufeff' : '') + joined;
}

function findLanguageEntry(lines) {
  let currentSection = null;
  let languageSectionIndex = -1;
  let languageLineIndex = -1;
  let languageSectionOfLine = null;
  let languageValue = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1];
      if (currentSection.toUpperCase() === 'LANGUAGE' && languageSectionIndex === -1) {
        languageSectionIndex = i;
      }
      continue;
    }
    const kvMatch = lines[i].match(/^\s*language\s*=\s*([^\s;#]*)/i);
    if (kvMatch) {
      // Prefer [LANGUAGE] if multiple exist; otherwise keep the first match.
      if (languageLineIndex === -1 || currentSection?.toUpperCase() === 'LANGUAGE') {
        languageLineIndex = i;
        languageSectionOfLine = currentSection;
        languageValue = kvMatch[1] || null;
      }
    }
  }
  return { languageSectionIndex, languageLineIndex, languageSectionOfLine, languageValue };
}

export function readConfigLanguageState(iniPath) {
  if (!existsSync(iniPath)) {
    return {
      existed: false,
      hadLanguageKey: false,
      section: null,
      value: null,
    };
  }
  const raw = readFileSync(iniPath, 'utf8');
  const { lines } = splitIniPreservingStyle(raw);
  const found = findLanguageEntry(lines);
  return {
    existed: true,
    hadLanguageKey: found.languageLineIndex >= 0,
    section: found.languageSectionOfLine,
    value: found.languageValue && LOCALE_VALUE.test(found.languageValue) ? found.languageValue : found.languageValue,
  };
}

export function planConfigLanguageChange(iniPath, localeCode) {
  if (!LOCALE_VALUE.test(localeCode)) {
    throw new Error(`無效的語言代碼：${localeCode}`);
  }
  const existed = existsSync(iniPath);
  const raw = existed ? readFileSync(iniPath, 'utf8') : '\ufeff';
  const parsed = splitIniPreservingStyle(raw);
  const found = findLanguageEntry(parsed.lines);

  const snapshot = {
    existed,
    hadLanguageKey: found.languageLineIndex >= 0,
    section: found.languageSectionOfLine,
    previousValue: found.languageValue,
    createdLanguageSection: false,
  };

  if (found.languageLineIndex >= 0) {
    parsed.lines[found.languageLineIndex] = `language=${localeCode}`;
  } else if (found.languageSectionIndex >= 0) {
    parsed.lines.splice(found.languageSectionIndex + 1, 0, `language=${localeCode}`);
  } else {
    parsed.lines.push('[LANGUAGE]', `language=${localeCode}`);
    snapshot.createdLanguageSection = true;
  }

  return { snapshot, content: joinIniPreservingStyle(parsed) };
}

export function setConfigLanguage(iniPath, localeCode) {
  const { snapshot, content } = planConfigLanguageChange(iniPath, localeCode);
  writeFileAtomicSync(iniPath, content);
  return snapshot;
}

export function restoreConfigLanguage(iniPath, snapshot) {
  if (!snapshot) return false;
  if (!existsSync(iniPath)) return false;
  const raw = readFileSync(iniPath, 'utf8');
  const parsed = splitIniPreservingStyle(raw);
  const found = findLanguageEntry(parsed.lines);

  if (snapshot.hadLanguageKey && snapshot.previousValue) {
    if (found.languageLineIndex >= 0) {
      parsed.lines[found.languageLineIndex] = `language=${snapshot.previousValue}`;
    } else if (found.languageSectionIndex >= 0) {
      parsed.lines.splice(found.languageSectionIndex + 1, 0, `language=${snapshot.previousValue}`);
    } else {
      const sectionName = snapshot.section || 'LANGUAGE';
      parsed.lines.push(`[${sectionName}]`, `language=${snapshot.previousValue}`);
    }
    writeFileAtomicSync(iniPath, joinIniPreservingStyle(parsed));
    return true;
  }

  // Originally had no language= key; remove the line we added (and empty [LANGUAGE] if we created it).
  if (found.languageLineIndex >= 0) {
    parsed.lines.splice(found.languageLineIndex, 1);
    if (snapshot.createdLanguageSection) {
      const secIdx = parsed.lines.findIndex(line => line.trim().toUpperCase() === '[LANGUAGE]');
      if (secIdx >= 0) {
        let nextNonEmpty = secIdx + 1;
        while (nextNonEmpty < parsed.lines.length && parsed.lines[nextNonEmpty].trim() === '') {
          nextNonEmpty++;
        }
        const sectionIsEmpty =
          nextNonEmpty >= parsed.lines.length || /^\[[^\]]+\]$/.test(parsed.lines[nextNonEmpty].trim());
        if (sectionIsEmpty) {
          parsed.lines.splice(secIdx, 1);
        }
      }
    }
    writeFileAtomicSync(iniPath, joinIniPreservingStyle(parsed));
    return true;
  }
  return false;
}

export function launchSteamGame() {
  execFileSync('/usr/bin/open', [`steam://rungameid/${STEAM_APP_ID}`]);
}
