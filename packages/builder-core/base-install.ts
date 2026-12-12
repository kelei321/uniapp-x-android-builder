import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { lstatSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import type { BuildConfig } from './build.js';
import { debugOptimization } from './debug-base.js';
import { inventory } from './compiler.js';
import { validateApk } from './apk-validation.js';
import { readObject } from './jsonc.js';
import { readOptimizationConfig, type OptimizationConfig } from './optimization.js';
import { inspectProject } from './project.js';
import { withoutSigningEnvironment } from './signing.js';

function inputs(config: BuildConfig, root: string, optimization: OptimizationConfig) {
  const files = inventory(root, 'copy', path =>
    /^(manifest\.json$|nativeResources\/android\/|uni_modules\/[^/]+\/(?:package\.json$|utssdk\/))|\.(aar|jar|so|kt|java)$/i.test(path));
  return { project: realpathSync(config.project), applicationId: config.applicationId, optimization, files };
}

function receipt(config: BuildConfig) {
  return join(config.workspace, 'base-' + config.applicationId + '.json');
}

export function recordBase(config: BuildConfig, workspace: string, copy: string, apkSha256: string, optimization: OptimizationConfig) {
  const path = join(workspace, 'base.json');
  writeFileSync(path, JSON.stringify({ session: basename(workspace), apkSha256, inputs: inputs(config, copy, optimization) }, null, 2), { flag: 'wx' });
  renameSync(path, receipt(config));
}

export function adb(executable: string, args: string[]) {
  return execFileSync(executable, args, { encoding: 'utf8', windowsHide: true, timeout: 120_000, env: withoutSigningEnvironment(process.env) });
}

export function installBase(config: BuildConfig, serial?: string, run = adb, validate = validateApk,
  selected?: { id: string; checksum: string }) {
  const source = inspectProject(config.project);
  const record = readObject(receipt(config));
  if (selected && (record.session !== selected.id || record.apkSha256 !== selected.checksum)) {
    throw new Error('只能安装当前登记的调试基座');
  }
  const optimization = debugOptimization(config.optimizationConfig ? readOptimizationConfig(config.optimizationConfig) : undefined);
  if (typeof record.session !== 'string' || !/^p10-[\w-]{6}$/.test(record.session) ||
      JSON.stringify(record.inputs) !== JSON.stringify(inputs(config, source.root, optimization))) {
    throw new Error('Project or native dependencies changed; run base build again');
  }
  const artifacts = join(config.workspace, record.session, 'artifacts');
  const apkPath = join(artifacts, 'android_debug.apk');
  const result = validate({ apkPath, androidSdk: config.androidSdk, javaHome: config.javaHome,
    expected: { applicationId: config.applicationId, versionCode: source.versionCode, versionName: source.versionName, buildType: 'debug', debugBase: true } });
  if (!result.validationPassed || result.apkSha256 !== record.apkSha256) throw new Error('Invalid or replaced custom base; run base build again');
  return installOnDevice(config, apkPath, serial, run);
}

export function onlineDevices(config: BuildConfig, run = adb) {
  const executable = join(config.androidSdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  if (!lstatSync(executable).isFile()) throw new Error('Expected Android SDK platform-tools adb');
  const devices = [...run(executable, ['devices']).matchAll(/^(\S+)\s+device[ \t]*\r?$/gm)].map(match => match[1]!);
  return { executable, devices };
}

export function installOnDevice(config: BuildConfig, apkPath: string, serial?: string, run = adb) {
  const { executable, devices } = onlineDevices(config, run);
  const device = serial ?? (devices.length === 1 ? devices[0] : undefined);
  if (!device || !devices.includes(device)) throw new Error('Select one connected, authorized ADB device with --device <serial>');
  const output = run(executable, ['-s', device, 'install', '-r', apkPath]);
  if (!/^Success\s*$/m.test(output)) throw new Error('ADB install failed: ' + output.trim());
  return { installed: true, device, apkPath, applicationId: config.applicationId };
}
