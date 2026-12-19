import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const html = readFileSync(new URL('../ui.html', import.meta.url), 'utf8');
const start = html.indexOf('// ZIP-START');
const end = html.indexOf('// ZIP-END');
assert.ok(start > 0 && end > start, 'zip markers present in ui.html');
const { buildZip, crc32 } = new Function(html.slice(start, end) + '\nreturn { buildZip, crc32 };')();

function findPython() {
  for (const cmd of ['python', 'python3', 'py']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === '3') return cmd;
  }
  return null;
}

const files = [
  { path: 'README.md', data: '# Hello\n\n' + 'repeat me '.repeat(500) },
  { path: 'document.json', data: JSON.stringify({ a: 1, name: 'Кубиланд ✓' }) },
  { path: 'screens/привет/ünïcode--1-2.json', data: '{"x":1}' },
  { path: 'png/screen.png', data: new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0, 1, 2, 3, 255]) },
  { path: 'svg/icon.svg', data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
  { path: 'images/big.bin', data: Uint8Array.from({ length: 70000 }, (_, i) => (i * 7919) & 255).buffer },
  { path: 'empty.json', data: '' }
];

test('crc32 matches the reference value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

test('builds a zip that Python validates byte for byte', async (t) => {
  const python = findPython();
  if (!python) {
    t.skip('Python 3 not found');
    return;
  }
  const blob = await buildZip(files, new Date(2026, 11, 19, 16, 30, 10));
  const bytes = new Uint8Array(await blob.arrayBuffer());
  // Compressible text is deflated (method 8) and binaries are stored (method 0).
  const view = new DataView(bytes.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint16(8, true), 8, 'README.md deflated');

  const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
  try {
    const zipPath = join(dir, 'out.zip');
    writeFileSync(zipPath, bytes);
    const expected = files.map((f) => ({
      path: f.path,
      hex: Buffer.from(typeof f.data === 'string' ? new TextEncoder().encode(f.data) : new Uint8Array(f.data)).toString('hex')
    }));
    const expectedPath = join(dir, 'expected.json');
    writeFileSync(expectedPath, JSON.stringify(expected));
    const script = [
      'import json, sys, zipfile',
      'z = zipfile.ZipFile(sys.argv[1])',
      'assert z.testzip() is None, "testzip failed"',
      'exp = json.load(open(sys.argv[2], encoding="utf-8"))',
      'assert [i.filename for i in z.infolist()] == [e["path"] for e in exp], [i.filename for i in z.infolist()]',
      'for e in exp:',
      '    assert z.read(e["path"]).hex() == e["hex"], e["path"]',
      'info = z.getinfo("png/screen.png")',
      'assert info.compress_type == zipfile.ZIP_STORED',
      'assert info.date_time == (2026, 12, 19, 16, 30, 10), info.date_time',
      'assert z.getinfo("README.md").compress_type == zipfile.ZIP_DEFLATED',
      'print("ok")'
    ].join('\n');
    const r = spawnSync(python, ['-I', '-c', script, zipPath, expectedPath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses more entries than a zip without ZIP64 allows', async () => {
  const many = Array.from({ length: 65536 }, (_, i) => ({ path: 'f' + i + '.bin', data: new Uint8Array(0) }));
  await assert.rejects(buildZip(many), /65535.*selection/);
});
