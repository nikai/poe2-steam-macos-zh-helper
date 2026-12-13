import { decodeBundle } from './bundle.mjs';

const MURMUR_MULTIPLIER = 0xc6a4a7935bd1e995n;
const MURMUR_SEED = 0x1337b33fn;

export function murmurPath(path) {
  const bytes = Buffer.from(path.toLowerCase(), 'utf8');
  const multiply = value => BigInt.asUintN(64, value * MURMUR_MULTIPLIER);
  let hash = MURMUR_SEED ^ multiply(BigInt(bytes.length));
  let cursor = 0;
  for (; cursor + 8 <= bytes.length; cursor += 8) {
    let word = multiply(bytes.readBigUInt64LE(cursor));
    word = multiply(word ^ (word >> 47n));
    hash = multiply(hash ^ word);
  }
  if (cursor < bytes.length) {
    let tail = 0n;
    for (let shift = 0n; cursor < bytes.length; cursor++, shift += 8n) {
      tail |= BigInt(bytes[cursor]) << shift;
    }
    hash = multiply(hash ^ tail);
  }
  hash = multiply(hash ^ (hash >> 47n));
  return hash ^ (hash >> 47n);
}

export function parsePathBlock(data) {
  const paths = [];
  let buildingPrefixes = false;
  let prefixes = [];
  let cursor = 0;
  while (cursor < data.length) {
    if (cursor + 4 > data.length) {
      throw new Error('Truncated path entry prefix index');
    }
    const prefixIndex = data.readUInt32LE(cursor);
    cursor += 4;
    if (prefixIndex === 0) {
      buildingPrefixes = !buildingPrefixes;
      if (buildingPrefixes) prefixes = [];
      continue;
    }
    const end = data.indexOf(0, cursor);
    if (end === -1) {
      throw new Error('Unterminated path string in bundle index');
    }
    const text = data.toString('utf8', cursor, end);
    const full = (prefixes[prefixIndex - 1] ?? '') + text;
    (buildingPrefixes ? prefixes : paths).push(full);
    cursor = end + 1;
  }
  return paths;
}

export function parseIndexData(data) {
  let cursor = 0;
  function readU32() {
    if (cursor + 4 > data.length) {
      throw new Error('Truncated bundle index');
    }
    const value = data.readUInt32LE(cursor);
    cursor += 4;
    return value;
  }
  function take(length) {
    if (cursor + length > data.length) {
      throw new Error('Truncated bundle index payload');
    }
    const slice = data.subarray(cursor, cursor + length);
    cursor += length;
    return slice;
  }

  const bundleCount = readU32();
  const bundles = [];
  for (let i = 0; i < bundleCount; i++) {
    const nameLen = readU32();
    const name = take(nameLen).toString('utf8');
    const size = readU32();
    bundles.push({ name, size });
  }

  const fileCount = readU32();
  const files = Buffer.from(take(fileCount * 20));

  const directoryCount = readU32();
  const directories = Buffer.from(take(directoryCount * 20));

  const pathsBundleRaw = Buffer.from(data.subarray(cursor));
  const { data: paths } = decodeBundle(pathsBundleRaw);

  return {
    bundles,
    fileCount,
    files,
    directoryCount,
    directories,
    pathsBundleRaw,
    paths,
  };
}

export function parseIndexFile(buffer) {
  const { data, header, codec } = decodeBundle(buffer);
  const parsed = parseIndexData(data);
  return { ...parsed, header, codec };
}

export function iterAllIndexPaths(index, onPath) {
  for (let cursor = 0; cursor < index.directories.length; cursor += 20) {
    const start = index.directories.readUInt32LE(cursor + 8);
    const size = index.directories.readUInt32LE(cursor + 12);
    if (start + size > index.paths.length) {
      throw new Error(`Invalid directory path table range (${start}..${start + size} > ${index.paths.length})`);
    }
    for (const rawPath of parsePathBlock(index.paths.subarray(start, start + size))) {
      onPath(rawPath.toLowerCase());
    }
  }
}

export function locateAssets(index, paths) {
  const wanted = new Map();
  for (const path of paths) {
    const normalized = path.toLowerCase();
    wanted.set(murmurPath(normalized), normalized);
  }
  const locations = new Map();
  for (let cursor = 0; cursor < index.files.length && wanted.size > 0; cursor += 20) {
    const hash = index.files.readBigUInt64LE(cursor);
    const path = wanted.get(hash);
    if (path === undefined) continue;
    wanted.delete(hash);
    const bundleIndex = index.files.readUInt32LE(cursor + 8);
    const offset = index.files.readUInt32LE(cursor + 12);
    const size = index.files.readUInt32LE(cursor + 16);
    const bundle = index.bundles[bundleIndex];
    if (!bundle || offset + size > bundle.size || size === 0) {
      throw new Error(`Invalid indexed asset range for ${path}`);
    }
    locations.set(path, cursor);
  }
  if (wanted.size > 0) {
    throw new Error(`Missing required indexed asset(s): ${[...wanted.values()].slice(0, 10).join(', ')}`);
  }
  return locations;
}

export function readFileEntry(index, cursor) {
  return {
    hash: index.files.readBigUInt64LE(cursor),
    bundleIndex: index.files.readUInt32LE(cursor + 8),
    offset: index.files.readUInt32LE(cursor + 12),
    size: index.files.readUInt32LE(cursor + 16),
  };
}

export function writeFileEntryLocation(index, cursor, bundleIndex, offset, size) {
  index.files.writeUInt32LE(bundleIndex, cursor + 8);
  index.files.writeUInt32LE(offset, cursor + 12);
  index.files.writeUInt32LE(size, cursor + 16);
}

export function serializeIndexParts(index) {
  const bundleParts = [Buffer.alloc(4)];
  bundleParts[0].writeUInt32LE(index.bundles.length, 0);
  for (const bundle of index.bundles) {
    const nameBytes = Buffer.from(bundle.name, 'utf8');
    const entry = Buffer.allocUnsafe(4 + nameBytes.length + 4);
    entry.writeUInt32LE(nameBytes.length, 0);
    nameBytes.copy(entry, 4);
    entry.writeUInt32LE(bundle.size, 4 + nameBytes.length);
    bundleParts.push(entry);
  }
  const bundleSection = Buffer.concat(bundleParts);

  const fileCountBuf = Buffer.alloc(4);
  fileCountBuf.writeUInt32LE(index.fileCount, 0);

  const dirCountBuf = Buffer.alloc(4);
  dirCountBuf.writeUInt32LE(index.directoryCount, 0);

  return [
    bundleSection,
    fileCountBuf,
    index.files,
    dirCountBuf,
    index.directories,
    index.pathsBundleRaw,
  ];
}
