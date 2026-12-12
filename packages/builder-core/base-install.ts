import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadLaunch, type LaunchImages } from './launch.js';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import type { BuildConfig } from './build.js';
import { debugOptimization } from './debug-base.js';
import { inventory } from './compiler.js';
import { validateApk } from './apk-validation.js';
import { readObject } from './jsonc.js';
import { readOptimizationConfig, type OptimizationConfig } from './optimization.js';
import { inspectProject } from './project.js';
import { adb, installOnDevice } from './devices.js';

function inputs(config: BuildConfig, root: string, optimization: OptimizationConfig, launch?: LaunchImages) {
  const files = inventory(root, 'copy', path =>
    /^(manifest\.json$|nativeResources\/android\/|uni_modules\/[^/]+\/(?:package\.json$|utssdk\/))|\.(aar|jar|so|kt|java)$/i.test(path));
  // Bind the receipt to the pixels used at preflight, not a later read of the same path.
  const digest = (data?: Buffer) => data && createHash('sha256').update(data).digest('hex');
  const artwork = launch && { icon: digest(launch.icon?.data), background: launch.background,
    logo: launch.logo !== launch.icon ? digest(launch.logo?.data) : undefined };
  return { project: realpathSync(config.project), applicationId: config.applicationId, optimization, files, artwork };
}

export function baseReceipt(config: BuildConfig) {
  return join(config.workspace, 'base-' + config.applicationId + '.json');
}

export function recordBase(config: BuildConfig, workspace: string, copy: string, apkSha256: string, optimization: OptimizationConfig, launch?: LaunchImages) {
  const path = join(workspace, 'base.json');
  writeFileSync(path, JSON.stringify({ session: basename(workspace), apkSha256, inputs: inputs(config, copy, optimization, launch) }, null, 2), { flag: 'wx' });
  renameSync(path, baseReceipt(config));
}

export function installBase(config: BuildConfig, serial?: string, run = adb, validate = validateApk,
  selected?: { id: string; checksum: string }) {
  const source = inspectProject(config.project);
  const record = readObject(baseReceipt(config));
  if (selected && (record.session !== selected.id || record.apkSha256 !== selected.checksum)) {
    throw new Error('只能安装当前登记的调试基座');
  }
  const optimization = debugOptimization(config.optimizationConfig ? readOptimizationConfig(config.optimizationConfig) : undefined);
  if (typeof record.session !== 'string' || !/^p10-[\w-]{6}$/.test(record.session) ||
      JSON.stringify(record.inputs) !== JSON.stringify(inputs(config, source.root, optimization, config.launch && loadLaunch(config.launch)))) {
    throw new Error('Project or native dependencies changed; run base build again');
  }
  const artifacts = join(config.workspace, record.session, 'artifacts');
  const apkPath = join(artifacts, 'android_debug.apk');
  const result = validate({ apkPath, androidSdk: config.androidSdk, javaHome: config.javaHome,
    expected: { applicationId: config.applicationId, versionCode: source.versionCode, versionName: source.versionName, buildType: 'debug', debugBase: true } });
  if (!result.validationPassed || result.apkSha256 !== record.apkSha256) throw new Error('Invalid or replaced custom base; run base build again');
  return installOnDevice(config, apkPath, serial, run);
}
