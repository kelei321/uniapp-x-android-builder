import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAndroidOffline, createWindowsBatchInvocation, preflightAndroidBuild } from '../packages/builder-core/gradle.js';
import type { GradleRunner } from '../packages/builder-core/gradle.js';
import type { SdkRegistry } from '../packages/builder-core/sdk/registry.js';
import { runCli } from '../packages/cli/commands.js';
import { readSigningEnvironment, SIGNING_ENV } from '../packages/builder-core/signing.js';
import { apkFixtureFiles, badging, certificate, signatureOutput, zipFixture } from './helpers/apk.js';

const roots: string[] = [];
const layout = {
  root: '', archiveSha256: 'a'.repeat(64), version: '4.87', buildCode: 14196, adapter: 'android-vdom-4.87-14196',
  toolchain: { gradle: '8.14.3', agp: '8.12.0', kotlin: '2.2.0', appCompileSdk: 34, appTargetSdk: 34, appMinSdk: 24, libraryCompileSdk: 34, libraryMinSdk: 21 },
  verified: true,
};
function put(root: string, path: string, content = 'fixture') {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uxgradle-'));
  roots.push(root);
  const sdk = join(root, 'registered-sdk');
  const android = join(root, 'android-sdk');
  const java = join(root, 'jdk');
  const gradleHome = join(root, 'gradle-home');
  const workspace = join(root, 'workspaces');
  const distribution = join(gradleHome, 'wrapper/dists/gradle-8.14.3-bin/hash/gradle-8.14.3');
  for (const path of [
    'SDK/libs', 'plugins', 'uniappxnativepackage/gradle/wrapper', 'uniappxnativepackage/app',
    'uniappxnativepackage/uniappx', 'uniappxnativepackage/gradle',
  ]) mkdirSync(join(sdk, path), { recursive: true });
  put(sdk, 'uniappxnativepackage/build.gradle');
  put(sdk, 'uniappxnativepackage/settings.gradle');
  put(sdk, 'uniappxnativepackage/gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=https\\\\://example/gradle-8.14.3-bin.zip');
  put(sdk, 'uniappxnativepackage/app/build.gradle');
  put(android, 'platforms/android-34/android.jar');
  put(android, 'build-tools/34.0.0/aapt2.exe');
  put(android, 'build-tools/34.0.0/apksigner.bat');
  put(java, 'bin/java.exe');
  put(java, 'bin/javac.exe');
  put(gradleHome, 'caches/modules-2/files-2.1/.keep');
  put(distribution, 'bin/gradle.bat');
  mkdirSync(workspace);
  const registry = {
    verify: (version: string) => {
      if (version !== '4.87') throw new Error('Unsupported SDK version');
      return { ...layout, root: sdk };
    },
  } as unknown as SdkRegistry;
  return { root, sdk, android, java, gradleHome, workspace, registry };
}
function runner(options: { java?: string; gradle?: string; build?: string; createApk?: boolean } = {}, seen: string[] = []): GradleRunner {
  return (executable, args, cwd, env) => {
    seen.push(executable + ' ' + args.join(' '));
    if (!env.JAVA_HOME || !env.ANDROID_SDK_ROOT || !env.GRADLE_USER_HOME) throw new Error('Build environment was not forwarded');
    if (args[0] === '-version') return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.from(options.java ?? 'openjdk version "17.0.12"') };
    if (args[0] === '--version') return { status: 0, stdout: Buffer.from(options.gradle ?? 'Gradle 8.14.3'), stderr: Buffer.alloc(0) };
    if (args.includes(':app:assembleDebug')) {
      if (options.createApk !== false) put(cwd, 'app/build/outputs/apk/debug/app-debug.apk', 'apk-fixture');
      return { status: options.build === undefined ? 0 : 1, stdout: Buffer.from(options.build ?? 'BUILD SUCCESSFUL'), stderr: Buffer.alloc(0) };
    }
    return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('unexpected command') };
  };
}
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('Android Gradle offline adapter', () => {
  it('shares SDK/tool/cache preflight without creating a build workspace or running a process', () => {
    const f = fixture();
    const result = preflightAndroidBuild({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java,
      workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry);
    expect(result.sdk.verified).toBe(true);
    expect(result.gradle.executable).toContain('gradle.bat');
    expect(readdirSync(f.workspace)).toEqual([]);
    rmSync(join(f.gradleHome, 'wrapper'), { recursive: true });
    expect(() => preflightAndroidBuild({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java,
      workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry)).toThrow('GRADLE_DISTRIBUTION_NOT_CACHED');
  });
  it('preserves Windows cmd.exe quoting for Gradle batch paths and offline arguments', () => {
    const gradle = String.raw`C:\Users\kelei\.gradle\wrapper\dists\gradle-8.14.3-bin\hash\gradle-8.14.3\bin\gradle.bat`;
    const cwd = String.raw`D:\Project\workspace with spaces`;
    const env = { ComSpec: String.raw`C:\Windows\System32\cmd.exe` };
    const version = createWindowsBatchInvocation(gradle, ['--version'], cwd, env, 30_000);

    expect(version.executable).toBe(env.ComSpec);
    expect(version.args).toEqual(['/d', '/s', '/c', `""${gradle}" "--version""`]);
    expect(version.options).toMatchObject({
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: true,
    });

    const buildArgs = ['--offline', '--no-daemon', '--console=plain', '--stacktrace', ':app:assembleDebug'];
    const build = createWindowsBatchInvocation(gradle, buildArgs, cwd, env, 30 * 60_000);
    expect(build.args[3]).toBe(`""${gradle}" ${buildArgs.map(argument => `"${argument}"`).join(' ')}"`);
    expect(build.options.windowsVerbatimArguments).toBe(true);
  });
  it('validates CLI build options before attempting environment discovery', () => {
    expect(runCli(['gradle', 'build', '--sdk-version', '4.87'], '0.1.0')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Missing required Gradle build argument') });
    expect(runCli(['gradle', 'build', '--unknown', 'x'], '0.1.0')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Invalid Gradle build arguments') });
  });
  it('verifies 4.87 SDK, builds isolated copy offline and records APK hash', () => {
    const f = fixture(), seen: string[] = [];
    const result = buildAndroidOffline({
      sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java,
      workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32',
    }, f.registry, runner({}, seen));
    expect(result.passed).toBe(true);
    expect(result).toMatchObject({ sdkArchiveSha256: 'a'.repeat(64), gradleVersion: '8.14.3', agpVersion: '8.12.0', kotlinVersion: '2.2.0', jdkVersion: '17.0.12', offline: true, task: ':app:assembleDebug' });
    expect(result.apkSize).toBeGreaterThan(0);
    expect(result.apkSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(seen[2]).toContain('--offline');
    expect(readFileSync(join(result.project, 'local.properties'), 'utf8')).toContain(f.android.replace(/\\/g, '/'));
    expect(readFileSync(join(f.sdk, 'uniappxnativepackage/build.gradle'), 'utf8')).toBe('fixture');
    expect(JSON.parse(readFileSync(join(result.workspace, 'reports/gradle-build-report.json'), 'utf8')).passed).toBe(true);
  });
  it('rejects unsupported SDK version before touching workspace', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '5.0', androidSdk: f.android, javaHome: f.java, workspace: f.workspace }, f.registry, runner())).toThrow();
  });
  it('requires absolute tool and workspace paths', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: 'relative-sdk', javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner())).toThrow('must be absolute');
  });
  it('rejects stale SDK template build output', () => {
    const f = fixture();
    put(f.sdk, 'uniappxnativepackage/app/build/outputs/stale.apk');
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner())).toThrow('Stale SDK template build output');
  });
  it('requires JDK 17+', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner({ java: 'openjdk version "11.0.22"' }))).toThrow('JDK 17 or newer');
  });
  it('fails early when Gradle distribution or dependency cache is missing', () => {
    const f = fixture();
    rmSync(join(f.gradleHome, 'wrapper'), { recursive: true, force: true });
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner())).toThrow('GRADLE_DISTRIBUTION_NOT_CACHED');
  });
  it('rejects missing Android platform and workspace aliases into SDK', () => {
    const f = fixture();
    rmSync(join(f.android, 'platforms/android-34/android.jar'));
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner())).toThrow('android.jar');
    put(f.android, 'platforms/android-34/android.jar');
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.sdk, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner())).toThrow('separate from SDK');
  });
  it('classifies uncached Maven dependencies as an offline failure and retains logs', () => {
    const f = fixture();
    const result = () => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner({ build: 'No cached version of com.example:missing:1.0 available for offline mode' }));
    expect(result).toThrow('GRADLE_OFFLINE_DEPENDENCY_MISSING');
  });
  it('rejects a successful Gradle exit without BUILD SUCCESSFUL or APK', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner({ build: 'BUILD FAILED' }))).toThrow('process exited');
    const second = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: second.android, javaHome: second.java, workspace: second.workspace, gradleUserHome: second.gradleHome, platform: 'win32' }, second.registry, runner({ createApk: false }))).toThrow('debug APK');
  });
  it('rejects missing Gradle cache root and a wrong cached Gradle version', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, gradleUserHome: f.gradleHome, platform: 'win32' }, f.registry, runner({ gradle: 'Gradle 8.13' }))).toThrow('version does not match');
  });
});

