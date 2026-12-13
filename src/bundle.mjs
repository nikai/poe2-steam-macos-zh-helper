import { decompressUnsafe } from 'ooz-wasm';

export const BUNDLE_HEADER_SIZE = 60;
export const DEFAULT_CHUNK_SIZE = 262144;
export const DEFAULT_COMPRESSOR = 12; // Oodle Leviathan
export const DEFAULT_CODEC = 12;

export function parseBundleHeader(buffer) {
  if (buffer.length < BUNDLE_HEADER_SIZE) {
    throw new Error(`Bundle too short for header (${buffer.length} bytes)`);
  }
  const uncompressedSize = buffer.readUInt32LE(0);
  const compressedSize = buffer.readUInt32LE(4);
  const headSize = buffer.readUInt32LE(8);
  const compressor = buffer.readUInt32LE(12);
  const unk10 = buffer.readUInt32LE(16);
  const uncompressedSize64 = buffer.readBigUInt64LE(20);
  const compressedSize64 = buffer.readBigUInt64LE(28);
  const chunkCount = buffer.readUInt32LE(36);
  const chunkSize = buffer.readUInt32LE(40);
  const payloadOffset = BUNDLE_HEADER_SIZE + chunkCount * 4;

  if (uncompressedSize === 0 || chunkSize === 0) {
    throw new Error(`Invalid bundle dimensions (size=${uncompressedSize}, chunkSize=${chunkSize})`);
  }
  if (chunkCount !== Math.ceil(uncompressedSize / chunkSize)) {
    throw new Error(`Bundle chunk count mismatch (expected ${Math.ceil(uncompressedSize / chunkSize)}, got ${chunkCount})`);
  }
  if (payloadOffset !== 12 + headSize) {
    throw new Error(`Bundle header size mismatch (headSize=${headSize}, chunkCount=${chunkCount})`);
  }
  if (payloadOffset + compressedSize !== buffer.length) {
    throw new Error(`Bundle length mismatch (expected ${payloadOffset + compressedSize}, got ${buffer.length})`);
  }
  if (Number(uncompressedSize64) !== uncompressedSize || Number(compressedSize64) !== compressedSize) {
    throw new Error('Bundle 32-bit and 64-bit size fields disagree');
  }

  return {
    uncompressedSize,
    compressedSize,
    headSize,
    compressor,
    unk10,
    chunkCount,
    chunkSize,
    payloadOffset,
  };
}

export function decodeBundle(buffer) {
  const header = parseBundleHeader(buffer);
  const decoded = Buffer.allocUnsafe(header.uncompressedSize);
  let input = header.payloadOffset;
  let output = 0;
  let codec = null;

  for (let chunk = 0; chunk < header.chunkCount; chunk++) {
    const packedChunkSize = buffer.readUInt32LE(BUNDLE_HEADER_SIZE + chunk * 4);
    const decodedChunkSize = Math.min(header.chunkSize, header.uncompressedSize - output);
    if (packedChunkSize < 2 || input + packedChunkSize > buffer.length) {
      throw new Error(`Invalid compressed chunk ${chunk} size (${packedChunkSize})`);
    }
    const compressed = buffer.subarray(input, input + packedChunkSize);
    codec ??= compressed[1] & 0x7f;
    const raw = decompressUnsafe(compressed, decodedChunkSize);
    decoded.set(raw, output);
    input += packedChunkSize;
    output += decodedChunkSize;
  }

  if (input !== buffer.length || output !== header.uncompressedSize) {
    throw new Error('Mismatched bundle decoded byte count');
  }
  return { data: decoded, header, codec: codec ?? DEFAULT_CODEC };
}

export function encodeRawOodleBlock(bytes, codec = DEFAULT_CODEC) {
  if (bytes.length === 0) {
    throw new Error('Cannot encode an empty Oodle block');
  }
  const block = Buffer.allocUnsafe(bytes.length + 2);
  block[0] = 0xcc;
  block[1] = codec & 0x7f;
  bytes.copy(block, 2);
  const roundTrip = decompressUnsafe(block, bytes.length);
  if (roundTrip.length !== bytes.length || Buffer.compare(bytes, roundTrip) !== 0) {
    throw new Error('Raw Oodle block round-trip verification failed');
  }
  return block;
}

export function encodeRawBundle(payload, options = {}) {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const compressor = options.compressor ?? DEFAULT_COMPRESSOR;
  const unk10 = options.unk10 ?? 1;
  const codec = options.codec ?? DEFAULT_CODEC;

  const chunksInput = Array.isArray(payload) ? payload : [payload];
  const uncompressedSize = chunksInput.reduce((sum, part) => sum + part.length, 0);
  if (uncompressedSize === 0 || uncompressedSize > 0xffffffff) {
    throw new Error(`Unsupported bundle uncompressed size: ${uncompressedSize}`);
  }
  if (chunkSize <= 0 || chunkSize > 0xffffffff) {
    throw new Error(`Invalid bundle chunk size: ${chunkSize}`);
  }

  const chunkCount = Math.ceil(uncompressedSize / chunkSize);
  const chunkSizes = Buffer.alloc(chunkCount * 4);
  const blocks = [];
  let compressedSize = 0;

  let partIndex = 0;
  let partOffset = 0;
  for (let chunk = 0; chunk < chunkCount; chunk++) {
    const needed = Math.min(chunkSize, uncompressedSize - chunk * chunkSize);
    let rawChunk;
    if (partOffset === 0 && chunksInput[partIndex].length >= needed) {
      rawChunk = chunksInput[partIndex].subarray(0, needed);
      partOffset += needed;
      if (partOffset === chunksInput[partIndex].length) {
        partIndex++;
        partOffset = 0;
      }
    } else if (partOffset + needed <= chunksInput[partIndex].length) {
      rawChunk = chunksInput[partIndex].subarray(partOffset, partOffset + needed);
      partOffset += needed;
      if (partOffset === chunksInput[partIndex].length) {
        partIndex++;
        partOffset = 0;
      }
    } else {
      rawChunk = Buffer.allocUnsafe(needed);
      let written = 0;
      while (written < needed) {
        const current = chunksInput[partIndex];
        const available = current.length - partOffset;
        const copyLen = Math.min(needed - written, available);
        current.copy(rawChunk, written, partOffset, partOffset + copyLen);
        written += copyLen;
        partOffset += copyLen;
        if (partOffset === current.length) {
          partIndex++;
          partOffset = 0;
        }
      }
    }
    const block = encodeRawOodleBlock(rawChunk, codec);
    chunkSizes.writeUInt32LE(block.length, chunk * 4);
    compressedSize += block.length;
    blocks.push(block);
  }

  if (compressedSize > 0xffffffff) {
    throw new Error(`Encoded bundle exceeds 32-bit size limit (${compressedSize})`);
  }

  const header = Buffer.alloc(BUNDLE_HEADER_SIZE);
  header.writeUInt32LE(uncompressedSize, 0);
  header.writeUInt32LE(compressedSize, 4);
  header.writeUInt32LE(48 + chunkSizes.length, 8);
  header.writeUInt32LE(compressor, 12);
  header.writeUInt32LE(unk10, 16);
  header.writeBigUInt64LE(BigInt(uncompressedSize), 20);
  header.writeBigUInt64LE(BigInt(compressedSize), 28);
  header.writeUInt32LE(chunkCount, 36);
  header.writeUInt32LE(chunkSize, 40);

  return [header, chunkSizes, ...blocks];
}
