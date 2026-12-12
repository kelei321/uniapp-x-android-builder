import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyApkValidation } from '../packages/builder-core/apk-validation.js';
import { readBuildConfig } from '../packages/builder-core/build.js';
import { cleanup, exportSession, history, locate, reinstall } from '../packages/builder-core/history.js';
import { runCli } from '../packages/cli/commands.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uxhistory-')));
  roots.push(dir);
  const file = join(dir, 'build.json');
  put(file, JSON.stringify({ workspace: 'runs', applicationId: 'test.app', project: 'src', androidSdk: 'android',
    javaHome: 'java', hbuilderx: 'hx', sdkVersion: '4.87' }));
  const config = readBuildConfig(file);
  const id = 'p9-123456';
  const workspace = join(config.workspace, id);
  const apkPath = join(workspace, 'artifacts/app-debug.apk');
  const report = join(workspace, 'reports/build-report.json');
  const gradle = join(workspace, 'gradle/p5-123456');
  const sdk = join(gradle, 'p5-resources-123456/sdk');
  const data = { workspace, applicationId: config.applicationId, passed: true, buildType: 'debug', buildKind: 'business',
    versionCode: 1, versionName: '1.0', apkPath, apkSize: 3, apkSha256: 'c'.repeat(64), stages: [{ durationMs: 10 }] };
  put(apkPath, 'apk');
  put(report, JSON.stringify(data));
  put(join(gradle, 'reports/build.log'), 'log');
  put(join(sdk, 'uniappxnativepackage/build.gradle'), 'work');
  return { config, id, apkPath, report, data, sdk, file };
}

it('reads successful and failed sessions without trusting foreign or malformed reports', () => {
  const { config, id, file, data } = fixture();
  for (const [name, extra] of [['p9-abcdef', { passed: false, failedStage: 'compile' }],
    ['p9-abcdeg', { applicationId: 'other.app' }]] as const) {
    const workspace = join(config.workspace, name);
    put(join(workspace, 'reports/build-report.json'), JSON.stringify({ ...data, workspace, ...extra }));
  }
  put(join(config.workspace, 'p9-abcdeh/reports/build-report.json'), '{');
  expect(history(config)).toHaveLength(2);
  const result = runCli(['history', 'compare', id, 'p9-abcdef', '--config', file], '1');
  expect(JSON.parse(result.stdout)).toMatchObject({ before: { size: 3 }, after: { failedStage: 'compile' }, durationDeltaMs: 0 });
  expect(() => locate(config, 'p9-abcdef', 'apk')).toThrow();
  expect(() => cleanup(config, '../p9-123456', 4)).toThrow();
});

it('refuses missing or substituted APKs and output paths inside protected directories', () => {
  const { config, id, apkPath, data } = fixture();
  expect(() => exportSession(config, id)).toThrow('输出目录');
  for (const outputDir of [config.project, data.workspace, config.androidSdk]) {
    expect(() => exportSession({ ...config, outputDir }, id)).toThrow('分开');
  }
  config.outputDir = join(dirname(config.workspace), 'out');
  symlinkSync(data.workspace, config.outputDir, 'junction');
  expect(() => exportSession(config, id)).toThrow('链接');
  config.outputDir = join(dirname(config.workspace), 'safe');
  put(apkPath, 'bad');
  expect(() => exportSession(config, id)).toThrow('不符');
  rmSync(apkPath);
  expect(() => exportSession(config, id)).toThrow('缺失');
  expect(existsSync(config.outputDir)).toBe(false);
});

it('previews and removes only the isolated copy after matching confirmation', () => {
  const { config, id, file, sdk, apkPath, report } = fixture();
  const logs = locate(config, id, 'gradleLogs');
  expect(cleanup(config, id)).toEqual({ bytes: 4, removed: false });
  expect(() => cleanup(config, id, 3)).toThrow();
  expect(existsSync(sdk)).toBe(true);
  const result = runCli(['history', 'clean', id, '4', '--config', file], '1');
  expect(JSON.parse(result.stdout).removed).toBe(true);
  expect(existsSync(sdk)).toBe(false);
  for (const path of [apkPath, report, join(logs, 'build.log')]) expect(existsSync(path)).toBe(true);
  expect(cleanup(config, id).bytes).toBe(0);
});

it('rejects nested links, redirected sessions and protected workspaces', () => {
  const { config, id, data, sdk } = fixture();
  expect(() => cleanup({ ...config, project: sdk }, id, 4)).toThrow('separate');
  symlinkSync(data.workspace, join(sdk, 'outside'), 'junction');
  expect(() => cleanup(config, id, 4)).toThrow();
  symlinkSync(data.workspace, join(config.workspace, 'p9-abcdef'), 'junction');
  expect(() => locate(config, 'p9-abcdef', 'report')).toThrow();
  expect(existsSync(sdk)).toBe(true);
});

it('validates the selected artifact before ADB and refuses a changed checksum or ambiguous target', () => {
  const { config, id, apkPath, data } = fixture();
  put(join(config.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'), 'adb');
  const run = vi.fn((_exe: string, args: string[]) => args[0] === 'devices' ? 'a\tdevice\nb\tdevice\n' : 'Success\n');
  const validate = () => ({ ...emptyApkValidation(), validationPassed: true, apkSha256: data.apkSha256 });
  expect(() => reinstall(config, id, 'a', run, () => ({ ...validate(), apkSha256: 'bad' }))).toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(() => reinstall(config, id, undefined, run, validate)).toThrow('Select one');
  expect(reinstall(config, id, 'b', run, validate).installed).toBe(true);
  expect(run).toHaveBeenLastCalledWith(expect.any(String), ['-s', 'b', 'install', '-r', apkPath]);
});
