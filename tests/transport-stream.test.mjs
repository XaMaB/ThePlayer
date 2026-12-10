import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
async function module(name) {
  const result = await build({
    entryPoints: [
      new URL('../src/engines/hls/' + name + '.ts', import.meta.url).pathname,
    ],
    bundle: true,
    write: false,
    format: 'esm',
  });
  return import(
    'data:text/javascript;base64,' +
      Buffer.from(result.outputFiles[0].text).toString('base64')
  );
}
const { demux } = await module('transport-stream'),
  { psiCrc } = await module('psi');
function section(bytes) {
  const result = Uint8Array.from([...bytes, 0, 0, 0, 0]);
  const size = result.length - 3;
  result[1] = 0xb0 | (size >>> 8);
  result[2] = size & 255;
  new DataView(result.buffer).setUint32(
    result.length - 4,
    psiCrc(result.subarray(0, -4)),
  );
  return result;
}
function packet(pid, table) {
  const p = new Uint8Array(188).fill(255);
  p.set([0x47, 0x40 | (pid >>> 8), pid & 255, 0x10, 0]);
  p.set(table, 5);
  return p;
}
function stream(types) {
  const pat = packet(0, section([0, 0, 0, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0]));
  const pmt = packet(
    4096,
    section([
      2,
      0,
      0,
      0,
      1,
      0xc1,
      0,
      0,
      0xe1,
      0,
      0xf0,
      0,
      ...types.flatMap((type, i) => [type, 0xe1, i, 0xf0, 0]),
    ]),
  );
  return Uint8Array.from([...pat, ...pmt]);
}
test('TS rejects unsupported MPEG audio instead of silently dropping it', () => {
  for (const type of [0x03, 0x04])
    assert.throws(
      () => demux(stream([0x1b, type])),
      /AVC\/HEVC\/AAC\/AC-3 only/,
    );
});
test('TS rejects multiple video/audio streams even with mixed clear/encrypted stream types', () => {
  for (const types of [
    [0x1b, 0xdb],
    [0x0f, 0xcf],
    [0x81, 0x87],
    [0xc1, 0xc2],
    [0x1b, 0x24],
  ])
    assert.throws(() => demux(stream(types)), /Multiple same-kind/);
});
test('broadcast TS selects the first clear AAC PID in PMT order', () => {
  function pes(pid, value) {
    const p = packet(pid, []);
    p.set([0, 0, 1, 0xc0, 0, 4, 0x80, 0, 0, value], 4);
    return p;
  }
  const bytes = Uint8Array.from([
    ...stream([0x1b, 0x0f, 0x0f]),
    ...pes(258, 22),
    ...pes(257, 11),
  ]);
  assert.deepEqual(
    demux(bytes).map((p) => Array.from(p.data)),
    [[11]],
  );
  const tracks = [];
  assert.deepEqual(
    demux(bytes, tracks, 258).map((p) => Array.from(p.data)),
    [[22]],
  );
  assert.deepEqual(
    tracks.map((t) => t.pid),
    [257, 258],
  );
});

test('DVB service selection keeps composition and ancillary pages and ignores other services', async () => {
  const { dvbPage } = await module('dvb-overlay');
  const a = [15, 16, 0, 1, 0, 0],
    b = [15, 18, 0, 2, 0, 0],
    other = [15, 18, 0, 3, 0, 0];
  const service = { page: 1, ancillary: 2 };
  assert.deepEqual(
    [...dvbPage(Uint8Array.from([32, 0, ...a, ...other, ...b, 255]), service)],
    [32, 0, ...a, ...b, 255],
  );
  assert.equal(
    dvbPage(Uint8Array.from([32, 0, 15, 16, 0, 1, 0, 30]), service),
    undefined,
  );
});