function businessFixture() {
  const f = fixture();
  const project = join(f.sdk, 'uniappxnativepackage');
  const output = join(f.root, 'app-android');
  const iconRoot = join(f.root, 'business');
  const appId = '__UNI__TEST123';
  const icons: Record<string, string> = {};
  for (const [density, size] of Object.entries({ hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 })) {
    const chunk = (type: string, data: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(data.length);
      header.write(type, 4);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
      return Buffer.concat([header, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const path = join(iconRoot, 'package', density + '.png');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(size * (1 + size * 4)))), chunk('IEND', Buffer.alloc(0))]));
    icons[density] = 'package/' + density + '.png';
  }
  put(output, appId + '/www/manifest.json', JSON.stringify({ id: appId, name: 'Example App', version: { name: '1.2.3', code: 123 },
    'uni-app-x': { compilerVersion: '4.87' }, 'app-android': { distribute: { modules: {}, icons } } }));
  put(output, 'uniappx/app-android/src/index.kt', 'package uni.UNITEST123\n');
  put(project, 'uniappx/src/main/java/index.kt', 'package uni.UNIHelloUniAppX\n');
  put(project, 'uniappx/src/main/assets/apps/__UNI__HelloUniAppX/www/manifest.json', '{}');
  put(project, 'uniappx/src/main/AndroidManifest.xml', '<manifest><application><meta-data android:name="DCLOUD_UNI_APPID" android:value="__UNI__HelloUniAppX"/></application></manifest>');
  put(project, 'app/src/main/AndroidManifest.xml', '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools"><application android:icon="@mipmap/ic_launcher" android:roundIcon="@mipmap/ic_launcher_round" android:label="@string/app_name"><activity android:label="@string/app_name"/>' +
    ['PUSH_APPID', 'GETUI_APPID', 'GY_APP_ID'].map(name => '<meta-data android:name="' + name + '" android:value="111" tools:replace="android:value"/>').join('') +
    '</application></manifest>');
  put(project, 'app/src/main/java/com/example/uniappx_native_package/MainActivity.kt', 'package com.example.uniappx_native_package\n// R.layout.main_activity\n// UniAppXSDK.start(null, this@MainActivity)\n');
  const field = (name: string, type = 'String') => "    buildConfigField '" + type + "', '" + name + "', '" + (type === 'String[]' ? '{}' : '"[]"') + "'\n";
  put(project, 'app/build.gradle', 'android {\n    namespace "com.example.uniappx_native_package"\n    defaultConfig {\n        applicationId "com.example.uniappx_native_package"\n        versionCode 1\n        versionName "1.0"\n' +
    field('UTSEasyCom') + field('UTSRegisterComponents') + field('UTSRegisterProviders') + field('UTSHooksClassArray', 'String[]') + field('UTSEasyCom') +
    '    }\n}\ndependencies {\n    implementation project(":uniappx")\n}\n');
  put(project, 'uniappx/build.gradle', 'dependencies {\n}\n');
  put(project, 'settings.gradle', "include ':app'\ninclude ':uniappx'\n");
  return { ...f, project, appId, business: { output, iconRoot, applicationId: 'example.business' } };
}

