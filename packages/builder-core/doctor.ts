import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  hbuilderx?: string;
}

function exists(path: string, directory = false): boolean {
  try {
    const stat = statSync(path);
    if (directory) return stat.isDirectory();
    if (!stat.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function diagnoseEnvironment(options: DoctorOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const version = options.nodeVersion ?? process.versions.node;
  const windows = platform === 'win32';
  const pathEntries = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  const executable = (name: string) => name + (windows ? '.exe' : '');
  const locate = (name: string) => pathEntries.map(path => join(path, executable(name))).find(path => exists(path)) ?? null;
  const javaHome = env.JAVA_HOME ? resolve(env.JAVA_HOME) : null;
  const java = javaHome ? join(javaHome, 'bin', executable('java')) : locate('java');
  const javac = javaHome ? join(javaHome, 'bin', executable('javac')) : locate('javac');
  const javaPresent = java !== null && exists(java);
  const javacPresent = javac !== null && exists(javac);
  // Never invoke commands discovered in a project directory or via a shell.
  const javaResult = javaPresent && java ? spawnSync(java, ['-version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env }) : null;
  const javaVersion = javaResult?.status === 0 ? (javaResult.stderr || javaResult.stdout).split(/\r?\n/)[0] ?? null : null;
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? null;
  const sdkConflict = Boolean(env.ANDROID_HOME && env.ANDROID_SDK_ROOT && resolve(env.ANDROID_HOME) !== resolve(env.ANDROID_SDK_ROOT));
  const sdkPresent = sdk !== null && exists(sdk, true);
  const platforms = sdkPresent && sdk !== null && exists(join(sdk, 'platforms'), true);
  const buildTools = sdkPresent && sdk !== null && exists(join(sdk, 'build-tools'), true);
  const hxRoot = options.hbuilderx ?? env.HBUILDERX_HOME;
  const hxCandidates = hxRoot ? [
    join(hxRoot, executable('cli')),
    join(hxRoot, 'Contents', 'MacOS', 'cli'),
    join(hxRoot, 'Contents', 'HBuilderX', 'cli'),
  ] : [];
  const hx = hxRoot ? hxCandidates.find(path => exists(path)) ?? null : locate('cli');
  // A generic PATH cli is not evidence of HBuilderX identity.
  const hxConfirmed = Boolean(hxRoot && hx);
  const [major, minor] = version.split('.').map(Number);
  const nodeOk = major === 22 && (minor ?? 0) >= 12;
  const checks = [
    { name: 'node', ok: nodeOk, detail: version },
    { name: 'java', ok: javaPresent && javacPresent && javaVersion !== null, detail: javaVersion ?? 'JDK/java or javac unavailable' },
    { name: 'android-sdk', ok: sdkPresent && platforms && buildTools && !sdkConflict, detail: sdkConflict ? 'ANDROID_HOME and ANDROID_SDK_ROOT disagree' : sdk ?? 'Set ANDROID_HOME or ANDROID_SDK_ROOT' },
    { name: 'hbuilderx', ok: hxConfirmed, detail: hxConfirmed ? hx : 'Set HBUILDERX_HOME or --hbuilderx to the installation directory' },
  ];
  return { platform, ready: checks.every(check => check.ok), checks, java: { path: java, javac, version: javaVersion }, androidSdk: { path: sdk, platforms, buildTools }, hbuilderx: { cli: hxConfirmed ? hx : null, version: null } };
}
