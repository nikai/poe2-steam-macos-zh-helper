const SEPARATOR = Buffer.alloc(8, 0xbb);

const STABLE_STRING_ID_TABLES = new Set([
  'baseitemtypes',
  'passiveskills',
  'mods',
  'itemclasses',
  'clientstrings',
  'clientstrings2',
  'activeskills',
  'ascendancy',
  'quest',
  'questtrackergroup',
  'mappins',
  'completionnotifications',
  'worldareas',
  'endgamemapobjectives',
].map(name => `${name}.datcl64`));

const FIXED_ROW_KEY_TABLES = new Map([
  ['queststates.datcl64', [[0, 20]]], // Quest reference and state order.
  ['endgamemaps.datcl64', [[0, 16]]], // Unique WorldAreas reference.
]);

export function parseDatcl64Layout(asset) {
  if (asset.length < 12) {
    throw new Error(`DATCL64 asset too short (${asset.length} bytes)`);
  }
  const rows = asset.readUInt32LE(0);
  const separator = asset.indexOf(SEPARATOR, 4);
  const rowBytes = rows === 0 ? 0 : (separator - 4) / rows;
  if (separator < 4 || !Number.isInteger(rowBytes) || rowBytes < 0) {
    throw new Error('Invalid DATCL64 row layout');
  }
  return { rows, separator, rowBytes };
}

export function readDatcl64String(asset, row, layout, column = 0) {
  if (column + 8 > layout.rowBytes) return null;
  const value = asset.readBigUInt64LE(4 + row * layout.rowBytes + column);
  if (value > BigInt(asset.length - layout.separator - 4)) return null;
  let offset = layout.separator + Number(value);
  const letters = [];
  while (offset + 4 <= asset.length && letters.length <= 240) {
    const code = asset.readUInt32LE(offset);
    if (code === 0) return letters.join('');
    if (code < 0x20 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    letters.push(String.fromCodePoint(code));
    offset += 4;
  }
  return null;
}

export function verifyQuestStateFlags(original, localized, layout) {
  if (layout.rows > 0 && layout.rowBytes < 52) {
    throw new Error('Invalid quest state flag columns');
  }
  function readFlagSlice(asset, fieldOffset) {
    const count = asset.readBigUInt64LE(fieldOffset);
    if (count === 0n) return Buffer.alloc(0);
    const start = asset.readBigUInt64LE(fieldOffset + 8) + BigInt(layout.separator);
    const end = start + count * 16n;
    if (start < BigInt(layout.separator + 8) || end > BigInt(asset.length)) {
      throw new Error('Quest flag list outside its data table');
    }
    return asset.subarray(Number(start), Number(end));
  }
  for (let row = 0; row < layout.rows; row++) {
    const offset = 4 + row * layout.rowBytes;
    for (const column of [20, 36]) {
      if (!readFlagSlice(original, offset + column).equals(readFlagSlice(localized, offset + column))) {
        throw new Error(`Quest state flags differ in row ${row}`);
      }
    }
  }
}

export function isCompatibleDatcl64Table(tableName, original, localized) {
  const name = tableName.toLowerCase();
  const before = parseDatcl64Layout(original);
  const after = parseDatcl64Layout(localized);
  if (before.rows !== after.rows || before.rowBytes !== after.rowBytes) {
    return false;
  }

  const fixedKeys = FIXED_ROW_KEY_TABLES.get(name);
  if (!fixedKeys && !STABLE_STRING_ID_TABLES.has(name)) {
    return true;
  }

  if (before.rows > 0 && fixedKeys?.some(([, end]) => end > before.rowBytes)) {
    return false;
  }

  let sharedKeys = 0;
  for (let row = 0; row < before.rows; row++) {
    if (fixedKeys) {
      const offset = 4 + row * before.rowBytes;
      const matches = fixedKeys.every(([start, end]) =>
        original.subarray(offset + start, offset + end).equals(localized.subarray(offset + start, offset + end)));
      if (!matches) return false;
      sharedKeys++;
      continue;
    }
    const originalKey = readDatcl64String(original, row, before);
    if (!originalKey || !/^[A-Za-z][A-Za-z0-9_./:-]+$/.test(originalKey)) continue;
    const localizedKey = readDatcl64String(localized, row, after);
    if (originalKey !== localizedKey) return false;
    sharedKeys++;
  }

  if (before.rows > 0 && sharedKeys === 0) {
    return false;
  }
  if (name === 'queststates.datcl64') {
    verifyQuestStateFlags(original, localized, before);
  }
  return true;
}
