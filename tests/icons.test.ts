import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { configureIcons } from '../packages/builder-core/icons.js';

const roots: string[] = [];
const manifest = '<manifest><application android:icon="@mipmap/ic_launcher" android:roundIcon="@mipmap/ic_launcher_round"/></manifest>';
const sizes = { hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
function png(size: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length);
    header.write(type, 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
    return Buffer.concat([header, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(size * (1 + size * 4)))), chunk('IEND', Buffer.alloc(0))]);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uxicons-'));
  roots.push(root);
  const project = join(root, 'sdk');
  const source = join(root, 'business');
  const manifestPath = join(project, 'app/src/main/AndroidManifest.xml');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, manifest);
  mkdirSync(join(source, 'package'), { recursive: true });
  const declarations: Record<string, string> = {};
  for (const [density, size] of Object.entries(sizes)) {
    declarations[density] = 'package/' + density + '.png';
    writeFileSync(join(source, declarations[density]!), png(size));
  }
  return { project, source, manifestPath, declarations };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('4.87 launcher icon assembly', () => {
  it('copies all declared icons under a new resource name and updates both references', () => {
    const f = fixture();
    const result = configureIcons(f.project, f.source, f.declarations);
    expect(result).toHaveLength(4);
    expect(readFileSync(f.manifestPath, 'utf8').match(/@mipmap\/uxbuilder_launcher/g)).toHaveLength(2);
    for (const item of result) {
      expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(readFileSync(join(f.project, item.target))).toEqual(readFileSync(join(f.source, f.declarations[item.density]!)));
    }
  });
  it('rejects missing, escaping or incorrectly sized icons before modifying resources', () => {
    const f = fixture();
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, hdpi: '../bad.png' })).toThrow('Invalid or missing icon path');
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, hdpi: 'package/xhdpi.png' })).toThrow('Invalid PNG icon dimensions');
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, xxxhdpi: 'package/missing.png' })).toThrow();
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, mdpi: 'package/mdpi.png' })).toThrow('Unsupported icon density');
    expect(readFileSync(f.manifestPath, 'utf8')).toBe(manifest);
    expect(existsSync(join(f.project, 'app/src/main/res'))).toBe(false);
  });
});
