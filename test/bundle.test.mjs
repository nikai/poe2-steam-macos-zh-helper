import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBundle, encodeRawBundle, parseBundleHeader } from '../src/bundle.mjs';

test('encodeRawBundle and decodeBundle round-trip multi-chunk payloads', () => {
  const payload = Buffer.alloc(600000);
  for (let i = 0; i < payload.length; i++) {
    payload[i] = (i * 31 + 17) & 0xff;
  }

  const segments = encodeRawBundle(payload, { chunkSize: 262144, codec: 12, compressor: 12 });
  const combined = Buffer.concat(segments);
  const header = parseBundleHeader(combined);

  assert.equal(header.uncompressedSize, payload.length);
  assert.equal(header.chunkCount, 3);
  assert.equal(header.chunkSize, 262144);
  assert.equal(header.headSize, 48 + 3 * 4);

  const decoded = decodeBundle(combined);
  assert.equal(decoded.codec, 12);
  assert.deepEqual(decoded.data, payload);
});

test('encodeRawBundle handles chunk boundaries across array of buffer segments', () => {
  const parts = [
    Buffer.from('A'.repeat(100)),
    Buffer.from('B'.repeat(250)),
    Buffer.from('C'.repeat(75)),
  ];
  const segments = encodeRawBundle(parts, { chunkSize: 128, codec: 6 });
  const combined = Buffer.concat(segments);
  const decoded = decodeBundle(combined);

  assert.equal(decoded.header.chunkCount, 4);
  assert.equal(decoded.codec, 6);
  assert.deepEqual(decoded.data, Buffer.concat(parts));
});

test('parseBundleHeader rejects truncated or mismatched headers', () => {
  assert.throws(() => parseBundleHeader(Buffer.alloc(10)), /too short/i);
  const valid = Buffer.concat(encodeRawBundle(Buffer.from('hello world'), { chunkSize: 64 }));
  const truncated = valid.subarray(0, valid.length - 1);
  assert.throws(() => parseBundleHeader(truncated), /length mismatch/i);
});
