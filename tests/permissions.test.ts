import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readBuildConfig } from '../packages/builder-core/build.js';
import { apkPermissions, auditPermissions } from '../packages/builder-core/permissions.js';
import { planPermissions, restorePermissions } from '../packages/builder-core/permission-edit.js';
import { runCli } from '../packages/cli/commands.js';
import { zipFixture } from './helpers/apk.js';

const camera = 'android.permission.CAMERA';
const calendar = 'android.permission.READ_CALENDAR';
const tag = (name: string) => '<uses-permission android:name="' + name + '"/>';
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(extra = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uxaudit-')));
  roots.push(root);
  vi.stubEnv('UXBUILDER_SDK_HOME', join(root, 'sdks'));
  const file = join(root, 'build.json');
  writeFileSync(file, JSON.stringify({ workspace: 'runs', applicationId: 'test.app', project: 'src',
    androidSdk: 'android', javaHome: 'java', hbuilderx: 'hx', sdkVersion: '4.87' }));
  const config = readBuildConfig(file);
  function put(name: string, data: string | Buffer) {
    const path = join(config.project, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  }
  const original = '\uFEFF{\r\n// keep\r\n"name":"test","appid":"__UNI__TEST","versionName":"1.0","versionCode":1,"uni-app-x":{},' + extra + '}';
  const manifest = put('manifest.json', original);
  put('pages.json', '{}');
  put('main.uts', '/* uni.vibrateLong() */');
  put('App.uvue', '<script>\nuni.scanCode()\n</script>');
  return { file, put, config, original, read: () => readFileSync(manifest, 'utf8') };
}

it('distinguishes direct calls, legacy declarations and plugin sources', () => {
  const { put, file } = fixture('"app":{"distribute":{"android":{"permissions":[' + JSON.stringify(tag(camera)) + ']}}}');
  put('main.uts', 'uni.request({})');
  put('test.vue', 'uni.getRecorderManager()');
  put('test.ts', 'uni.getNetworkType() // uni.installApk()');
  put('test.js', '"uni.vibrateLong()"; uni.downloadFile()');
  put('unpackage/out.js', 'uni.installApk()');
  put('uni_modules/demo/package.json', '{"id":"demo","version":"1"}');
  const dir = 'uni_modules/demo/utssdk/app-android/';
  put(dir + 'AndroidManifest.xml', '<manifest>' + tag(camera).repeat(2) + '<!--' + tag(calendar) + '--></manifest>');
  put(dir + 'demo.aar', zipFixture({ 'AndroidManifest.xml': Buffer.from('<manifest>' + tag(camera) + '</manifest>') }));
  const result = runCli(['permissions', '--config', file], 'test');
  expect(result.exitCode).toBe(0);
  const { permissions } = JSON.parse(result.stdout);
  expect(permissions).toHaveLength(4);
  expect(permissions).toContainEqual(expect.objectContaining({ name: camera, sensitive: true, declared: false,
    legacy: true, missing: false, calls: ['App.uvue:2 · uni.scanCode'], libraries: [dir + 'AndroidManifest.xml', dir + 'demo.aar'] }));
  expect(permissions).toContainEqual(expect.objectContaining({ name: 'android.permission.INTERNET', missing: true,
    calls: expect.arrayContaining(['main.uts:1 · uni.request', 'test.js:1 · uni.downloadFile']) }));
});

it('counts only requested permissions and rejects a different APK', () => {
  const output = "package: test.app\npermission: name='test.private'\nuses-permission: name='android.permission.CAMERA'\n";
  expect([...apkPermissions(output, 'test.app')]).toEqual([camera]);
  expect(() => apkPermissions(output, 'other.app')).toThrow(/包名/);
  expect(() => apkPermissions(output + 'uses-permission: unknown', 'test.app')).toThrow(/解析/);
});

it('previews and restores selected JSONC changes without touching unrelated fields', () => {
  const { config, original, read, put } = fixture('"app-android":{"distribute":{"permissions":[/* why */' +
    JSON.stringify(tag(calendar)) + ',],"other":true}},');
  const selection = [camera, calendar];
  const plan = planPermissions(config, undefined, selection);
  expect(plan.changes).toEqual([{ name: camera, action: 'add' }, { name: calendar, action: 'remove' }]);
  expect(read()).toBe(original);
  const result = planPermissions(config, undefined, selection, plan.token);
  expect(readFileSync(result.path!, 'utf8')).toBe(original);
  expect(read()).toContain('/* why */');
  expect(read()).toContain('"other":true');
  expect(read()).toContain(camera);
  expect(read()).not.toContain(calendar);
  const edited = read();
  put('manifest.json', edited + '\n');
  expect(() => restorePermissions(config, result.backup!)).toThrow(/已变化/);
  put('manifest.json', edited);
  restorePermissions(config, result.backup!);
  expect(read()).toBe(original);
});

it('rejects stale or unrelated choices and can create a missing Android section', () => {
  const { config, original, read, put } = fixture();
  const plan = () => planPermissions(config, undefined, [camera]);
  const old = plan();
  put('manifest.json', original + '\n');
  expect(() => planPermissions(config, undefined, [camera], old.token)).toThrow(/预览/);
  expect(() => planPermissions(config, undefined, [calendar])).toThrow(/建议/);
  expect(() => restorePermissions(config, '../runs')).toThrow(/备份/);
  planPermissions(config, undefined, [camera], plan().token);
  expect(auditPermissions(config).permissions[0]?.declared).toBe(true);
  expect(read()).toContain('// keep');
  put('manifest.json', original.replace('"name"', '"app-android":{},"app-android":{},"name"'));
  expect(plan).toThrow(/重复字段/);
});
