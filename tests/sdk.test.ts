import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZipArchive, ZIP_LIMITS } from '../packages/builder-core/sdk/zip.js';
import { SdkRegistry } from '../packages/builder-core/sdk/registry.js';
import { REQUIRED, RUNTIME } from '../packages/builder-core/sdk/adapter.js';
import { runCli } from '../packages/cli/commands.js';

type Item = { name: string; data?: Buffer; deflate?: boolean; descriptor?: boolean; mode?: number; flags?: number; declaredSize?: number; badCrc?: boolean };
function zip(items: Item[]): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const name = Buffer.from(item.name);
    const data = item.data ?? Buffer.alloc(0);
    const payload = item.deflate ? deflateRawSync(data) : data;
    const flags = (item.descriptor ? 8 : 0) | (item.flags ?? 0);
    const checksum = item.badCrc ? (crc32(data) ^ 1) >>> 0 : crc32(data);
    const size = item.declaredSize ?? data.length;
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6); local.writeUInt16LE(item.deflate ? 8 : 0, 8);
    if (!item.descriptor) {
      local.writeUInt32LE(checksum, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(size, 22);
    }
    local.writeUInt16LE(name.length, 26);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(0x0314, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8); entry.writeUInt16LE(item.deflate ? 8 : 0, 10);
    entry.writeUInt32LE(checksum, 16); entry.writeUInt32LE(payload.length, 20); entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(((item.mode ?? (item.name.endsWith('/') ? 0x41ed : 0x81a4)) << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(item.descriptor ? 16 : 0);
    if (item.descriptor) {
      descriptor.writeUInt32LE(0x08074b50); descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(payload.length, 8); descriptor.writeUInt32LE(size, 12);
    }
    const localRecord = Buffer.concat([local, name, payload, descriptor]);
    locals.push(localRecord); central.push(Buffer.concat([entry, name])); offset += localRecord.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function sdkItems(version = '4.87', prefix = 'sdk-fixture/'): Item[] {
  const text: Record<string, string> = {
    'uniappxnativepackage/gradle/libs.versions.toml': '[versions]\nagp = "8.12.0"\nkotlin = "2.2.0"\n',
    'uniappxnativepackage/gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://example.invalid/gradle-8.14.3-bin.zip\n',
    'uniappxnativepackage/app/build.gradle': 'android {\n compileSdk 34\n minSdk 24\n targetSdk 34\n}\n',
    'uniappxnativepackage/uniappx/build.gradle': 'android {\n compileSdk 34\n minSdk 21\n}\n',
  };
  const classes = zip([{ name: 'sample/Fixture.class', data: Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52]) }]);
  return REQUIRED.map(name => {
    let data: Buffer;
    if (name.endsWith('.aar')) {
      const entries: Item[] = [{ name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') }, { name: 'classes.jar', data: classes }];
      if (name === RUNTIME) entries.push({ name: 'assets/uni-app-x/version.json', data: Buffer.from(JSON.stringify({ version, hxVersion: version, uniRuntimeVersion: version, devVersion: { code: 14196 } })) });
      data = zip(entries);
    } else if (name.endsWith('.jar')) data = classes;
    else data = Buffer.from(text[name] ?? 'synthetic fixture');
    return { name: prefix + name, data, deflate: true, descriptor: true };
  });
}
let work: string, registry: SdkRegistry, source: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'uxsdk-'));
  registry = new SdkRegistry(join(work, 'registry'));
  source = join(work, 'archive.zip');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(work, { recursive: true, force: true }); });
function save(items = sdkItems()) { const data = zip(items); writeFileSync(source, data); return data; }

