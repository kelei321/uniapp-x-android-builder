import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  it('configures identity and launcher without changing the native namespace', () => {
    const f = fixture();
    expect(configureApplication(f.project, id, 'example.business')).toEqual({ applicationId: 'example.business', name: '测试应用', versionName: '1.2.3', versionCode: 123, launcherConfigured: true });
    expect(f.read(gradlePath)).toContain('namespace "com.example.uniappx_native_package"');
    expect(f.read(gradlePath)).toContain('applicationId "example.business"');
    expect(f.read(gradlePath)).toContain('versionCode 123');
    expect(f.read(gradlePath)).toContain('versionName "1.2.3"');
    expect(f.read(xmlPath).match(/android:label="测试应用"/g)).toHaveLength(2);
    expect(f.read(launcherPath)).toContain('UniAppXSDK.start(null, this)');
    expect(f.read(launcherPath)).not.toContain('R.layout.main_activity');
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
