import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assembleBusinessProject } from '../packages/builder-core/business.js';
import { integrateUtsModules } from '../packages/builder-core/uts.js';
import type { SdkRegistry } from '../packages/builder-core/sdk/registry.js';

const roots: string[] = [];
function put(root: string, path: string, content: string | Buffer) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
// Minimal stored ZIP with a real manifest entry, using the same format as SDK AARs.
function manifestAar(namespace: string): Buffer {
  const name = Buffer.from('AndroidManifest.xml');
  const data = Buffer.from('<manifest package="' + namespace + '"></manifest>');
  const local = Buffer.alloc(30), entry = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  entry.writeUInt32LE(0x02014b50);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt32LE(crc32(data), 16);
  entry.writeUInt32LE(data.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(name.length, 28);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(entry.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, entry, name, end]);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uxuts-'));
  roots.push(root);
  const output = join(root, 'app-android');
  const sdk = join(root, 'registered-sdk');
  const workspace = join(root, 'workspaces');
  const project = join(sdk, 'uniappxnativepackage');
  put(output, '__UNI__TEST123/www/manifest.json', JSON.stringify({ id: '__UNI__TEST123', version: { name: '1.0.0', code: 1 }, 'uni-app-x': { compilerVersion: '4.87' } }));
  put(output, 'uniappx/app-android/src/index.kt', 'package uni.UNITEST123\n');
  const plugin = (id: string, file: string, content: string | Buffer) => put(output, 'uni_modules/' + id + '/utssdk/app-android/' + file, content);
  plugin('demo-scanner', 'src/index.kt', 'package uts.sdk.modules.demoScanner\n');
  plugin('demo-scanner', 'config.json', JSON.stringify({ minSdkVersion: '21', dependencies: ['androidx.camera:camera-core:1.2.1'] }));
  plugin('demo-scanner', 'libs/scanner.aar', Buffer.from([1, 2, 3]));
  plugin('demo-scanner', 'AndroidManifest.xml', '<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="example.scanner"><uses-permission android:name="android.permission.CAMERA"/><application android:theme="@style/Scanner"><activity android:name="example.scanner.Scanner"/></application></manifest>');
  plugin('uts-openSchema', 'src/index.kt', 'package uts.sdk.modules.utsOpenSchema\n// business');
  plugin('uts-openSchema', 'config.json', '{"minSdkVersion":"21"}');
  put(project, 'settings.gradle', "include ':app'\ninclude ':uniappx'\ninclude ':uts-openSchema'\n");
  const build = "dependencies {\n    implementation project(':uts-openSchema')\n    implementation 'androidx.camera:camera-core:1.4.1'\n}\n";
  put(project, 'app/build.gradle', build);
  put(project, 'uniappx/build.gradle', build);
  put(project, 'uts-openSchema/build.gradle', "plugins { id 'io.dcloud.uts.kotlin' }");
  put(project, 'uts-openSchema/src/main/java/index.kt', 'package uts.sdk.modules.utsOpenSchema\n// sample');
  put(project, 'uts-openSchema/src/main/java/old.kt', '// stale sample');
  put(sdk, 'SDK/libs/runtime.aar', 'runtime fixture');
  const registry = { verify: () => ({ root: sdk, version: '4.87', buildCode: 14196, archiveSha256: 'a'.repeat(64),
    toolchain: { appCompileSdk: 34, appMinSdk: 24 } }) } as unknown as SdkRegistry;
  return { output, sdk, workspace, project, registry, plugin };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('4.87 UTS module integration', () => {
  it('replaces the known sample only in the SDK copy and wires new modules and dependencies', () => {
    const f = fixture();
    const result = integrateUtsModules(f, f.registry);
    expect(result).toMatchObject({ passed: true, buildReady: false,
      dependencyDifferences: [{ requested: 'androidx.camera:camera-core:1.2.1', sdkDeclared: 'androidx.camera:camera-core:1.4.1' }] });
    expect(result.modules.map(module => [module.id, module.replacedSample])).toEqual([['demo-scanner', false], ['uts-openSchema', true]]);
    const text = (path: string) => readFileSync(join(result.project, path), 'utf8');
    expect(text('uts-openSchema/src/main/java/index.kt')).toContain('// business');
    expect(existsSync(join(result.project, 'uts-openSchema/src/main/java/old.kt'))).toBe(false);
    expect(readFileSync(join(f.project, 'uts-openSchema/src/main/java/index.kt'), 'utf8')).toContain('// sample');
    expect(text('settings.gradle').match(/include ':uts-openSchema'/g)).toHaveLength(1);
    for (const path of ['app/build.gradle', 'uniappx/build.gradle']) {
      expect(text(path).match(/project\(':uts-openSchema'\)/g)).toHaveLength(1);
      expect(text(path)).toContain("implementation project(':demo-scanner')");
    }
    expect(text('app/build.gradle')).toContain("implementation files('../demo-scanner/libs/scanner.aar')");
    const module = text('demo-scanner/build.gradle');
    expect(module).toContain("id 'io.dcloud.uts.kotlin'");
    expect(module).toContain("namespace 'example.scanner'");
    expect(module).toContain("compileOnly files('libs/scanner.aar')");
    expect(module).toContain("implementation 'androidx.camera:camera-core:1.2.1'");
    expect(text('demo-scanner/src/main/AndroidManifest.xml')).not.toContain('package=');
    expect(text('demo-scanner/src/main/AndroidManifest.xml')).toContain('android.permission.CAMERA');
    expect(text('demo-scanner/src/main/AndroidManifest.xml')).toContain('<activity android:theme="@style/Scanner"');
    expect(text('demo-scanner/src/main/AndroidManifest.xml')).not.toMatch(/<application[^>]*android:theme/);
    expect(readFileSync(join(result.project, 'demo-scanner/libs/scanner.aar'))).toEqual(Buffer.from([1, 2, 3]));
    expect(JSON.parse(readFileSync(join(result.workspace, 'uts-report.json'), 'utf8'))).toEqual(result);
  });
  it('excludes only the confirmed duplicate installApk AAR from the isolated copy', () => {
    const f = fixture();
    const path = 'SDK/libs/uni-installApk-release.aar';
    const bytes = manifestAar('io.dcloud.uni.installApk');
    put(f.sdk, path, bytes);
    put(f.sdk, 'SDK/libs/another-release.aar', 'unrelated');
    f.plugin('uni-installApk', 'src/index.kt', 'package uts.sdk.modules.uniInstallApk\n');
    f.plugin('uni-installApk', 'AndroidManifest.xml', '<manifest package="io.dcloud.uni.installApk"><uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/></manifest>');
    const result = integrateUtsModules(f, f.registry);
    const copy = join(result.project, '..');
    expect(result.excludedSdkAars).toEqual([{ module: 'uni-installApk', path, sha256: createHash('sha256').update(bytes).digest('hex') }]);
    expect(existsSync(join(copy, path))).toBe(false);
    expect(readFileSync(join(f.sdk, path))).toEqual(bytes);
    expect(readFileSync(join(copy, 'SDK/libs/another-release.aar'), 'utf8')).toBe('unrelated');
    expect(readFileSync(join(copy, 'SDK/libs/runtime.aar'), 'utf8')).toBe('runtime fixture');
    expect(readFileSync(join(result.project, 'uni-installApk/src/main/java/index.kt'), 'utf8')).toContain('uts.sdk.modules.uniInstallApk');
    expect(readFileSync(join(result.project, 'uni-installApk/src/main/AndroidManifest.xml'), 'utf8')).toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    for (const path of ['app/build.gradle', 'uniappx/build.gradle']) {
      expect(readFileSync(join(result.project, path), 'utf8')).toContain("implementation project(':uni-installApk')");
    }
  });
  it('retains the SDK installApk AAR when no business module replaces it', () => {
    const f = fixture();
    const path = 'SDK/libs/uni-installApk-release.aar';
    const bytes = manifestAar('io.dcloud.uni.installApk');
    put(f.sdk, path, bytes);
    const result = integrateUtsModules(f, f.registry);
    expect(result.excludedSdkAars).toEqual([]);
    expect(readFileSync(join(result.project, '..', path))).toEqual(bytes);
  });
  it('rejects a mismatched same-name SDK AAR namespace instead of removing it', () => {
    const f = fixture();
    const path = 'SDK/libs/uni-installApk-release.aar';
    const bytes = manifestAar('example.unrelated');
    put(f.sdk, path, bytes);
    f.plugin('uni-installApk', 'src/index.kt', 'package uts.sdk.modules.uniInstallApk\n');
    f.plugin('uni-installApk', 'AndroidManifest.xml', '<manifest package="io.dcloud.uni.installApk"></manifest>');
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Unexpected uni-installApk SDK AAR namespace');
    expect(readFileSync(join(f.sdk, path))).toEqual(bytes);
  });
  it('rejects unsupported or conflicting Maven declarations and excessive minimum SDK', () => {
    const f = fixture();
    f.plugin('demo-scanner', 'config.json', '{"minSdkVersion":25}');
    expect(() => integrateUtsModules(f, f.registry)).toThrow('UTS minSdk');
    f.plugin('demo-scanner', 'config.json', '{"dependencies":["group:artifact:+"]}');
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Unsupported UTS Maven');
    f.plugin('demo-scanner', 'config.json', '{"dependencies":["group:artifact:1.0"]}');
    f.plugin('uts-openSchema', 'config.json', '{"dependencies":["group:artifact:2.0"]}');
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Conflicting UTS Maven');
  });
  it('rejects arbitrary existing SDK collisions without changing registered files', () => {
    const f = fixture();
    put(f.project, 'demo-scanner/build.gradle', '// existing SDK module');
    put(f.project, 'settings.gradle', "include ':app'\ninclude ':uniappx'\ninclude ':uts-openSchema'\ninclude ':demo-scanner'\n");
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Unsupported existing SDK module collision');
    expect(readFileSync(join(f.project, 'demo-scanner/build.gradle'), 'utf8')).toBe('// existing SDK module');
  });
  it('rejects missing entry, unsupported config fields and workspace inside the SDK', () => {
    const f = fixture();
    expect(() => integrateUtsModules({ ...f, workspace: join(f.sdk, 'workspace') }, f.registry)).toThrow('separate from registered SDK');
    f.plugin('demo-scanner', 'config.json', '{"repositories":["custom"]}');
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Unsupported UTS config field');
    f.plugin('demo-scanner', 'config.json', '{}');
    rmSync(join(f.output, 'uni_modules/demo-scanner/utssdk/app-android/src/index.kt'));
    expect(() => integrateUtsModules(f, f.registry)).toThrow('Missing UTS Kotlin entry');
  });
});

describe('4.87 isolated business overlay application', () => {
  function businessFixture() {
    const f = fixture();
    put(f.project, 'uniappx/src/main/java/index.kt', 'package uni.UNIHelloUniAppX\n');
    put(f.project, 'uniappx/src/main/java/pages/sample.kt', '// sample page');
    put(f.project, 'uniappx/src/main/assets/apps/__UNI__HelloUniAppX/www/manifest.json', '{}');
    put(f.project, 'uniappx/src/main/AndroidManifest.xml', '<manifest><application><meta-data android:name="DCLOUD_UNI_APPID" android:value="__UNI__HelloUniAppX" /></application></manifest>');
    put(f.project, 'app/src/main/java/Launcher.kt', '// launcher');
    return f;
  }
  it('replaces sample assets and Kotlin in the UTS project without touching the registered template', () => {
    const f = businessFixture();
    const result = assembleBusinessProject(f, f.registry);
    expect(result).toMatchObject({ passed: true, buildReady: false, overlayApplied: true, kotlinCount: 1, resourceCount: 1 });
    expect(existsSync(join(result.project, 'uniappx/src/main/java/pages/sample.kt'))).toBe(false);
    expect(existsSync(join(result.project, 'uniappx/src/main/assets/apps/__UNI__HelloUniAppX'))).toBe(false);
    expect(readFileSync(join(result.project, 'uniappx/src/main/java/index.kt'), 'utf8')).toBe('package uni.UNITEST123\n');
    expect(existsSync(join(result.project, 'uniappx/src/main/assets/apps/__UNI__TEST123/www/manifest.json'))).toBe(true);
    expect(readFileSync(join(result.project, 'uniappx/src/main/AndroidManifest.xml'), 'utf8')).toContain('android:value="__UNI__TEST123"');
    expect(existsSync(join(result.project, 'demo-scanner/src/main/java/index.kt'))).toBe(true);
    expect(readFileSync(join(result.project, 'app/src/main/java/Launcher.kt'), 'utf8')).toBe('// launcher');
    expect(existsSync(join(f.project, 'uniappx/src/main/java/pages/sample.kt'))).toBe(true);
    expect(JSON.parse(readFileSync(join(result.workspace, 'business-report.json'), 'utf8'))).toEqual(result);
  });
  it('rejects an unknown sample source before deleting it', () => {
    const f = businessFixture();
    put(f.project, 'uniappx/src/main/java/Runtime.kt', '// unknown runtime');
    expect(() => assembleBusinessProject(f, f.registry)).toThrow('Unexpected 4.87 sample business tree');
    expect(existsSync(join(f.project, 'uniappx/src/main/java/Runtime.kt'))).toBe(true);
  });
  it('rejects an unexpected AppID registration', () => {
    const f = businessFixture();
    put(f.project, 'uniappx/src/main/AndroidManifest.xml', '<manifest/>');
    expect(() => assembleBusinessProject(f, f.registry)).toThrow('Unexpected SDK AppID registration');
  });
});
