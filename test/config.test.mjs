import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readConfigLanguageState,
  restoreConfigLanguage,
  setConfigLanguage,
} from '../src/config.mjs';

test('setConfigLanguage and restoreConfigLanguage preserve BOM and CRLF when adding new [LANGUAGE] section', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poe2-cfg-'));
  try {
    const iniPath = join(dir, 'poe2_production_Config.ini');
    const original = '\ufeff[DISPLAY]\r\nfullscreen=true\r\n[GENERAL]\r\nallow_crossplay=true\r\n';
    writeFileSync(iniPath, original, 'utf8');

    const before = readConfigLanguageState(iniPath);
    assert.equal(before.existed, true);
    assert.equal(before.hadLanguageKey, false);

    const snapshot = setConfigLanguage(iniPath, 'ja-JP');
    assert.equal(snapshot.hadLanguageKey, false);
    assert.equal(snapshot.createdLanguageSection, true);

    const patched = readFileSync(iniPath, 'utf8');
    assert.ok(patched.startsWith('\ufeff'));
    assert.ok(patched.includes('[LANGUAGE]\r\nlanguage=ja-JP\r\n'));

    const afterState = readConfigLanguageState(iniPath);
    assert.equal(afterState.hadLanguageKey, true);
    assert.equal(afterState.value, 'ja-JP');

    const restored = restoreConfigLanguage(iniPath, snapshot);
    assert.equal(restored, true);
    assert.equal(readFileSync(iniPath, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setConfigLanguage and restoreConfigLanguage restore existing language value in-place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poe2-cfg-existing-'));
  try {
    const iniPath = join(dir, 'poe2_production_Config.ini');
    const original = '[LANGUAGE]\nlanguage=en\nchat_language=en\n';
    writeFileSync(iniPath, original, 'utf8');

    const snapshot = setConfigLanguage(iniPath, 'ja-JP');
    assert.equal(snapshot.hadLanguageKey, true);
    assert.equal(snapshot.previousValue, 'en');
    assert.equal(readFileSync(iniPath, 'utf8'), '[LANGUAGE]\nlanguage=ja-JP\nchat_language=en\n');

    restoreConfigLanguage(iniPath, snapshot);
    assert.equal(readFileSync(iniPath, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
