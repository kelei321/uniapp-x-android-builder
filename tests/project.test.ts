import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectProject } from '../packages/builder-core/project.js';
import { runCli } from '../packages/cli/commands.js';

let root: string;
function put(path: string, content: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uxbuilder-'));
  put('manifest.json', '{"name":"Example","appid":"__UNI_TEST","versionName":"1.0.0","versionCode":"100","uni-app-x":{}, "app-android":{"distribute":{"permissions":["INTERNET"]}}, "app":{"distribute":{"android":{"permissions":["LEGACY"]}}}}');
  put('pages.json', '{"pages":[]}');
  put('App.uvue', '');
  put('main.uts', '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('project inspection', () => {
  it('reads identity and separate Android declarations without plugins', () => {
    const result = inspectProject(root);
    expect(result).toMatchObject({ appId: '__UNI_TEST', versionCode: 100, plugins: [], android: { distribute: { permissions: ['INTERNET'] }, legacyAndroid: { permissions: ['LEGACY'] } } });
  });
  it('scans UTS plugin metadata, dependencies and native artifacts', () => {
    put('uni_modules/sample/package.json', '{"id":"sample","version":"1.0.0","dcloudext":{"type":"uts"},"uni_modules":{"dependencies":["missing"],"encrypt":["index.uts"]}}');
    put('uni_modules/sample/utssdk/app-android/config.json', '{"minSdkVersion":"27","dependencies":["example:library:1.0",]}');
    put('uni_modules/sample/utssdk/app-android/libs/sample.aar', '');
    put('uni_modules/sample/utssdk/app-android/libs/sample.jar', '');
    put('uni_modules/sample/utssdk/app-android/AndroidManifest.xml', '<manifest/>');
    const result = inspectProject(root);
    expect(result.plugins[0]).toMatchObject({ id: 'sample', encryptedFiles: ['index.uts'], android: { minSdkVersion: 27, mavenDependencies: ['example:library:1.0'], libraries: ['uni_modules/sample/utssdk/app-android/libs/sample.aar','uni_modules/sample/utssdk/app-android/libs/sample.jar'], manifests: ['uni_modules/sample/utssdk/app-android/AndroidManifest.xml'] } });
    expect(result.missingPluginDependencies).toEqual([{ plugin: 'sample', dependency: 'missing' }]);
  });
  it('rejects missing marker, wrong project kind and invalid version', () => {
    rmSync(join(root, 'main.uts'));
    expect(() => inspectProject(root)).toThrow('main.uts');
    put('main.uts', '');
    put('manifest.json', '{}');
    expect(() => inspectProject(root)).toThrow('uni-app-x');
    put('manifest.json', '{"uni-app-x":{},"name":"x","appid":"x","versionName":"1","versionCode":"0"}');
    expect(() => inspectProject(root)).toThrow('versionCode');
  });
  it('rejects mismatched plugin metadata', () => {
    put('uni_modules/sample/package.json', '{"id":"other","version":"1"}');
    expect(() => inspectProject(root)).toThrow('does not match');
  });
  it.skipIf(process.platform === 'win32')('rejects plugin symlinks', () => {
    mkdirSync(join(root, 'uni_modules'));
    symlinkSync(root, join(root, 'uni_modules', 'outside'));
    expect(() => inspectProject(root)).toThrow('Symbolic link');
  });
  it('CLI emits JSON and errors on invalid paths', () => {
    const result = runCli(['inspect', '--project', root], '0.1.0');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ appId: '__UNI_TEST' });
    expect(runCli(['inspect', '--project', join(root, 'missing')], '0.1.0').exitCode).toBe(1);
    expect(runCli(['inspect'], '0.1.0').exitCode).toBe(1);
  });
});