describe('bounded ZIP reader', () => {
  it('supports stored, deflated, data descriptor and unflagged UTF-8 paths', () => {
    const a = new ZipArchive(zip([{ name: '中文/file', data: Buffer.from('hello'), deflate: true, descriptor: true }, { name: 'stored', data: Buffer.from('world') }]));
    expect(a.file('中文/file').toString()).toBe('hello');
    expect(a.file('stored').toString()).toBe('world');
  });
  it.each(['../outside', '/absolute', 'C:/drive', 'dir\\file', 'x/../../outside', 'a//b', 'con.txt', 'a/b.', 'a:stream', 'CONIN('rejects unsafe path %s', name => {
    expect(() => new ZipArchive(zip([{ name }]))).toThrow('unsafe path');
  });
  it('rejects duplicate, case-colliding and file/directory conflicts', () => {
    for (const names of [['x','x'], ['X','x'], ['x','x/y'], ['x/y','x'], ['é','e\u0301']]) {
      expect(() => new ZipArchive(zip(names.map(name => ({ name }))))).toThrow('conflicting path');
    }
  });
  it('caps implicit directory expansion', () => {
    const items = Array.from({ length: 400 }, (_, i) => ({
      name: [String(i), ...Array.from({ length: 55 }, (_, j) => 'd' + j), 'file'].join('/'),
    }));
    expect(() => new ZipArchive(zip(items))).toThrow('expanded path count limit');
  });
  it('rejects special modes, encryption, invalid size and missing end record', () => {
    expect(() => new ZipArchive(zip([{ name: 'link', mode: 0xa1ff }]))).toThrow('special entry');
    expect(() => new ZipArchive(zip([{ name: 'encrypted', flags: 1 }]))).toThrow('flags');
    expect(() => new ZipArchive(zip([{ name: 'large', declaredSize: ZIP_LIMITS.entry + 1 }]))).toThrow('size limit');
    expect(() => new ZipArchive(Buffer.alloc(22))).toThrow('end record');
  });
  it('rejects CRC mismatch and inconsistent local path', () => {
    expect(() => new ZipArchive(zip([{ name: 'x', data: Buffer.from('x'), badCrc: true }])).file('x')).toThrow('CRC');
    const bytes = zip([{ name: 'x' }]); bytes[30] = 121;
    expect(() => new ZipArchive(bytes)).toThrow('local name');
  });
  it('bounds inflated output to declared entry size', () => {
    const archive = new ZipArchive(zip([{ name: 'large', data: Buffer.alloc(100), deflate: true, declaredSize: 1 }]));
    expect(() => archive.file('large')).toThrow();
  });
});