describe('P5 business offline build integration', () => {
  it('overrides Gradle user cache defaults for an explicit full build', () => {
    const f = businessFixture(), seen: string[] = [];
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', business: f.business, rebuild: true }, f.registry, runner({}, seen));
    expect(seen[2]).toContain('--no-build-cache');
    expect(result.taskCache).toEqual({ enabled: false, restored: [] });
  });

  it('applies the combined Android module plan to Gradle and the business report', () => {
    const f = businessFixture();
    const path = join(f.business.output, f.appId, 'www/manifest.json');
    const exported = JSON.parse(readFileSync(path, 'utf8'));
    exported['app-android'].distribute.modules = { 'uni-storage': {}, 'uni-event': {} };
    writeFileSync(path, JSON.stringify(exported));
    for (const module of ['uni-storage', 'uni-payment', 'uni-payment-alipay', 'uni-payment-wxpay']) {
      writeFileSync(join(f.sdk, 'SDK/libs', module + '-release.aar'),
        zipFixture({ 'AndroidManifest.xml': Buffer.from('<manifest/>') }));
    }
    const app = join(f.project, 'app/build.gradle');
    const alipay = 'com.alipay.sdk:alipaysdk-android:15.8.17';
    const wechat = 'com.tencent.mm.opensdk:wechat-sdk-android:6.8.0';
    writeFileSync(app, readFileSync(app, 'utf8') + [
      'dependencies {', "    implementation fileTree(include: ['*.aar','*.jar'], dir: '../../SDK/libs')",
      "    implementation '" + alipay + "'", "    implementation '" + wechat + "'", '}', '',
    ].join('\n'));
    const optimizationConfig = join(f.root, 'optimization.json');
    writeFileSync(optimizationConfig, JSON.stringify({ sdkLibraries: ['uni-storage-release.aar'], excludeMaven: [alipay, wechat] }));
    const business = { ...f.business, sourceModules: { 'uni-payment': { alipay: {} } } };
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', business, optimizationConfig }, f.registry, runner());
    const text = readFileSync(join(result.project, 'app/build.gradle'), 'utf8');
    expect(text).toContain('uni-payment-alipay-release.aar');
    expect(text).toContain(alipay);
    expect(text).not.toMatch(/wxpay|wechat-sdk/);
    const report = JSON.parse(readFileSync(result.businessAssemblyReport!, 'utf8'));
    expect(report.runtimeConfiguration.nativeModules).toMatchObject({
      source: ['uni-payment'], exported: ['uni-event', 'uni-storage'], restoredMaven: [alipay],
      addedLibraries: ['uni-payment-alipay-release.aar', 'uni-payment-release.aar'],
    });
  });
  it('applies P6 only when an explicit optimization config is supplied', () => {
    const f = businessFixture();
    const config = join(f.root, 'optimization.json');
    writeFileSync(config, JSON.stringify({ abiFilters: ['arm64-v8a'], minify: false }));
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', business: f.business, optimizationConfig: config }, f.registry, runner());
    expect(result.optimization).toMatchObject({ abiFilters: ['arm64-v8a'], compressedNativeLibraries: true, minify: false, signing: 'debug' });
    expect(readFileSync(join(result.project, 'app/build.gradle'), 'utf8')).toContain("ndk { abiFilters 'arm64-v8a' }");
    expect(readFileSync(join(f.project, 'app/build.gradle'), 'utf8')).not.toContain('ndk { abiFilters');
  });
  it('rejects optimization on the sample build rather than changing the P4 contract', () => {
    const f = fixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      optimizationConfig: join(f.root, 'config.json') }, f.registry, runner())).toThrow('requires a business build');
    expect(runCli(['gradle', 'build', '--sdk-version', '4.87', '--android-sdk', '/android', '--java-home', '/jdk', '--workspace', '/work',
      '--optimization-config', '/config.json'], '0.1.0')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('requires a business build') });
  });
  it('runs the existing offline executor against the assembled SDK only', () => {
    const f = businessFixture();
    const seen: string[] = [];
    const delegate = runner({}, seen);
    const verifyRunner: GradleRunner = (executable, args, cwd, env, timeout, platform) => {
      expect(readFileSync(join(cwd, 'app/build.gradle'), 'utf8')).toContain('applicationId "example.business"');
      expect(readFileSync(join(cwd, 'app/build.gradle'), 'utf8')).toContain('namespace "example.business"');
      expect(readFileSync(join(cwd, 'app/src/main/java/example/business/MainActivity.kt'), 'utf8')).toContain('package example.business\n');
      const manifest = readFileSync(join(cwd, 'app/src/main/AndroidManifest.xml'), 'utf8');
      for (const name of ['PUSH_APPID', 'GETUI_APPID', 'GY_APP_ID']) {
        expect(manifest).toContain('<meta-data android:name="' + name + '" tools:node="remove"/>');
      }
      expect(manifest).not.toContain('android:value="111"');
      expect(readFileSync(join(cwd, 'uniappx/src/main/java/index.kt'), 'utf8')).toContain('uni.UNITEST123');
      expect(existsSync(join(cwd, 'uniappx/src/main/assets/apps/__UNI__HelloUniAppX'))).toBe(false);
      expect(existsSync(join(cwd, 'app/src/main/res/mipmap-hdpi/uxbuilder_launcher.png'))).toBe(true);
      return delegate(executable, args, cwd, env, timeout, platform);
    };
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', business: f.business }, f.registry, verifyRunner);
    expect(result).toMatchObject({ passed: true, buildKind: 'business', appId: f.appId, applicationId: 'example.business', businessVerified: false });
    expect(seen[2]).toContain('--offline');
    expect(readFileSync(join(f.project, 'uniappx/src/main/java/index.kt'), 'utf8')).toContain('UNIHelloUniAppX');
    expect(existsSync(join(result.workspace, 'sdk'))).toBe(false);
  });
  it('fails closed before invoking Gradle when business assembly fails', () => {
    const f = businessFixture();
    rmSync(join(f.business.iconRoot, 'package/hdpi.png'));
    const seen: string[] = [];
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', business: f.business }, f.registry, runner({}, seen))).toThrow();
    expect(seen).toHaveLength(0);
  });
  it('rejects incomplete business CLI flags instead of silently building the demo', () => {
    const args = ['gradle', 'build', '--sdk-version', '4.87', '--android-sdk', '/android', '--java-home', '/jdk', '--workspace', '/work'];
    expect(runCli([...args, '--business-output', '/output'], '0.1.0')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Business build requires') });
    expect(runCli([...args, '--application-id', 'example.app'], '0.1.0')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Business build requires') });
  });
});

