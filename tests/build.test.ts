import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withoutSigningEnvironment } from '../packages/builder-core/signing.js';
import { installBase } from '../packages/builder-core/base-install.js';
import { installApp, listDevices } from '../packages/builder-core/devices.js';
import { emptyApkValidation } from '../packages/builder-core/apk-validation.js';
import { buildBase, buildProject, readBuildConfig } from '../packages/builder-core/build.js';
import { compileProject } from '../packages/builder-core/compiler.js';
import { buildAndroidOffline, preflightAndroidBuild } from '../packages/builder-core/gradle.js';
import { runCli } from '../packages/cli/commands.js';
import { perform } from '../packages/hbuilderx/worker.js';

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
      apkPath: apk, apkSize: readFileSync(apk).length, apkSha256: createHash('sha256').update(readFileSync(apk)).digest('hex'), validationPassed: options.buildType === 'release', r8Enabled: options.buildType === 'release', businessAssemblyReport } as ReturnType<typeof buildAndroidOffline>;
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
  it.each(['debug', 'release'])('exports only the %s APK and keeps the original', type => {
    const f = type === 'release' ? release() : fixture();
    put(f.file, JSON.stringify({ ...readBuildConfig(f.file), outputDir: './交付' }));
    const report = buildProject(f.file, f.services);
    const name = 'example.test-1.2.3-123-' + type + '-' + basename(report.workspace) + '.apk';
    const path = join(f.root, '交付', name);
    expect(report.delivery).toEqual({ path });
    expect(readFileSync(path)).toEqual(readFileSync(report.apkPath!));
    expect(readdirSync(dirname(path))).toEqual([name]);
  });

  it('keeps the completed build available for retry after an output failure', () => {
    const f = fixture();
    const config = { ...f.config, outputDir: 'blocked' };
    put(f.file, JSON.stringify(config));
    put(join(f.root, 'blocked'), 'existing file');
    const report = buildProject(f.file, f.services);
    expect(report).toMatchObject({ passed: true, delivery: { error: expect.stringContaining('输出目录') } });
    expect(JSON.parse(readFileSync(join(report.workspace, 'reports/build-report.json'), 'utf8')).delivery).toEqual(report.delivery);
    put(f.file, JSON.stringify({ ...config, outputDir: 'retry' }));
    const args = ['history', 'export', basename(report.workspace), '--config', f.file];
    const result = runCli(args, '1');
    const { path } = JSON.parse(result.stdout);
    expect(readFileSync(path)).toEqual(readFileSync(report.apkPath!));
    put(path, 'keep');
    expect(runCli(args, '1').stderr).toContain('未覆盖');
    expect(readFileSync(path, 'utf8')).toBe('keep');
    expect(f.services.build).toHaveBeenCalledTimes(1);
  });

  it.each(['debug', 'release'])('installs only the selected online device and intact %s app', buildType => {
    const f = fixture(buildType);
    const config = readBuildConfig(f.file);
    put(join(config.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'), 'synthetic');
    const apk = join(config.workspace, 'p9-Ab1234', 'artifacts', 'app-' + buildType + '.apk');
    put(apk, 'abc');
    const app = { project: config.project, applicationId: config.applicationId, apk,
      apkSha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
    const serial = '10.0.0.8:43210';
    const output = ['List of devices attached', serial + ' device product:test model:Pixel_8 transport_id:3',
      'abc device usb:1-1 model:Phone', 'adb-abc._adb-tls-connect._tcp offline', 'other unauthorized'].join('\r\n');
    const run = vi.fn((_file: string, args: string[]) => args[0] === 'devices' ? output : 'Success\n');
    expect(listDevices(config, run)).toMatchObject([
      { serial, wireless: true, model: 'Pixel 8' }, { serial: 'abc', wireless: false },
      { state: 'offline', wireless: true }, { state: 'unauthorized' },
    ]);
    expect(installApp(config, app, serial, run).device).toBe(serial);
    expect(run.mock.lastCall?.[1]).toEqual(['-s', serial, 'install', '-r', apk]);
    run.mockReturnValueOnce('abc device');
    expect(() => installApp(config, app, serial, run)).toThrow('Select one');
    expect(run.mock.lastCall?.[1]).toEqual(['devices', '-l']);
    run.mockReturnValueOnce(output).mockReturnValueOnce('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]');
    expect(() => installApp(config, app, serial, run)).toThrow('INSTALL_FAILED_UPDATE_INCOMPATIBLE');
    run.mockClear();
    expect(() => installApp(config, { ...app, project: 'other' }, serial, run)).toThrow('重新打包');
    put(apk, 'changed');
    expect(() => installApp(config, app, serial, run)).toThrow('重新打包');
    expect(run).not.toHaveBeenCalled();
  });
  it('limits panel requests to registered profiles and rejects stale project selections', () => {
    const f = release();
    vi.stubEnv('UXBUILDER_PROFILE_HOME', f.root);
    expect(runCli(['profile', 'add', 'demo', '--config', f.file], 'test').exitCode).toBe(0);
    const send = vi.fn();
    expect(perform({ action: 'list' }, send)).toEqual({ current: null, profiles: [{ name: 'demo', available: true }] });
    const visible = perform({ action: 'describe', name: 'demo' }, send);
    expect(visible).toMatchObject({ applicationId: 'example.test', version: '1.2.3', buildType: 'release', project: f.project });
    expect(JSON.stringify(visible)).not.toMatch(/keystore|keyAlias|secret/);
    expect(() => perform({ action: 'describe', name: f.file }, send)).toThrow('Invalid profile name');
    put(f.file, JSON.stringify({ ...f.config, project: './other' }));
    expect(() => perform({ ...visible, name: 'demo', action: 'build' }, send)).toThrow('配置已变化');
    expect(send).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, 'work'))).toBe(false);
  });

  it('strips mixed-case signing settings from the environment used by ADB and build tools', () => {
    expect(withoutSigningEnvironment({ Path: 'tools', uxbuilder_android_store_password: 'store',
      UXBUILDER_ANDROID_key_password: 'key', UXBUILDER_ANDROID_KEYSTORE: 'path', uxbuilder_android_key_alias: 'alias' }))
      .toEqual({ Path: 'tools' });
  });

  it('builds a verified base without Release signing, selects an authorized device and detects native drift', () => {
    const f = fixture('release');
    const config = readBuildConfig(f.file);
    const plugin = join(f.project, 'uni_modules/test/utssdk/app-android/libs/test.jar');
    put(join(f.project, 'uni_modules/test/package.json'), '{"id":"test","version":"1.0.0"}');
    put(plugin, 'initial');
    put(join(f.root, 'SDK/libs/debug-server-release.aar'), 'synthetic');
    put(join(config.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'), 'synthetic');
    f.services.preflight.mockReturnValue({ sdkRoot: f.root } as ReturnType<typeof preflightAndroidBuild>);
    const build = f.services.build.getMockImplementation()!;
    f.services.build.mockImplementation(options => {
      expect(options).toMatchObject({ debugBase: true, buildType: 'debug', signing: undefined });
      return { ...build(options), debugBase: true, baseOptimization: { excludeMaven: [], minify: false }, validationPassed: true };
    });
    put(f.file, JSON.stringify({ ...f.config, outputDir: 'out' }));
    const report = buildBase(f.file, f.services);
    expect(report.delivery).toEqual({ path: join(f.root, 'out', 'example.test-1.2.3-123-base-' + basename(report.workspace) + '.apk') });
    expect(report.apkPath).toMatch(/android_debug\.apk$/);
    expect(report.debugBase).toBe(true);
    const validate = () => ({ ...emptyApkValidation(report.apkPath), validationPassed: true, apkSha256: report.apkSha256 });
    const adb = vi.fn((_exe: string, args: string[]) => args[0] === 'devices' ? 'List of devices attached\r\na\tdevice\r\nb\tdevice\r\nc\tunauthorized\r\n' : 'Success\n');
    expect(() => installBase(config, undefined, adb, validate)).toThrow('Select one');
    expect(() => installBase(config, 'c', adb, validate)).toThrow('Select one');
    expect(installBase(config, 'b', adb, validate)).toMatchObject({ installed: true, device: 'b' });
    expect(adb.mock.lastCall?.[1]).toEqual(['-s', 'b', 'install', '-r', report.apkPath]);
    adb.mockClear();
    expect(() => installBase(config, 'b', adb, () => ({ ...validate(), apkSha256: 'different' }))).toThrow('replaced');
    const optimizationConfig = join(f.root, 'optimization.json');
    put(optimizationConfig, '{"sdkLibraries":["runtime.aar"]}');
    expect(() => installBase({ ...config, optimizationConfig }, 'b', adb, validate)).toThrow('dependencies changed');
    const launch = { splash: { background: '#123456' } };
    expect(() => installBase({ ...config, launch }, 'b', adb, validate)).toThrow('dependencies changed');
    put(plugin, 'updated');
    expect(() => installBase(config, 'b', adb, validate)).toThrow('dependencies changed');
    expect(adb).not.toHaveBeenCalled();
  });

  it('refuses to publish an ordinary Debug build as a custom base', () => {
    const f = fixture();
    put(join(f.root, 'SDK/libs/debug-server-release.aar'), 'synthetic');
    f.services.preflight.mockReturnValue({ sdkRoot: f.root } as ReturnType<typeof preflightAndroidBuild>);
    expect(() => buildBase(f.file, f.services)).toThrow('validation mismatch');
    expect(existsSync(join(f.root, 'work/base-example.test.json'))).toBe(false);
    expect(runCli(['base', 'build', '--config', f.file, '--device', 'a'], '0.1').exitCode).toBe(1);
  });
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
  it('compiles fresh copies and passes each snapshot’s Android modules to Gradle', () => {
    const f = fixture();
    const onStage = vi.fn();
    const first = buildProject(f.file, { ...f.services, onStage });
    expect(onStage.mock.calls).toEqual(first.stages.map(stage => [stage.name, first.workspace]));
    expect(readFileSync(first.apkPath!, 'utf8')).toBe('first-source');
    put(join(f.project, 'main.uts'), 'changed-source');
    const manifest = join(f.project, 'manifest.json');
    const modules = { 'uni-location': { system: {} } };
    put(manifest, '// Android modules\n' + JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')),
      'app-android': { distribute: { modules } } }));
    const second = buildProject(f.file, f.services);
    expect(f.services.build.mock.calls.map(([options]) => options.business?.sourceModules)).toEqual([{}, modules]);
    expect(readFileSync(second.apkPath!, 'utf8')).toBe('changed-source');
    expect(second.workspace).not.toBe(first.workspace);
    expect(second).toMatchObject({ passed: true, buildType: 'debug', validationPassed: false, businessVerified: false });
    expect(second.stages.map(s => s.name)).toEqual(['preflight', 'compile', 'gradle', 'artifacts']);
    expect(readFileSync(join(f.project, 'unpackage/stale.txt'), 'utf8')).toBe('never reuse');
  });
  it('restores verified exports into new sessions but never skips the native build or reuses APKs', () => {
    const f = fixture();
    const first = buildProject(f.file, f.services);
    expect(first.exportCache?.status).toBe('miss');
    put(first.apkPath!, 'not a cache input');
    put(join(f.project, 'unpackage/old.txt'), 'not a source');
    const second = buildProject(f.file, f.services);
    expect(second.exportCache?.status).toBe('hit');
    const report = JSON.parse(readFileSync(second.compileReport!, 'utf8'));
    expect(report.commands.map((entry: { name: string }) => entry.name)).toEqual(['open', 'version']);
    expect(report.output.startsWith(second.workspace)).toBe(true);
    expect(second.apkPath).not.toBe(first.apkPath);
    expect(readFileSync(second.apkPath!, 'utf8')).toBe('first-source');
    expect(f.services.build).toHaveBeenCalledTimes(2);
    put(join(report.output, 'uniappx/app-android/src/index.kt'), 'wrong-source');
    const repaired = buildProject(f.file, f.services);
    expect(repaired.exportCache?.status).toBe('invalid');
    expect(readFileSync(repaired.apkPath!, 'utf8')).toBe('first-source');
  });
  it('invalidates on same-size source edits, plugin revisions, and missing or malformed receipts', () => {
    const f = fixture();
    const build = () => buildProject(f.file, f.services);
    build();
    put(join(f.project, 'main.uts'), 'other-source');
    const changed = build();
    expect(changed.exportCache?.status).toBe('changed');
    expect(readFileSync(changed.apkPath!, 'utf8')).toBe('other-source');
    put(join(f.root, 'hx/plugins/uniapp-uts-v1/package.json'), '{"version":"new"}');
    expect(build().exportCache?.status).toBe('changed');
    const receipt = join(f.root, 'work/.uxbuilder-export-__UNI__TEST.json');
    put(receipt, '{"session":"../other","compile":"p3-abcdef"}');
    expect(build().exportCache?.status).toBe('invalid');
    rmSync(receipt);
    expect(build().exportCache?.status).toBe('miss');
  });
  it('does not publish an export from a failed pipeline over the last good entry', () => {
    const f = fixture();
    buildProject(f.file, f.services);
    put(join(f.project, 'main.uts'), 'broken');
    f.services.build.mockImplementationOnce(() => { throw Error('failed Gradle'); });
    expect(() => buildProject(f.file, f.services)).toThrow('failed Gradle');
    put(join(f.project, 'main.uts'), 'first-source');
    expect(buildProject(f.file, f.services).exportCache?.status).toBe('hit');
  });
  it('ignores links inside an old export instead of traversing outside its session', () => {
    const f = fixture();
    const first = buildProject(f.file, f.services);
    const { output } = JSON.parse(readFileSync(first.compileReport!, 'utf8'));
    symlinkSync(f.project, join(output, 'outside'), 'junction');
    const second = buildProject(f.file, f.services);
    expect(second.exportCache?.status).toBe('invalid');
    const next = JSON.parse(readFileSync(second.compileReport!, 'utf8'));
    expect(existsSync(join(next.output, 'outside'))).toBe(false);
    expect(next.commands.at(-1).name).toBe('compile');
  });
  it('bypasses both caches for a full build and publishes its verified export', () => {
    const f = fixture();
    buildProject(f.file, f.services);
    const fresh = buildProject(f.file, { ...f.services, rebuild: true });
    expect(fresh.exportCache?.status).toBe('bypass');
    expect(f.services.build.mock.lastCall![0].rebuild).toBe(true);
    const next = buildProject(f.file, f.services);
    expect(next.exportCache?.status).toBe('hit');
    expect(fresh.workspace).toBe(join(f.root, 'work', next.exportCache!.session!));
  });
  it('retains actionable preflight failure and never starts compilation', () => {
    const f = fixture(); f.services.preflight.mockImplementation(() => { throw Error('GRADLE_DISTRIBUTION_NOT_CACHED: Gradle 8.14.3'); });
    expect(() => buildProject(f.file, f.services)).toThrow(/wrapper\/dists[\s\S]+pipeline report:/);
    expect(f.services.compile).not.toHaveBeenCalled(); expect(f.services.build).not.toHaveBeenCalled();
    expect(failureReport(f.root)).toMatchObject({ passed: false, failedStage: 'preflight', failure: expect.stringContaining('NOT_CACHED'),
      diagnosis: { code: 'GRADLE_DISTRIBUTION', source: 'build-report.json' } });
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
