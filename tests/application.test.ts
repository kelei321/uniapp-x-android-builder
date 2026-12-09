import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configureApplication } from '../packages/builder-core/application.js';

const roots: string[] = [];
const id = '__UNI__TEST';
const gradlePath = 'app/build.gradle';
const xmlPath = 'app/src/main/AndroidManifest.xml';
const launcherPath = 'app/src/main/java/com/example/uniappx_native_package/MainActivity.kt';
function fixture() {
  const project = mkdtempSync(join(tmpdir(), 'uxidentity-'));
  roots.push(project);
  function put(path: string, text: string) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  put('uniappx/src/main/assets/apps/' + id + '/www/manifest.json', JSON.stringify({ id, name: '测试应用', version: { name: '1.2.3', code: '123' } }));
  put(gradlePath, 'android {\n    namespace "com.example.uniappx_native_package"\n    defaultConfig {\n        applicationId "com.example.uniappx_native_package"\n        versionCode 1\n        versionName "1.0"\n    }\n}\n');
  put(xmlPath, '<manifest><application android:label="@string/app_name"><activity android:label="@string/app_name"/></application></manifest>');
  put(launcherPath, 'package com.example.uniappx_native_package\n// R.layout.main_activity\n// UniAppXSDK.start(null, this@MainActivity)\n');
  return { project, put, read: (path: string) => readFileSync(join(project, path), 'utf8') };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('4.87 application identity', () => {
  it('aligns app namespace and launcher with applicationId for SDK BuildConfig reflection', () => {
    const f = fixture();
    expect(configureApplication(f.project, id, 'example.business')).toEqual({ applicationId: 'example.business', name: '测试应用', versionName: '1.2.3', versionCode: 123, launcherConfigured: true });
    expect(f.read(gradlePath)).toContain('namespace "example.business"');
    expect(f.read(gradlePath)).toContain('applicationId "example.business"');
    expect(f.read(gradlePath)).toContain('versionCode 123');
    expect(f.read(gradlePath)).toContain('versionName "1.2.3"');
    expect(f.read(xmlPath).match(/android:label="测试应用"/g)).toHaveLength(2);
    expect(f.read(xmlPath)).toContain('xmlns:tools="http://schemas.android.com/tools"');
    expect(f.read(xmlPath)).toContain('tools:replace="android:label"');
    expect(f.read(xmlPath)).not.toContain('tools:node="replace"');
    const launcher = f.read('app/src/main/java/example/business/MainActivity.kt');
    expect(launcher).toContain('package example.business\n');
    expect(launcher).toContain('UniAppXSDK.start(null, this)');
    expect(launcher).not.toContain('R.layout.main_activity');
    expect(existsSync(join(f.project, launcherPath))).toBe(false);
  });
  it('keeps the launcher when applicationId already matches the SDK namespace', () => {
    const f = fixture();
    configureApplication(f.project, id, 'com.example.uniappx_native_package');
    expect(f.read(gradlePath)).toContain('namespace "com.example.uniappx_native_package"');
    expect(f.read(launcherPath)).toContain('package com.example.uniappx_native_package\n');
    expect(f.read(launcherPath)).toContain('UniAppXSDK.start(null, this)');
  });
  it('merges application label replacement with existing rules without changing other nodes', () => {
    const f = fixture();
    const other = '<meta-data android:name="example.meta" android:value="keep" tools:replace="android:value"/>';
    f.put(xmlPath, '<manifest xmlns:tools="http://schemas.android.com/tools"><application android:label="@string/app_name" tools:replace="android:allowBackup, android:theme" tools:targetApi="31"><activity android:label="@string/app_name"/>' + other + '</application></manifest>');
    configureApplication(f.project, id, 'example.business');
    const xml = f.read(xmlPath);
    expect(xml).toContain('tools:replace="android:allowBackup,android:theme,android:label"');
    expect(xml.match(/xmlns:tools=/g)).toHaveLength(1);
    expect(xml).toContain('tools:targetApi="31"');
    expect(xml).toContain(other);
    expect(xml).not.toContain('tools:node="replace"');
  });
  it('does not duplicate an existing label replacement', () => {
    const f = fixture();
    f.put(xmlPath, '<manifest xmlns:tools="http://schemas.android.com/tools"><application android:label="@string/app_name" tools:replace="android:allowBackup,android:label"><activity android:label="@string/app_name"/></application></manifest>');
    configureApplication(f.project, id, 'example.business');
    expect(f.read(xmlPath).match(/android:label(?=,|")/g)).toHaveLength(1);
    expect(f.read(xmlPath)).toContain('tools:replace="android:allowBackup,android:label"');
  });
  it('rejects invalid package names and unknown templates before changing files', () => {
    const f = fixture();
    const original = f.read(gradlePath);
    expect(() => configureApplication(f.project, id, 'bad;package')).toThrow('Invalid Android applicationId');
    f.put(xmlPath, '<manifest/>');
    expect(() => configureApplication(f.project, id, 'example.business')).toThrow('Unexpected SDK application labels');
    expect(f.read(gradlePath)).toBe(original);
  });
});
