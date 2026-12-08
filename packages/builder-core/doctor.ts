import { accessSync, constants, statSync, readdirSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve, isAbsolute, relative, sep } from 'node:path';

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  hbuilderx?: string;
}

function exists(path: string, directory = false, executable = true): boolean {
  try {
    const stat = statSync(path);
    if (directory) return stat.isDirectory();
    if (!stat.isFile()) return false;
    accessSync(path, executable ? constants.X_OK : constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

// Only inventory files; do not execute programs during discovery.
function children(path: string): string[] {
  try { return readdirSync(path).sort(); } catch { return []; }
}

function outsideWorkingDirectory(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    const rel = relative(realpathSync(process.cwd()), realpathSync(path));
    return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  } catch { return false; }
}

export function diagnoseEnvironment(options: DoctorOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const version = options.nodeVersion ?? process.versions.node;
  const windows = platform === 'win32';
  const pathEntries = (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute);
  const executable = (name: string) => name + (windows ? '.exe' : '');
  const locate = (name: string) => pathEntries.map(path => join(path, executable(name))).find(path => exists(path) && outsideWorkingDirectory(path)) ?? null;
  const javaHome = env.JAVA_HOME && isAbsolute(env.JAVA_HOME) ? env.JAVA_HOME : null;
  const java = env.JAVA_HOME ? (javaHome ? join(javaHome, 'bin', executable('java')) : null) : locate('java');
  const javac = env.JAVA_HOME ? (javaHome ? join(javaHome, 'bin', executable('javac')) : null) : locate('javac');
  const javaPresent = java !== null && exists(java) && outsideWorkingDirectory(java);
  const javacPresent = javac !== null && exists(javac) && outsideWorkingDirectory(javac);
  // JDK version and executable authenticity are not verified by this inventory.
  const javaVersion = null;
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? null;
  const sdkConflict = Boolean(env.ANDROID_HOME && env.ANDROID_SDK_ROOT && resolve(env.ANDROID_HOME) !== resolve(env.ANDROID_SDK_ROOT));
  const sdkPresent = sdk !== null && isAbsolute(sdk) && exists(sdk, true);
  const platforms = sdkPresent && sdk !== null && children(join(sdk, 'platforms')).some(name => /^android-\d+$/.test(name) && exists(join(sdk, 'platforms', name, 'android.jar'), false, false));
  const buildTools = sdkPresent && sdk !== null && children(join(sdk, 'build-tools')).some(name => exists(join(sdk, 'build-tools', name, executable('aapt2'))) && exists(join(sdk, 'build-tools', name, windows ? 'apksigner.bat' : 'apksigner'), false, false));
  const hxRoot = options.hbuilderx ?? env.HBUILDERX_HOME;
  const hxLayouts = hxRoot && isAbsolute(hxRoot) ? [
    { cli: join(hxRoot, executable('cli')), app: join(hxRoot, executable('HBuilderX')), plugins: join(hxRoot, 'plugins') },
    { cli: join(hxRoot, 'Contents', 'MacOS', 'cli'), app: join(hxRoot, 'Contents', 'MacOS', 'HBuilderX'), plugins: join(hxRoot, 'Contents', 'HBuilderX', 'plugins') },
    { cli: join(hxRoot, 'Contents', 'HBuilderX', 'cli'), app: join(hxRoot, 'Contents', 'MacOS', 'HBuilderX'), plugins: join(hxRoot, 'Contents', 'HBuilderX', 'plugins') },
  ] : [];
  const hx = hxLayouts.find(layout => exists(layout.cli))?.cli ?? null;
  // A recognizable installation layout is evidence of presence, not authenticity or version.
  const hxInstallation = hxLayouts.find(layout => exists(layout.cli) && exists(layout.app) && exists(layout.plugins, true));
  const hxConfirmed = Boolean(hxInstallation);
  const [major, minor] = version.split('.').map(Number);
  const nodeOk = major === 22 && (minor ?? 0) >= 12;
  const checks = [
    { name: 'node', ok: nodeOk, detail: version },
    { name: 'java', ok: javaPresent && javacPresent, detail: javaPresent && javacPresent ? 'JDK executables present; version not verified' : 'JDK/java or javac unavailable (absolute paths outside working directory required)' },
    { name: 'android-sdk', ok: sdkPresent && platforms && buildTools && !sdkConflict, detail: sdkConflict ? 'ANDROID_HOME and ANDROID_SDK_ROOT disagree' : sdkPresent && platforms && buildTools ? sdk : 'Set absolute Android SDK path with android.jar, aapt2 and apksigner' },
    { name: 'hbuilderx', ok: hxConfirmed, detail: hxConfirmed ? hxInstallation?.cli ?? null : 'HBuilderX installation layout not found; configure absolute installation directory' },
  ];
  return { platform, ready: checks.every(check => check.ok), checks, java: { path: java, javac, version: javaVersion }, androidSdk: { path: sdk, platforms, buildTools }, hbuilderx: { cli: hx, installationLayoutFound: hxConfirmed, version: null } };
}
