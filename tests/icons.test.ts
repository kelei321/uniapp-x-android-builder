import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { configureIcons } from '../packages/builder-core/icons.js';
import { configureSplash, loadLaunch, parseLaunch, renderSquare } from '../packages/builder-core/launch.js';
import { PNG } from 'pngjs';

const roots: string[] = [];
const manifest = '<manifest><application android:icon="@mipmap/ic_launcher" android:roundIcon="@mipmap/ic_launcher_round"/></manifest>';
const sizes = { hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
function png(width: number, height = width, rawSize = height * (1 + width * 4)): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length);
    header.write(type, 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
    return Buffer.concat([header, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(rawSize))), chunk('IEND', Buffer.alloc(0))]);
}
function fixture(iconSizes: Record<string, number> = sizes) {
  const root = mkdtempSync(join(tmpdir(), 'uxicons-'));
  roots.push(root);
  const project = join(root, 'sdk');
  const source = join(root, 'business');
  const manifestPath = join(project, 'app/src/main/AndroidManifest.xml');
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, manifest);
  mkdirSync(join(source, 'package'), { recursive: true });
  const declarations: Record<string, string> = {};
  for (const [density, size] of Object.entries(iconSizes)) {
    declarations[density] = 'package/' + density + '.png';
    writeFileSync(join(source, declarations[density]!), png(size));
  }
  return { project, source, manifestPath, declarations };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('4.87 launcher icon assembly', () => {
  it('generates all densities, keeps transparent padding and only styles the entry activity', () => {
    const f = fixture();
    const theme = 'android:theme="@style/Theme.Uniappxnativepackage"';
    writeFileSync(f.manifestPath, manifest.replace('/>', ' ' + theme + '><activity android:name=".MainActivity" ' + theme + '/></application>'));
    const image = new PNG({ width: 256, height: 256 });
    image.data.fill(255);
    writeFileSync(join(f.source, 'icon.png'), PNG.sync.write(image));
    const assets = loadLaunch(parseLaunch({ icon: 'icon.png', splash: { background: '#00AC60' } }, f.source));
    const result = configureIcons(f.project, f.source, {}, size => renderSquare(assets.icon!, size));
    for (const { density, target } of result) {
      const actual = PNG.sync.read(readFileSync(join(f.project, target)));
      expect([actual.width, actual.height]).toEqual([sizes[density], sizes[density]]);
    }
    configureSplash(f.project, assets);
    const res = join(f.project, 'app/src/main/res');
    const xml = readFileSync(f.manifestPath, 'utf8');
    expect(xml).toContain(theme);
    expect(xml).toContain('android:name=".MainActivity" android:theme="@style/UxLaunch"');
    expect(readFileSync(join(res, 'values/uxbuilder_launch.xml'), 'utf8')).toContain('#00AC60');
    expect(readFileSync(join(res, 'values-v31/uxbuilder_launch.xml'), 'utf8')).toContain('android:windowSplashScreenAnimatedIcon');
    const system = PNG.sync.read(readFileSync(join(res, 'drawable-xxxhdpi-v31/uxbuilder_system_logo.png')));
    expect(system.data[3]).toBe(0);
    expect(system.data[(576 * 1152 + 576) * 4 + 3]).toBe(255);
  });

  it('rejects undersized, rectangular or invalid overrides before assembly', () => {
    const f = fixture();
    expect(() => loadLaunch({ icon: join(f.source, 'package/hdpi.png') })).toThrow(/192/);
    const path = join(f.source, 'wide.png');
    writeFileSync(path, png(256, 192));
    expect(() => loadLaunch({ splash: { logo: path, background: '#FFFFFF' } })).toThrow(/正方形/);
    expect(() => parseLaunch({ splash: { background: '#fff<bad>' } })).toThrow(/RRGGBB/);
    expect(() => parseLaunch({ icon: 'bad.jpg' }, f.source)).toThrow(/PNG/);
    expect(() => configureSplash(f.project, loadLaunch({ splash: { background: '#FFFFFF' } }))).toThrow(/主题/);
  });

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
  it('accepts observed business icon sizes without changing bytes or dimensions', () => {
    const actualSizes = { hdpi: 36, xhdpi: 46, xxhdpi: 72, xxxhdpi: 97 };
    const f = fixture(actualSizes);
    const result = configureIcons(f.project, f.source, f.declarations);
    expect(result).toHaveLength(4);
    expect(readFileSync(f.manifestPath, 'utf8').match(/@mipmap\/uxbuilder_launcher/g)).toHaveLength(2);
    for (const item of result) {
      const source = readFileSync(join(f.source, f.declarations[item.density]!));
      const copied = readFileSync(join(f.project, item.target));
      expect(copied).toEqual(source);
      expect(copied.readUInt32BE(16)).toBe(actualSizes[item.density]);
      expect(copied.readUInt32BE(20)).toBe(actualSizes[item.density]);
    }
  });
  it('accepts non-square positive dimensions without resizing', () => {
    const f = fixture();
    const bytes = png(36, 46);
    writeFileSync(join(f.source, 'package/hdpi.png'), bytes);
    const result = configureIcons(f.project, f.source, f.declarations);
    expect(readFileSync(join(f.project, result.find(item => item.density === 'hdpi')!.target))).toEqual(bytes);
  });
  it('rejects missing, escaping or invalid icons before modifying resources', () => {
    const f = fixture();
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, hdpi: '../bad.png' })).toThrow('Invalid or missing icon path');
    const source = join(f.source, 'package/hdpi.png');
    const valid = readFileSync(source);
    for (const [width, height] of [[0, 36], [36, 0], [0x80000000, 1], [1, 0x80000000]] as const) {
      writeFileSync(source, png(width, height, 1));
      expect(() => configureIcons(f.project, f.source, f.declarations)).toThrow('Invalid PNG icon dimensions');
    }
    const corrupt = Buffer.from(valid);
    corrupt[29] = corrupt[29]! ^ 1;
    writeFileSync(source, corrupt);
    expect(() => configureIcons(f.project, f.source, f.declarations)).toThrow('Invalid PNG chunk');
    writeFileSync(source, valid.subarray(0, -12));
    expect(() => configureIcons(f.project, f.source, f.declarations)).toThrow('Incomplete PNG icon');
    writeFileSync(source, Buffer.from('not PNG'));
    expect(() => configureIcons(f.project, f.source, f.declarations)).toThrow('Invalid PNG icon');
    writeFileSync(source, Buffer.alloc(8 * 1024 * 1024 + 1));
    expect(() => configureIcons(f.project, f.source, f.declarations)).toThrow('Unsafe icon path');
    writeFileSync(source, valid);
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, xxxhdpi: 'package/missing.png' })).toThrow();
    expect(() => configureIcons(f.project, f.source, { ...f.declarations, mdpi: 'package/mdpi.png' })).toThrow('Unsupported icon density');
    expect(readFileSync(f.manifestPath, 'utf8')).toBe(manifest);
    expect(existsSync(join(f.project, 'app/src/main/res'))).toBe(false);
  });
});
