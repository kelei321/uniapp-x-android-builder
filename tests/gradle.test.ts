import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAndroidOffline, createWindowsBatchInvocation } from '../packages/builder-core/gradle.js';
import type { GradleRunner } from '../packages/builder-core/gradle.js';
import type { SdkRegistry } from '../packages/builder-core/sdk/registry.js';
import { runCli } from '../packages/cli/commands.js';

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
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('Android Gradle offline adapter', () => {
  it('preserves Windows cmd.exe quoting for Gradle batch paths and offline arguments', () => {
    const gradle = String.raw`C:\Users\kelei\.gradle\wrapper\dists\gradle-8.14.3-bin\hash\gradle-8.14.3\bin\gradle.bat`;
    const cwd = String.raw`D:\Project\workspace with spaces`;
    const env = { ComSpec: String.raw`C:\Windows\System32\cmd.exe` };
    const version = createWindowsBatchInvocation(gradle, ['--version'], cwd, env, 30_000);

    expect(version.executable).toBe(env.ComSpec);
    expect(version.args).toEqual(['/d', '/s', '/c', `""${gradle}" "--version""`]);
    expect(version.args[3]).not.toContain('\\\\\"');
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