describe('SDK registry and 4.87 adapter', () => {
  it('imports actual-layout fixtures, filters metadata, lists, inspects and verifies', () => {
    const data = save([...sdkItems(), { name: '__MACOSX/._test' }, { name: 'sdk-fixture/.DS_Store' }, { name: 'sdk-fixture/示例/文件', data: Buffer.from('fixture') }]);
    const hash = createHash('sha256').update(data).digest('hex');
    expect(registry.list()).toEqual([]);
    const record = registry.importArchive(source, hash);
    expect(record.layout).toMatchObject({ version: '4.87', buildCode: 14196, adapter: 'android-vdom-4.87-14196', toolchain: { gradle: '8.14.3', agp: '8.12.0', kotlin: '2.2.0', appCompileSdk: 34, appTargetSdk: 34, libraryMinSdk: 21 }, compilerPluginCount: 2 });
    expect(record.files.some(file => file.path === '示例/文件')).toBe(true);
    expect(record.files.some(file => file.path.includes('.DS_Store') || file.path.includes('__MACOSX'))).toBe(false);
    expect(registry.list()).toEqual([registry.inspect('4.87')]);
    expect(registry.verify('4.87')).toMatchObject({ verified: true, archiveSha256: hash });
    expect(() => registry.importArchive(source)).toThrow('already registered');
    expect(registry.verify('4.87').verified).toBe(true);
  });
  it('supports SDK rooted directly at archive root', () => {
    save(sdkItems('4.87', ''));
    expect(registry.importArchive(source).layout.version).toBe('4.87');
  });
  it('rejects bad hashes, unsupported runtime, missing required files and foreign roots', () => {
    save();
    expect(() => registry.importArchive(source, '0'.repeat(64))).toThrow('SHA256 mismatch');
    save(sdkItems('5.0')); expect(() => registry.importArchive(source)).toThrow('Unsupported SDK runtime');
    save(sdkItems().filter(item => !item.name.endsWith('gradlew.bat')));
    expect(() => registry.importArchive(source)).toThrow('Missing SDK file');
    save([...sdkItems(), { name: 'outside' }]); expect(() => registry.importArchive(source)).toThrow('outside SDK root');
    expect(registry.list()).toEqual([]);
  });
  it('rejects malformed or empty required binaries before registration', () => {
    save(sdkItems().map(item => item.name.endsWith('framework-release.aar') ? { ...item, data: Buffer.from('not a zip') } : item));
    expect(() => registry.importArchive(source)).toThrow('Invalid ZIP');
    save(sdkItems().map(item => item.name.endsWith('gradle-wrapper.jar') ? { ...item, data: Buffer.alloc(0) } : item));
    expect(() => registry.importArchive(source)).toThrow('Empty required SDK file');
    save(sdkItems().map(item => item.name.endsWith('uts-kotlin-gradle-plugin-0.0.1.jar') ? {
      ...item, data: zip([{ name: 'fake.class', data: Buffer.from('invalid class') }]),
    } : item));
    expect(() => registry.importArchive(source)).toThrow('Invalid class');
    expect(registry.list()).toEqual([]);
  });
  it('prevents registration metadata from overriding trusted path and hash', () => {
    save(); registry.importArchive(source);
    const expected = registry.inspect('4.87');
    const metadata = join(registry.root, '4.87', 'registration.json');
    const record = JSON.parse(readFileSync(metadata, 'utf8'));
    Object.assign(record.layout, { root: '/outside', archiveSha256: 'forged', verified: true });
    writeFileSync(metadata, JSON.stringify(record));
    expect(registry.inspect('4.87')).toEqual(expected);
    expect(() => registry.verify('4.87')).toThrow('layout metadata mismatch');
    writeFileSync(metadata, Buffer.alloc(8 * 1024 ** 2 + 1));
    expect(() => registry.inspect('4.87')).toThrow('oversized SDK file');
  });
  it('cleans staging and lock after CRC failure, never publishes partial installations', () => {
    save([...sdkItems(), { name: 'sdk-fixture/broken', data: Buffer.from('bad'), badCrc: true }]);
    expect(() => registry.importArchive(source)).toThrow('CRC');
    expect(readdirSync(registry.root)).toEqual([]);
    save(); expect(registry.importArchive(source).layout.version).toBe('4.87');
  });
  it('does not overwrite a locked registration', () => {
    save(); mkdirSync(registry.root); writeFileSync(join(registry.root, '.4.87.lock'), 'busy');
    expect(() => registry.importArchive(source)).toThrow();
    expect(readdirSync(registry.root)).toEqual(['.4.87.lock']);
  });
  it('detects modification, deletion and extra files', () => {
    save(); registry.importArchive(source);
    const root = registry.inspect('4.87').root;
    const file = join(root, 'uniappxnativepackage', 'gradlew');
    const original = readFileSync(file);
    writeFileSync(file, 'modified'); expect(() => registry.verify('4.87')).toThrow('SHA256 mismatch');
    writeFileSync(file, original); writeFileSync(join(root,'extra'), 'extra');
    expect(() => registry.verify('4.87')).toThrow('inventory');
    rmSync(join(root,'extra')); rmSync(file);
    expect(() => registry.verify('4.87')).toThrow('inventory');
    expect(() => registry.inspect('../outside')).toThrow('Invalid SDK version');
  });
  it.skipIf(process.platform === 'win32')('rejects symlinks added to installed payload', () => {
    save(); registry.importArchive(source);
    symlinkSync(source, join(registry.inspect('4.87').root,'link'));
    expect(() => registry.verify('4.87')).toThrow('symlink');
  });
  it('exposes CLI import, list, inspect, verify and nonzero errors', () => {
    save(); vi.stubEnv('UXBUILDER_SDK_HOME', registry.root);
    expect(runCli(['sdk','import','--file',source], '0.1.0').exitCode).toBe(0);
    expect(JSON.parse(runCli(['sdk','list'], '0.1.0').stdout)).toHaveLength(1);
    expect(JSON.parse(runCli(['sdk','inspect','--version','4.87'], '0.1.0').stdout).buildCode).toBe(14196);
    expect(JSON.parse(runCli(['sdk','verify','--version','4.87'], '0.1.0').stdout).verified).toBe(true);
    expect(runCli(['sdk','inspect','--version','5.0'], '0.1.0').exitCode).toBe(1);
    expect(runCli(['sdk','import','--file',source,'--unknown','x'], '0.1.0').exitCode).toBe(1);
  });
});
, 'conout$.txt', 'CON .txt'])('rejects unsafe path %s', name => {
    expect(() => new ZipArchive(zip([{ name }]))).toThrow('unsafe path');
  });
  it('rejects duplicate, case-colliding and file/directory conflicts', () => {
    for (const names of [['x','x'], ['X','x'], ['x','x/y'], ['x/y','x'], ['é','e\u0301']]) {
      expect(() => new ZipArchive(zip(names.map(name => ({ name }))))).toThrow('conflicting path');
    }
  });
  it('rejects special modes, encryption, invalid size and missing end record', () => {
    expect(() => new ZipArchive(zip([{ name: 'link', mode: 0xa1ff }]))).toThrow('special entry');
    expect(() => new ZipArchive(zip([{ name: 'encrypted', flags: 1 }]))).toThrow('flags');
    expect(() => new ZipArchive(zip([{ name: 'large', declaredSize: ZIP_LIMITS.entry + 1 }]))).toThrow('size limit');
    expect(() => new ZipArchive(Buffer.alloc(22))).toThrow('end record');
  });
  it('rejects CRC mismatch and inconsistent local path', () => {
    expect(() => new ZipArchive(zip([{ name: 'x', data: Buffer.from('x'), badCrc: true }])).file('x')).toThrow('CRC');
    const bytes = zip([{ name: 'x' }]); bytes[30] = 121;
    expect(() => new ZipArchive(bytes)).toThrow('local name');
  });
  it('bounds inflated output to declared entry size', () => {
    const archive = new ZipArchive(zip([{ name: 'large', data: Buffer.alloc(100), deflate: true, declaredSize: 1 }]));
    expect(() => archive.file('large')).toThrow();
  });
});

