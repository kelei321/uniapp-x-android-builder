import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { configureDebugBase, debugOptimization, debugServer, verifyDebugMapping } from '../packages/builder-core/debug-base.js';
import { configureOptimization, configureShrinking, convergeDependencies, readOptimizationConfig, requireRuntimeRegistrations } from '../packages/builder-core/optimization.js';

const roots: string[] = [];
function fixture(value: unknown = {}) {
  const root = mkdtempSync(join(tmpdir(), 'uxopt-'));
  roots.push(root);
  const path = join(root, 'optimization.json');
  writeFileSync(path, JSON.stringify(value));
  mkdirSync(join(root, 'app'));
  writeFileSync(join(root, 'app/build.gradle'), 'android {}\ndependencies {}\n');
  return { root, path };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

const tree = "    implementation fileTree(include: ['*.aar','*.jar'], dir: '../../SDK/libs')\n";
const coordinate = 'com.example:optional:1.0.0';
function zip(name: string, data: Buffer): Buffer {
  const filename = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + data.length, 16);
  return Buffer.concat([local, filename, data, central, filename, end]);
}
describe('custom debug base dependency selection', () => {
  it('preserves the full nonshrinking host without a profile and requires R8 for pruning', () => {
    expect(debugOptimization()).toEqual({ excludeMaven: [], minify: false });
    expect(() => debugOptimization({ minify: false, excludeMaven: [coordinate] })).toThrow('requires R8');
  });

  it('rejects removal or renaming of the Kotlin facade used by hot-loaded DEX', () => {
    const mapping = ['# compiler: R8', ...['io.dcloud.debug.WebSocketService', 'io.dcloud.debug.PullDebugActivity', 'kotlin.LazyKt']
      .map(name => name + ' -> ' + name + ':')].join('\n');
    expect(() => verifyDebugMapping(mapping)).not.toThrow();
    expect(() => verifyDebugMapping(mapping.replace(' -> kotlin.LazyKt:', ' -> a:'))).toThrow('kotlin.LazyKt');
    expect(() => verifyDebugMapping(mapping.split('kotlin.LazyKt')[0]!)).toThrow('kotlin.LazyKt');
  });

  it('applies the project allowlist with the server, runtime dependencies and scanner rules intact', () => {
    const required = ['com.squareup.okhttp3:okhttp:3.12.12', 'net.lingala.zip4j:zip4j:2.11.5', 'com.squareup.leakcanary:leakcanary-android:2.14'];
    const { root, path } = fixture({ sdkLibraries: ['runtime.aar'], excludeMaven: [...required, coordinate],
      abiFilters: ['arm64-v8a'], keepClasses: ['example.scanner.**'] });
    const profile = readOptimizationConfig(path);
    const config = debugOptimization(profile);
    expect(config).toEqual({ ...profile, sdkLibraries: ['runtime.aar', debugServer], excludeMaven: [coordinate],
      keepClasses: ['example.scanner.**', 'kotlin.**', 'kotlinx.**'] });
    expect(debugOptimization(config)).toEqual(config);
    expect(profile.sdkLibraries).toEqual(['runtime.aar']);
    expect(profile.excludeMaven).toEqual([...required, coordinate]);
    const script = 'targetSdk 34\n' + tree + profile.excludeMaven.map(dep => 'implementation "' + dep + '"\n').join('');
    const result = convergeDependencies(script, '', ['runtime.aar', debugServer, 'unused.aar'], config);
    expect(result.excludedSdkLibraries).toEqual(['unused.aar']);
    expect(result.removedMaven).toEqual([coordinate]);
    const main = join(root, 'app/src/main');
    mkdirSync(join(main, 'res/drawable'), { recursive: true });
    mkdirSync(join(main, 'res/mipmap-xxxhdpi'));
    writeFileSync(join(main, 'res/mipmap-xxxhdpi/uxbuilder_launcher.png'), 'icon');
    writeFileSync(join(main, 'AndroidManifest.xml'), '<manifest><application></application></manifest>');
    writeFileSync(join(root, 'app/build.gradle'), result.app);
    configureOptimization(root, config, {});
    configureDebugBase(root);
    expect(readFileSync(join(root, 'app/build.gradle'), 'utf8')).toContain('targetSdk 33');
    const rules = readFileSync(join(root, 'app/uxbuilder-rules.pro'), 'utf8');
    for (const name of config.keepClasses!) expect(rules).toContain('-keep class ' + name + ' { *; }');
  });
});