function releaseFixture(business = false) {
  const businessInput = business ? businessFixture() : undefined;
  const f = businessInput ?? fixture();
  if (!business) put(f.sdk, 'uniappxnativepackage/app/build.gradle', 'android {\n defaultConfig {\n applicationId "example.release"\n versionCode 123\n versionName "1.2.3"\n }\n}\n');
  put(f.android, 'build-tools/35.0.0/zipalign.exe');
  put(f.android, 'build-tools/35.0.0/aapt2.exe');
  put(f.android, 'build-tools/35.0.0/lib/apksigner.jar');
  const keystore = join(f.root, 'release.jks');
  writeFileSync(keystore, 'synthetic key file; signer process is mocked');
  const credentials = [keystore, 'release alias', 'store-"secret\\value', 'key-secret-value'];
  for (const [index, name] of SIGNING_ENV.entries()) vi.stubEnv(name, credentials[index]!);
  return { ...f, business: businessInput?.business, keystore, credentials };
}
type SeenReleaseCall = { args: string[]; env: NodeJS.ProcessEnv; cwd: string };
function releaseRunner(applicationId: string, seen: SeenReleaseCall[] = [], options: { buildFailure?: boolean; signFailure?: boolean; omitR8?: boolean;
  resourceTask?: 'shrinkReleaseRes' | 'convertShrunkResourcesToBinaryRelease' | 'optimizeReleaseResources' } = {}): GradleRunner {
  const delegate = runner();
  return (executable, args, cwd, env, timeout, platform) => {
    seen.push({ args, env, cwd });
    const ok = (text = '') => ({ status: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0) });
    if (args.includes(':app:assembleRelease')) {
      if (options.buildFailure) return { status: 1, stdout: Buffer.from('BUILD FAILED'), stderr: Buffer.alloc(0) };
      put(cwd, 'app/build/outputs/apk/release/app-release-unsigned.apk', 'unused');
      writeFileSync(join(cwd, 'app/build/outputs/apk/release/app-release-unsigned.apk'), zipFixture(apkFixtureFiles()));
      if (!options.omitR8) put(cwd, 'app/build/outputs/mapping/release/mapping.txt', 'synthetic mapping');
      return ok((options.omitR8 ? '' : '> Task :app:minifyReleaseWithR8\n> Task :app:' + (options.resourceTask ?? 'shrinkReleaseRes') + '\n') + 'BUILD SUCCESSFUL');
    }
    if (executable.endsWith('zipalign.exe')) {
      if (!args.includes('-c')) copyFileSync(args.at(-2)!, args.at(-1)!);
      return ok('Verification successful');
    }
    if (args.includes('sign')) {
      if (options.signFailure) return { status: 1, stdout: Buffer.from(env.UXBUILDER_ANDROID_STORE_PASSWORD!),
        stderr: Buffer.from(JSON.stringify(env.UXBUILDER_ANDROID_STORE_PASSWORD) + ' ' + env.UXBUILDER_ANDROID_KEY_PASSWORD), error: new Error(env.UXBUILDER_ANDROID_KEY_PASSWORD) };
      copyFileSync(args.at(-1)!, args[args.indexOf('--out') + 1]!);
      return ok();
    }
    if (args.includes('verify')) return ok(signatureOutput);
    if (args.includes('badging')) return ok(badging(applicationId));
    if (args.includes('xmltree')) return ok('E: manifest\n  E: application\n');
    return delegate(executable, args, cwd, env, timeout, platform);
  };
}