describe('SDK registry and 4.87 adapter', () => {
  it('imports actual-layout fixtures, filters metadata, lists, inspects and verifies', () => {
    const data = save([...sdkItems(), { name: '__MACOSX/._test' }, { name: 'sdk-fixture/.DS_Store' }, { name: 'sdk-fixture/示例/文件', data: Buffer.from('fixture') }]);
    const hash = createHash('sha256').update(data).digest('hex');
    expect(registry.list()).toEqual([]);
    const record = registry.importArchive(source, hash);
    expect(record.layout).toMatchObject({ version: '4.87', buildCode: 14196, adapter: 'android-vdom-4.87-14196', toolchain: { gradle: '8.14.3', agp: '8.12.0', kotlin: '2.2.0', appCompileSdk: 34, appTargetSdk: 34, libraryMinSdk: 21 }, compilerPluginCount: 2 });
    expect(record.files.some(file => file.path === '示例/文件')).toBe(true);
    expect(record.files.some(file => file.path.includes('.DS_Store') || file.path.includes('__MACOSX'))).toBe(false);
    expect(registry.list()).toEqual([registry.inspect('4.87')]);
    expect(registry.verify('4.87')).toMatchObject({ verified: true, archiveSha256: hash });
    expect(() => registry.importArchive(source)).toThrow('already registered');
    expect(registry.verify('4.87').verified).toBe(true);
  });
  it('supports SDK rooted directly at archive root', () => {
    save(sdkItems('4.87', ''));
    expect(registry.importArchive(source).layout.version).toBe('4.87');
  });
  it('rejects bad hashes, unsupported runtime, missing required files and foreign roots', () => {
    save();
    expect(() => registry.importArchive(source, '0'.repeat(64))).toThrow('SHA256 mismatch');
    save(sdkItems('5.0')); expect(() => registry.importArchive(source)).toThrow('Unsupported SDK runtime');
    save(sdkItems().filter(item => !item.name.endsWith('gradlew.bat')));
    expect(() => registry.importArchive(source)).toThrow('Missing SDK file');
    save([...sdkItems(), { name: 'outside' }]); expect(() => registry.importArchive(source)).toThrow('outside SDK root');
    expect(registry.list()).toEqual([]);
  });
  it('cleans staging and lock after CRC failure, never publishes partial installations', () => {
    save([...sdkItems(), { name: 'sdk-fixture/broken', data: Buffer.from('bad'), badCrc: true }]);
    expect(() => registry.importArchive(source)).toThrow('CRC');
    expect(readdirSync(registry.root)).toEqual([]);
    save(); expect(registry.importArchive(source).layout.version).toBe('4.87');
  });
  it('does not overwrite a locked registration', () => {
    save(); mkdirSync(registry.root); writeFileSync(join(registry.root, '.4.87.lock'), 'busy');
    expect(() => registry.importArchive(source)).toThrow();
    expect(readdirSync(registry.root)).toEqual(['.4.87.lock']);
  });
  it('detects modification, deletion and extra files', () => {
    save(); registry.importArchive(source);
    const root = registry.inspect('4.87').root;
    const file = join(root, 'uniappxnativepackage', 'gradlew');
    const original = readFileSync(file);
    writeFileSync(file, 'modified'); expect(() => registry.verify('4.87')).toThrow('SHA256 mismatch');
    writeFileSync(file, original); writeFileSync(join(root,'extra'), 'extra');
    expect(() => registry.verify('4.87')).toThrow('inventory');
    rmSync(join(root,'extra')); rmSync(file);
    expect(() => registry.verify('4.87')).toThrow('inventory');
    expect(() => registry.inspect('../outside')).toThrow('Invalid SDK version');
  });
  it.skipIf(process.platform === 'win32')('rejects symlinks added to installed payload', () => {
    save(); registry.importArchive(source);
    symlinkSync(source, join(registry.inspect('4.87').root,'link'));
    expect(() => registry.verify('4.87')).toThrow('symlink');
  });
  it('exposes CLI import, list, inspect, verify and nonzero errors', () => {
    save(); vi.stubEnv('UXBUILDER_SDK_HOME', registry.root);
    expect(runCli(['sdk','import','--file',source], '0.1.0').exitCode).toBe(0);
    expect(JSON.parse(runCli(['sdk','list'], '0.1.0').stdout)).toHaveLength(1);
    expect(JSON.parse(runCli(['sdk','inspect','--version','4.87'], '0.1.0').stdout).buildCode).toBe(14196);
    expect(JSON.parse(runCli(['sdk','verify','--version','4.87'], '0.1.0').stdout).verified).toBe(true);
    expect(runCli(['sdk','inspect','--version','5.0'], '0.1.0').exitCode).toBe(1);
    expect(runCli(['sdk','import','--file',source,'--unknown','x'], '0.1.0').exitCode).toBe(1);
  });
});
