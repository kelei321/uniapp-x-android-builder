import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyApkValidation } from '../packages/builder-core/apk-validation.js';
import { readBuildConfig } from '../packages/builder-core/build.js';
import { cleanup, diagnoseSession, exportSession, history, locate, reinstall } from '../packages/builder-core/history.js';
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

it.each([
  ['preflight', 'Release signing requires environment variables: UXBUILDER_ANDROID_STORE_PASSWORD', 'SIGNING_ENV', 'UXBUILDER_ANDROID_STORE_PASSWORD'],
  ['preflight', 'Missing or invalid Gradle offline dependency cache: private', 'GRADLE_CACHE', 'modules-2'],
  ['preflight', 'Missing or invalid JDK: private', 'JDK', 'javaHome'],
  ['preflight', 'Missing or invalid Android SDK platform: private', 'ANDROID_SDK', 'android-34'],
  ['compile', 'EPERM: operation not permitted, rename private', 'FILE_ACCESS', '占用'],
  ['gradle', 'GRADLE_OFFLINE_DEPENDENCY_MISSING: gradle-build failed', 'OFFLINE_DEPENDENCY', 'offline mode'],
  ['gradle', 'Release APK validation failed: private', 'APK_VALIDATION', 'apk-validation-report.json'],
])('diagnoses older %s reports: %s', (stage, failure, code, advice) => {
  const { file, id, data, report } = fixture();
  put(report, JSON.stringify({ ...data, passed: false, failedStage: stage, failure }));
  const result = runCli(['history', 'diagnose', id, '--config', file], '1');
  expect(JSON.parse(result.stdout)).toMatchObject({ id, stage, code, source: 'build-report.json', advice: expect.stringContaining(advice) });
  expect(result.stdout).not.toContain('private');
});

it('reads only the failing stage’s local log tail and does not echo arbitrary log text', () => {
  const { config, id, data, report } = fixture();
  expect(() => diagnoseSession(config, id)).toThrow('失败');
  const logs = join(data.workspace, 'gradle/p5-123456/reports');
  put(join(logs, 'gradle-build.stderr.log'), 'Duplicate class private.name');
  const failure = { ...data, passed: false, failedStage: 'compile', failure: 'ANDROID_COMPILE_FAILED' };
  put(report, JSON.stringify(failure));
  expect(diagnoseSession(config, id).code).toBe('UNKNOWN');
  const dir = join(data.workspace, 'compile/p3-123456/reports');
  put(join(dir, 'compile.stdout.log'), 'ENOSPC' + ' '.repeat(300000) + 'EPERM: private path');
  const result = diagnoseSession(config, id);
  expect(result).toMatchObject({ code: 'FILE_ACCESS', source: 'compile.stdout.log' });
  expect(JSON.stringify(result)).not.toContain('private');
  put(report, JSON.stringify({ ...failure, failedStage: 'gradle', failure: 'gradle-build: process exited with code 1' }));
  expect(diagnoseSession(config, id)).toMatchObject({ code: 'DUPLICATE_CLASS', source: 'gradle-build.stderr.log' });
  expect(() => diagnoseSession({ ...config, applicationId: 'other.app' }, id)).toThrow('配置不符');
  expect(() => diagnoseSession(config, '../' + id)).toThrow('编号');
});

it('ignores redirected logs and fabricated report pointers', () => {
  const { config, id, data, report } = fixture();
  const outside = join(config.workspace, 'outside');
  put(join(outside, 'compile.stderr.log'), 'ENOSPC');
  const dir = join(data.workspace, 'compile/p3-123456');
  mkdirSync(dir, { recursive: true });
  symlinkSync(outside, join(dir, 'reports'), 'junction');
  put(report, JSON.stringify({ ...data, passed: false, failedStage: 'compile', compileReport: outside,
    diagnosis: { code: 'FAKE' }, failure: 'ANDROID_COMPILE_FAILED; reports: ' + outside }));
  expect(diagnoseSession(config, id).code).toBe('UNKNOWN');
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