describe('P7 Release build and signing', () => {
  it.each(['FROM-CACHE', 'SKIPPED'])('distinguishes restored Release tasks from skipped tasks: %s', outcome => {
    const f = releaseFixture(true), calls: SeenReleaseCall[] = [];
    const delegate = releaseRunner('example.business', calls);
    const cached: GradleRunner = (...args) => {
      const result = delegate(...args);
      if (args[1].includes(':app:assembleRelease')) {
        expect(args[1]).toContain('--build-cache');
        result.stdout = Buffer.from(result.stdout.toString().replace(/^(> Task .+)$/gm, '$1 ' + outcome));
      }
      return result;
    };
    const build = () => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release', business: f.business }, f.registry, cached);
    if (outcome === 'SKIPPED') {
      expect(build).toThrow('R8/resource shrinking execution evidence');
      expect(calls.some(call => call.args.includes('sign'))).toBe(false);
    } else {
      const result = build();
      expect(result).toMatchObject({ r8Executed: false, validationPassed: true,
        taskCache: { enabled: true, restored: [':app:minifyReleaseWithR8', ':app:shrinkReleaseRes'] } });
      expect(calls.some(call => call.args.includes('sign'))).toBe(true);
      expect(calls.some(call => call.args.includes('verify'))).toBe(true);
    }
  });
  it('uses profile-provided signing identity while passwords remain in the environment', () => {
    const f = releaseFixture(), seen: SeenReleaseCall[] = [];
    vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', undefined); vi.stubEnv('UXBUILDER_ANDROID_KEY_ALIAS', undefined);
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release', signing: { keystore: f.keystore, keyAlias: 'profile-alias' } }, f.registry,
    releaseRunner('example.release', seen));
    expect(result.validationPassed).toBe(true);
    const sign = seen.find(call => call.args.includes('sign'))!;
    expect(sign.args[sign.args.indexOf('--ks') + 1]).toBe(f.keystore);
    expect(sign.args[sign.args.indexOf('--ks-key-alias') + 1]).toBe('profile-alias');
    expect(sign.env.UXBUILDER_ANDROID_STORE_PASSWORD).toBe(f.credentials[2]);
    expect(process.env.UXBUILDER_ANDROID_KEYSTORE).toBeUndefined();
    expect(process.env.UXBUILDER_ANDROID_KEY_ALIAS).toBeUndefined();
  });
  it.each(['convertShrunkResourcesToBinaryRelease', 'optimizeReleaseResources'] as const)('requires real shrinking evidence rather than generic optimization: %s', resourceTask => {
    const f = releaseFixture();
    const build = () => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release' }, f.registry,
    releaseRunner('example.release', [], { resourceTask }));
    if (resourceTask === 'convertShrunkResourcesToBinaryRelease') {
      expect(build()).toMatchObject({ passed: true, r8Executed: true, resourceShrinkingEnabled: true, validationPassed: true });
    } else {
      expect(build).toThrow('Release R8/resource shrinking execution evidence is missing');
    }
  });
  it.each([false, true])('builds, aligns, signs and validates a Release APK (business=%s)', business => {
    const f = releaseFixture(business), seen: SeenReleaseCall[] = [];
    const result = buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release', business: f.business }, f.registry,
    releaseRunner(business ? 'example.business' : 'example.release', seen));
    expect(result).toMatchObject({ passed: true, buildType: 'release', buildKind: business ? 'business' : 'sample', task: ':app:assembleRelease',
      offline: true, r8Enabled: true, r8Executed: true, resourceShrinkingEnabled: true, validationPassed: true, zipIntegrityVerified: true,
      zipalignVerified: true, signingVerified: true, signingCertificateSha256: certificate, manifestVerified: true, versionCode: 123, versionName: '1.2.3' });
    expect(result.apkPath).toBe(join(result.workspace, 'artifacts/app-release.apk'));
    expect(result.apk).toBe(result.apkPath);
    expect(result.packagedAbis).toEqual(['arm64-v8a']);
    expect(result.dexFiles).toEqual(['classes.dex']);
    const assemble = seen.find(call => call.args.includes(':app:assembleRelease'))!;
    expect(assemble.args).toContain('--offline');
    expect(seen.some(call => call.args.includes(':app:assembleDebug'))).toBe(false);
    const signIndex = seen.findIndex(call => call.args.includes('sign'));
    expect(seen[signIndex - 1]!.args).toContain('-P');
    expect(seen[signIndex]!.args).toContain('env:UXBUILDER_ANDROID_STORE_PASSWORD');
    expect(seen[signIndex]!.args).toContain('env:UXBUILDER_ANDROID_KEY_PASSWORD');
    for (const call of seen) for (const name of SIGNING_ENV) expect(call.env[name]).toBe(call.args.includes('sign') ? process.env[name] : undefined);
    expect(seen.flatMap(call => call.args).join(' ')).not.toContain(f.credentials[2]);
    const script = readFileSync(join(result.project, 'app/build.gradle'), 'utf8');
    expect(script).toContain('signingConfig null'); expect(script).toContain('debuggable false');
    for (const password of f.credentials.slice(2)) {
      expect(script).not.toContain(password);
      expect(JSON.stringify(result)).not.toContain(password);
    }
  });
  it('rejects missing signing variables and invalid build types before executing any process', () => {
    const f = fixture(), seen: string[] = [];
    for (const name of SIGNING_ENV) vi.stubEnv(name, '');
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace, buildType: 'release' }, f.registry, runner({}, seen))).toThrow('Release signing requires');
    expect(seen).toEqual([]); expect(readdirSync(f.workspace)).toEqual([]);
    const args = ['gradle', 'build', '--sdk-version', '4.87', '--android-sdk', '/android', '--java-home', '/jdk', '--workspace', '/work'];
    expect(runCli([...args, '--build-type', 'production'], '0.1')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Invalid --build-type') });
    expect(runCli([...args, '--store-password', 'must-not-echo'], '0.1').stderr).not.toContain('must-not-echo');
    expect(runCli([...args, '--build-type', 'release'], '0.1').stderr).toContain('Release signing requires');
    expect(runCli(['--help'], '0.1').stdout).toContain('--build-type <debug|release>');
  });
  it('validates local keystore paths and rejects empty files', () => {
    const f = releaseFixture();
    vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', 'relative.jks'); expect(() => readSigningEnvironment()).toThrow('absolute');
    vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', f.root); expect(() => readSigningEnvironment()).toThrow('local file');
    vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', f.keystore); writeFileSync(f.keystore, ''); expect(() => readSigningEnvironment()).toThrow('nonempty');
  });
  it.skipIf(process.platform === 'win32')('rejects symlinked signing material', () => {
    const f = releaseFixture(), link = join(f.root, 'linked.jks'); symlinkSync(f.keystore, link);
    vi.stubEnv('UXBUILDER_ANDROID_KEYSTORE', link); expect(() => readSigningEnvironment()).toThrow('symbolic link');
  });
  it('retains a failed final APK validation report instead of accepting a build-only success', () => {
    const f = releaseFixture(true), config = join(f.root, 'optimization.json');
    writeFileSync(config, JSON.stringify({ minify: false, abiFilters: ['x86_64'] }));
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release', business: f.business, optimizationConfig: config }, f.registry,
    releaseRunner('example.business'))).toThrow('Packaged ABI mismatch');
    const workspace = join(f.workspace, readdirSync(f.workspace)[0]!);
    const report = JSON.parse(readFileSync(join(workspace, 'reports/gradle-build-report.json'), 'utf8'));
    expect(report).toMatchObject({ passed: false, validationPassed: false, zipIntegrityVerified: true, r8Enabled: false,
      signingVerified: true, zipalignVerified: true, packagedAbis: ['arm64-v8a'], abiFilters: ['x86_64'] });
    expect(existsSync(join(workspace, 'reports/apk-validation-report.json'))).toBe(true);
  });
  it.each(['build', 'sign', 'r8'])('preserves diagnostics and refuses success when %s fails', stage => {
    const f = releaseFixture();
    expect(() => buildAndroidOffline({ sdkVersion: '4.87', androidSdk: f.android, javaHome: f.java, workspace: f.workspace,
      gradleUserHome: f.gradleHome, platform: 'win32', buildType: 'release' }, f.registry,
    releaseRunner('example.release', [], { buildFailure: stage === 'build', signFailure: stage === 'sign', omitR8: stage === 'r8' }))).toThrow();
    const workspace = join(f.workspace, readdirSync(f.workspace)[0]!);
    const report = JSON.parse(readFileSync(join(workspace, 'reports/gradle-build-report.json'), 'utf8'));
    expect(report).toMatchObject({ passed: false, buildType: 'release', task: ':app:assembleRelease', validationPassed: false, signingVerified: false });
    const logs = readdirSync(join(workspace, 'reports')).map(path => readFileSync(join(workspace, 'reports', path), 'utf8')).join('\n');
    for (const password of f.credentials.slice(2)) { expect(logs).not.toContain(password); expect(logs).not.toContain(JSON.stringify(password).slice(1, -1)); }
  });
});
