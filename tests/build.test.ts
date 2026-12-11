import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProject, readBuildConfig } from '../packages/builder-core/build.js';
import { compileProject } from '../packages/builder-core/compiler.js';
import { buildAndroidOffline, preflightAndroidBuild } from '../packages/builder-core/gradle.js';
import { runCli } from '../packages/cli/commands.js';

const roots: string[] = [];
function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
function fixture(buildType = 'debug') {
  const root = mkdtempSync(join(tmpdir(), 'uxbuild-')); roots.push(root);
  const project = join(root, 'project'), hx = join(root, 'hx'), android = join(root, 'android'), java = join(root, 'java');
  put(join(project, 'manifest.json'), JSON.stringify({ name: 'Test', appid: '__UNI__TEST', versionName: '1.2.3', versionCode: 123, 'uni-app-x': {} }));
  for (const file of ['pages.json', 'App.uvue', 'main.uts']) put(join(project, file), file === 'pages.json' ? '{}' : 'first-source');
  put(join(project, 'unpackage/stale.txt'), 'never reuse');
  for (const file of ['cli.exe', 'HBuilderX.exe', 'plugins/.keep']) put(join(hx, file), 'synthetic');
  for (const file of ['aapt2', 'aapt2.exe', 'zipalign', 'zipalign.exe', 'lib/apksigner.jar']) put(join(android, 'build-tools/35.0.0', file), 'synthetic');
  mkdirSync(java);
  const file = join(root, 'build.jsonc');
  const config = { project: './project', hbuilderx: './hx', androidSdk: './android', javaHome: './java', workspace: './work', sdkVersion: '4.87', applicationId: 'example.test', buildType };
  put(file, JSON.stringify(config));
  const preflight = vi.fn(() => ({} as ReturnType<typeof preflightAndroidBuild>));
  const compile = vi.fn((options: Parameters<typeof compileProject>[0]) => compileProject(options, (_cli, args) => {
    if (args[0] === 'publish') {
      const copy = args.at(-1)!;
      expect(existsSync(join(copy, 'unpackage'))).toBe(false);
      const output = join(copy, 'unpackage/resources/app-android');
      put(join(output, '__UNI__TEST/www/manifest.json'), JSON.stringify({ id: '__UNI__TEST', version: { name: '1.2.3', code: 123 }, 'uni-app-x': { compilerVersion: '4.87' } }));
      put(join(output, 'uniappx/app-android/src/index.kt'), readFileSync(join(copy, 'main.uts'), 'utf8'));
    }
    const text = { open: '', ver: '4.87.2025121004', project: '项目导入成功', publish: '编译器版本：4.87\n导出 android 成功' }[args[0]!];
    return { status: 0, stdout: Buffer.from(text ?? ''), stderr: Buffer.alloc(0) };
  }));
  const build = vi.fn((options: Parameters<typeof buildAndroidOffline>[0]) => {
    expect(options.business?.iconRoot).not.toBe(project);
    const workspace = mkdtempSync(join(options.workspace, 'p5-')), native = join(workspace, 'native'), apk = join(workspace, 'artifacts/app-' + options.buildType + '.apk');
    put(apk, readFileSync(join(options.business!.output, 'uniappx/app-android/src/index.kt'), 'utf8'));
    put(join(native, 'app/build/outputs/mapping/release/mapping.txt'), 'synthetic mapping');
    for (const name of ['gradle-build-report.json', 'apk-validation-report.json']) put(join(workspace, 'reports', name), JSON.stringify({ passed: true }));
    const businessAssemblyReport = join(workspace, 'business-report.json'); put(businessAssemblyReport, JSON.stringify({ passed: true }));
    return { passed: true, buildKind: 'business', buildType: options.buildType, workspace, project: native, applicationId: 'example.test', versionCode: 123, versionName: '1.2.3',
      apkPath: apk, apkSize: readFileSync(apk).length, apkSha256: 'a'.repeat(64), validationPassed: options.buildType === 'release', r8Enabled: options.buildType === 'release', businessAssemblyReport } as ReturnType<typeof buildAndroidOffline>;
  });
  return { root, project, file, config, services: { preflight, compile, build } };
}
function failureReport(root: string) {
  const runs = readdirSync(join(root, 'work'));
  expect(runs).toHaveLength(1);
  return JSON.parse(readFileSync(join(root, 'work', runs[0]!, 'reports/build-report.json'), 'utf8'));
}
function release() {
  const f = fixture('release');
  const signing = { keystore: './keys/release.keystore', keyAlias: 'release' };
  put(join(f.root, signing.keystore), 'synthetic keystore');
  put(f.file, JSON.stringify({ ...f.config, signing }));
  vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', undefined); vi.stubEnv('UXBUILDER_ANDROID_KEY_ALIAS', undefined);
  vi.stubEnv('UXBUILDER_ANDROID_STORE_PASSWORD', 'synthetic-store-secret'); vi.stubEnv('UXBUILDER_ANDROID_KEY_PASSWORD', 'synthetic-key-secret');
  return f;
}
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('configured source-to-APK builds', () => {
  it('reads JSONC, resolves profile-relative paths and preserves the Debug default', () => {
    const f = fixture(); const config: Record<string, unknown> = { ...f.config }; delete config.buildType;
    put(f.file, '// local profile\n' + JSON.stringify(config));
    expect(readBuildConfig(f.file)).toMatchObject({ project: f.project, workspace: join(f.root, 'work'), buildType: 'debug' });
    expect(runCli(['--help'], '0.1.0').stdout).toContain('build --config');
  });
  it.each([{ password: 'never-print-me' }, { signing: { keystore: 'x', keyAlias: 'x', storePassword: 'never-print-me' } },
    { buildType: 'Release' }, { sdkVersion: '4.88' }, { applicationId: '../wrong' }, { project: '' }, { businessOutput: './stale' }])('rejects invalid or secret-bearing fields %j', change => {
    const f = fixture(); put(f.file, JSON.stringify({ ...f.config, ...change }));
    const result = runCli(['build', '--config', f.file], '0.1.0');
    expect(result.exitCode).toBe(1); expect(result.stderr).not.toContain('never-print-me');
    expect(existsSync(join(f.root, 'work'))).toBe(false);
  });
  it('rejects malformed config without echoing its contents and rejects extra CLI flags', () => {
    const f = fixture(); put(f.file, '{"password":"never-print-me", invalid');
    expect(runCli(['build', '--config', f.file], '0.1.0').stderr).toContain('Invalid build config');
    expect(runCli(['build', '--config', f.file], '0.1.0').stderr).not.toContain('never-print-me');
    const invalid = runCli(['build', '--config', f.file, '--password', 'never-print-me'], '0.1.0');
    expect(invalid.exitCode).toBe(1); expect(invalid.stderr).not.toContain('never-print-me');
  });
  it('compiles fresh copies on each run and passes only their output/icons to Gradle', () => {
    const f = fixture(); const first = buildProject(f.file, f.services);
    expect(readFileSync(first.apkPath!, 'utf8')).toBe('first-source');
    put(join(f.project, 'main.uts'), 'changed-source');
    const second = buildProject(f.file, f.services);
    expect(readFileSync(second.apkPath!, 'utf8')).toBe('changed-source');
    expect(second.workspace).not.toBe(first.workspace);
    expect(second).toMatchObject({ passed: true, buildType: 'debug', validationPassed: false, businessVerified: false });
    expect(second.stages.map(s => s.name)).toEqual(['preflight', 'compile', 'gradle', 'artifacts']);
    expect(readFileSync(join(f.project, 'unpackage/stale.txt'), 'utf8')).toBe('never reuse');
  });
  it('retains actionable preflight failure and never starts compilation', () => {
    const f = fixture(); f.services.preflight.mockImplementation(() => { throw Error('GRADLE_DISTRIBUTION_NOT_CACHED: Gradle 8.14.3'); });
    expect(() => buildProject(f.file, f.services)).toThrow('pipeline report:');
    expect(f.services.compile).not.toHaveBeenCalled(); expect(f.services.build).not.toHaveBeenCalled();
    expect(failureReport(f.root)).toMatchObject({ passed: false, failedStage: 'preflight', failure: expect.stringContaining('NOT_CACHED') });
  });
  it('rejects missing signing configuration before compilation, without falling back to Debug', () => {
    const f = fixture('release'); for (const key of ['KEYSTORE', 'KEY_ALIAS', 'STORE_PASSWORD', 'KEY_PASSWORD']) vi.stubEnv('UXBUILDER_ANDROID_' + key, undefined);
    expect(() => buildProject(f.file, f.services)).toThrow('Release signing requires');
    expect(f.services.compile).not.toHaveBeenCalled(); expect(f.services.build).not.toHaveBeenCalled();
  });
  it('collects signed Release APK, mapping and reports without changing global signing identity', () => {
    const f = release(); const result = buildProject(f.file, f.services);
    expect(result).toMatchObject({ passed: true, buildType: 'release', validationPassed: true, businessVerified: false });
    expect(readFileSync(result.mappingPath!, 'utf8')).toBe('synthetic mapping');
    for (const path of [result.compileReport, result.gradleReport, result.businessAssemblyReport, result.apkValidationReport]) expect(existsSync(path!)).toBe(true);
    expect(f.services.build.mock.calls[0]![0].signing).toEqual({ keystore: join(f.root, 'keys/release.keystore'), keyAlias: 'release' });
    expect(process.env.UXBUILDER_ANDROID_KEYSTORE).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/synthetic-(?:store|key)-secret/);
  });
  it('stops on compile failure without invoking Gradle or reusing an old APK', () => {
    const f = fixture(); f.services.compile.mockImplementation(() => { throw Error('ANDROID_COMPILE_FAILED; reports: compile logs'); });
    expect(() => buildProject(f.file, f.services)).toThrow('compile logs'); expect(f.services.build).not.toHaveBeenCalled();
    expect(failureReport(f.root)).toMatchObject({ passed: false, failedStage: 'compile' });
  });
  it('rejects a compiler result pointing at an earlier workspace', () => {
    const f = fixture(), delegate = f.services.compile.getMockImplementation()!;
    f.services.compile.mockImplementation(options => ({ ...delegate(options), output: join(f.project, 'unpackage/resources/app-android') }));
    expect(() => buildProject(f.file, f.services)).toThrow('this run'); expect(f.services.build).not.toHaveBeenCalled();
  });
  it('retains Gradle failure stage and redacts signing secrets from errors and the pipeline report', () => {
    const f = release(); f.services.build.mockImplementation(() => { throw Error('synthetic-store-secret dependency failed synthetic-key-secret; report: gradle logs'); });
    expect(() => buildProject(f.file, f.services)).toThrow('[REDACTED]');
    const report = failureReport(f.root); expect(report.failedStage).toBe('gradle');
    expect(JSON.stringify(report)).not.toMatch(/synthetic-(?:store|key)-secret/);
  });
  it.each([false, true])('redacts string values without corrupting JSON syntax for punctuation passwords (failure=%s)', fail => {
    const f = release(); vi.stubEnv('UXBUILDER_ANDROID_STORE_PASSWORD', '"');
    if (fail) f.services.build.mockImplementation(() => { throw Error('signer failed with "'); });
    if (fail) {
      expect(() => buildProject(f.file, f.services)).toThrow('[REDACTED]');
      expect(failureReport(f.root)).toMatchObject({ passed: false, failedStage: 'gradle', failure: 'signer failed with [REDACTED]' });
    } else {
      const report = buildProject(f.file, f.services);
      expect(JSON.parse(readFileSync(join(report.workspace, 'reports/build-report.json'), 'utf8'))).toMatchObject({ passed: true, buildType: 'release' });
    }
  });
  it.each(['validation', 'mapping', 'identity'])('rejects missing or mismatched Release %s evidence', kind => {
    const f = release(), delegate = f.services.build.getMockImplementation()!;
    f.services.build.mockImplementation(options => {
      const result = delegate(options);
      if (kind === 'validation') result.validationPassed = false;
      if (kind === 'identity') result.applicationId = 'wrong.package';
      if (kind === 'mapping') rmSync(join(result.project, 'app/build/outputs/mapping/release/mapping.txt'));
      return result;
    });
    expect(() => buildProject(f.file, f.services)).toThrow();
    expect(failureReport(f.root)).toMatchObject({ passed: false, failedStage: 'artifacts' });
  });
  it('rejects workspaces aliased into source before writing or executing anything', () => {
    const f = fixture(); symlinkSync(f.project, join(f.root, 'work'), 'junction');
    expect(() => buildProject(f.file, f.services)).toThrow('Unsafe build workspace');
    expect(f.services.compile).not.toHaveBeenCalled();
    expect(existsSync(join(f.project, 'reports'))).toBe(false);
  });
});