describe('P6 opt-in optimization', () => {
  it('targets Release R8 without changing Debug or losing reflection rules', () => {
    const { root, path } = fixture({ keepClasses: ['cn.example.**'] });
    const result = configureOptimization(root, readOptimizationConfig(path), {}, 'release');
    expect(result.signing).toBe('local-keystore');
    const app = readFileSync(join(root, 'app/build.gradle'), 'utf8');
    expect(app).toContain('buildTypes { release {'); expect(app).not.toContain('buildTypes { debug {');
    expect(app).toContain('minifyEnabled true'); expect(app).toContain('shrinkResources true');
    expect(app).toContain("getDefaultProguardFile('proguard-android-optimize.txt')");
    const rules = readFileSync(join(root, 'app/uxbuilder-rules.pro'), 'utf8');
    expect(rules).toContain('-keep class cn.example.** { *; }');
    expect(rules).not.toMatch(/-ignorewarnings|-dontwarn \*\*/);
  });
  it('supports an explicit nonshrinking Release while retaining signing separation', () => {
    const { root } = fixture();
    configureShrinking(root, 'release', false);
    const app = readFileSync(join(root, 'app/build.gradle'), 'utf8');
    expect(app).toContain('minifyEnabled false'); expect(app).toContain('shrinkResources false');
    expect(app).toContain('signingConfig null'); expect(app).not.toContain('buildTypes { debug {');
  });
  it('requires reflection registration roots in the selected AAR/JAR classpath', () => {
    const { root } = fixture();
    writeFileSync(join(root, 'canvas.aar'), zip('classes.jar', zip('io/dcloud/Canvas.class', Buffer.from('fixture'))));
    writeFileSync(join(root, 'hook.jar'), zip('uts/Hook.class', Buffer.from('fixture')));
    writeFileSync(join(root, 'empty.aar'), zip('classes.jar', Buffer.from('504b0506000000000000000000000000000000000000', 'hex')));
    const registrations = { components: ['io.dcloud.Canvas'], hooks: ['uts.Hook'] };
    expect(() => requireRuntimeRegistrations(root, ['canvas.aar', 'hook.jar', 'empty.aar'], registrations)).not.toThrow();
    expect(() => requireRuntimeRegistrations(root, ['hook.jar', 'empty.aar'], registrations)).toThrow('io/dcloud/Canvas.class');
  });
  it('retains every SDK and Maven dependency unless explicitly selected', () => {
    const { path } = fixture();
    const config = readOptimizationConfig(path);
    const app = tree + '    implementation "' + coordinate + '"\n';
    expect(convergeDependencies(app, '', ['runtime.aar', 'advertising.aar'], config)).toMatchObject({
      app, uni: '', retainedSdkLibraries: ['advertising.aar', 'runtime.aar'], excludedSdkLibraries: [], removedMaven: [],
    });
  });
  it('selects the explicit runtime classpath without changing compileOnly or plugin dependencies', () => {
    const { path } = fixture({ sdkLibraries: ['runtime.aar'], excludeMaven: [coordinate] });
    const plugin = "    implementation project(':plugin')\n    implementation files('../plugin/libs/native.aar')\n";
    const uni = "    compileOnly fileTree(include: ['*.aar'], dir: '../../SDK/libs')\n";
    const result = convergeDependencies(tree + plugin + '    implementation "' + coordinate + '"\n', uni, ['runtime.aar', 'advertising.aar'], readOptimizationConfig(path));
    expect(result.app).toBe("    implementation files('../../SDK/libs/runtime.aar')\n" + plugin);
    expect(result.uni).toBe(uni);
    expect(result.excludedSdkLibraries).toEqual(['advertising.aar']);
    expect(result.removedMaven).toEqual([coordinate]);
  });
  it('removes all exact declarations from app and uniappx without downgrading other coordinates', () => {
    const { path } = fixture({ excludeMaven: [coordinate] });
    const line = '    implementation "' + coordinate + '" // optional\n';
    const other = '    implementation "com.example:optional:2.0.0"\n';
    const result = convergeDependencies(line + line + other, line, [], readOptimizationConfig(path));
    expect(result.app).toBe(other);
    expect(result.uni).toBe('');
    expect(result.removedMaven).toEqual([coordinate]);
  });
  it('handles the SDK single-line group exclusion and restores GIF flat-AAR metadata', () => {
    const { path } = fixture({ excludeMaven: [coordinate] });
    const result = convergeDependencies('    implementation("' + coordinate + '"){ exclude(group: \'com.example\') } // optional\n', '',
      ['android-gif-drawable-1.2.29.aar'], readOptimizationConfig(path));
    expect(result.removedMaven).toEqual([coordinate]);
    expect(result.addedMaven).toEqual(['com.getkeepsafe.relinker:relinker:1.4.5']);
    expect(result.app).toContain("implementation 'com.getkeepsafe.relinker:relinker:1.4.5'");
  });
  it.each([
    { abiFilters: [] }, { abiFilters: ['armeabi'] }, { abiFilters: ['arm64-v8a', 'arm64-v8a'] },
    { sdkLibraries: [] }, { sdkLibraries: ['../runtime.aar'] }, { excludeMaven: ['bad\ncode'] },
    { minify: 'false' }, { unknown: true }, { keepClasses: ['example.Class\n-ignorewarnings'] },
  ])('rejects invalid config before assembly: %j', value => {
    const { path } = fixture(value);
    expect(() => readOptimizationConfig(path)).toThrow();
  });
  it('rejects missing libraries, coordinates and unsupported Gradle syntax', () => {
    const config = readOptimizationConfig(fixture({ sdkLibraries: ['missing.aar'] }).path);
    expect(() => convergeDependencies(tree, '', [], config)).toThrow('not found');
    const excluded = readOptimizationConfig(fixture({ excludeMaven: [coordinate] }).path);
    expect(() => convergeDependencies('', '', [], excluded)).toThrow('not found');
    expect(() => convergeDependencies('    implementation "' + coordinate + '" {\n}\n', '', [], excluded)).toThrow('Unsupported Maven');
    expect(() => convergeDependencies('different tree', '', ['missing.aar'], config)).toThrow('Unexpected SDK runtime');
  });
  it('requires R8 static missing-class checks whenever dependencies are removed', () => {
    const config = readOptimizationConfig(fixture({ sdkLibraries: ['runtime.aar'], minify: false }).path);
    expect(() => convergeDependencies(tree, '', ['runtime.aar'], config)).toThrow('requires R8');
  });
  it('uses manifest ABI selection and supports explicitly uncompressed JNI libraries', () => {
    const { root, path } = fixture({ minify: false });
    const result = configureOptimization(root, readOptimizationConfig(path), { abiFilters: ['arm64-v8a', 'x86_64'], disableLegacyPackaging: true });
    expect(result).toMatchObject({ abiFilters: ['arm64-v8a', 'x86_64'], compressedNativeLibraries: false, minify: false, signing: 'debug' });
    const app = readFileSync(join(root, 'app/build.gradle'), 'utf8');
    expect(app).toContain("abiFilters 'arm64-v8a', 'x86_64'");
    expect(app).toContain('useLegacyPackaging = false');
    expect(app).not.toContain('minifyEnabled');
  });
  it('defaults to arm64/compressed JNI and keeps reflection roots without suppressing missing classes', () => {
    const { root, path } = fixture();
    expect(configureOptimization(root, readOptimizationConfig(path), {})).toMatchObject({ abiFilters: ['arm64-v8a'], compressedNativeLibraries: true, minify: true, shrinkResources: true });
    const app = readFileSync(join(root, 'app/build.gradle'), 'utf8');
    expect(app).toContain('minifyEnabled true');
    expect(app).toContain('shrinkResources true');
    const rules = readFileSync(join(root, 'app/uxbuilder-rules.pro'), 'utf8');
    for (const root of ['**.BuildConfig', 'io.dcloud.**', 'uts.**', 'uni.**']) expect(rules).toContain('-keep class ' + root + ' { *; }');
    expect(rules).not.toMatch(/ignorewarnings|-dontwarn (?:\*|com\.bytedance|org\.joda|java\.awt)/);
    expect(rules).toContain('-dontwarn com.alibaba.fastjson.serializer.JodaCodec');
  });
  it('lets an explicit ABI override manifest settings and rejects malformed manifest packaging', () => {
    const { root, path } = fixture({ abiFilters: ['x86_64'], minify: false });
    const config = readOptimizationConfig(path);
    expect(configureOptimization(root, config, { abiFilters: ['arm64-v8a'] }).abiFilters).toEqual(['x86_64']);
    expect(() => configureOptimization(root, config, { disableLegacyPackaging: 'true' })).toThrow();
    expect(() => configureOptimization(root, { ...config, abiFilters: undefined }, { abiFilters: [] })).toThrow();
  });
  it('keeps explicitly declared third-party reflection models', () => {
    const { root, path } = fixture({ keepClasses: ['cn.example.scanner.**', 'cn.example.Model$Nested'] });
    configureOptimization(root, readOptimizationConfig(path), {});
    const rules = readFileSync(join(root, 'app/uxbuilder-rules.pro'), 'utf8');
    expect(rules).toContain('-keep class cn.example.scanner.** { *; }');
    expect(rules).toContain('-keep class cn.example.Model$Nested { *; }');
  });
});
