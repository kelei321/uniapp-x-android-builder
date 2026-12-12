import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildWorkspace, deliverApk, type BuildConfig } from './build.js';
import { installBase } from './base-install.js';
import { adb, installOnDevice } from './devices.js';
import { SdkRegistry } from './sdk/registry.js';
import { validateApk } from './apk-validation.js';
import { asObject, readObject } from './jsonc.js';
import { diagnoseFailure, logFolder } from './diagnostics.js';

const sessionPattern = /^p(?:9|10)-[\w-]{6}$/;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function root(config: BuildConfig) {
  const dir = stat(config.workspace);
  if (!dir) return;
  if (!dir.isDirectory()) throw new Error('无效的构建工作区');
  return realpathSync(config.workspace);
}

function sessionReport(config: BuildConfig, id: string) {
  const dir = root(config);
  if (!dir || typeof id !== 'string' || !sessionPattern.test(id)) throw new Error('无效的构建编号');
  const workspace = join(dir, id);
  const reports = join(workspace, 'reports');
  const report = join(reports, 'build-report.json');
  if (!stat(workspace)?.isDirectory() || !stat(reports)?.isDirectory()) throw new Error('无效的构建目录');
  const file = stat(report);
  if (!file?.isFile() || file.size > 1024 * 1024) throw new Error('构建报告不可用');
  const r = readObject(report);
  const base = id.startsWith('p10-');
  const { buildType, passed } = r;
  if (r.workspace !== workspace || r.applicationId !== config.applicationId || r.buildKind !== 'business' ||
      (buildType !== 'debug' && buildType !== 'release') || base !== (r.debugBase === true) ||
      (base && buildType !== 'debug') || typeof passed !== 'boolean' || !Array.isArray(r.stages)) {
    throw new Error('构建记录与配置不符');
  }
  return { workspace, report, base, file, r, buildType: buildType as BuildConfig['buildType'], passed, stages: r.stages };
}

export function diagnoseSession(config: BuildConfig, id: string) {
  const { workspace, passed, r } = sessionReport(config, id);
  if (passed) throw new Error('请选择失败的构建记录');
  const stage = typeof r.failedStage === 'string' ? r.failedStage : 'unknown';
  return { id, stage, ...diagnoseFailure(workspace, stage, typeof r.failure === 'string' ? r.failure : '') };
}

export function readSession(config: BuildConfig, id: string) {
  const { workspace, report, base, file, r, buildType, passed, stages } = sessionReport(config, id);
  const { versionName, versionCode, apkSha256, apkSize } = r;
  const durationMs = stages.reduce((sum: number, item: unknown) => {
    const { durationMs } = asObject(item, 'stage');
    if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error('无效的构建耗时');
    return sum + durationMs;
  }, 0);
  const artifacts = join(workspace, 'artifacts');
  const path = join(artifacts, base ? 'android_debug.apk' : 'app-' + buildType + '.apk');
  const size = passed && typeof apkSize === 'number' && apkSize > 0 ? apkSize : undefined;
  const apk = stat(artifacts)?.isDirectory() && stat(path);
  const available = size && path === r.apkPath && apk && apk.isFile() && apk.size === size;
  const checksum = typeof apkSha256 === 'string' && /^[a-f0-9]{64}$/.test(apkSha256) ? apkSha256 : undefined;
  return { id, workspace, report, finished: file.mtime.toISOString(), base, buildType, passed, durationMs,
    failedStage: typeof r.failedStage === 'string' ? r.failedStage : undefined,
    version: typeof versionName === 'string' ? versionName : undefined,
    code: typeof versionCode === 'number' ? versionCode : undefined,
    compileLogs: logFolder(workspace, 'compile'), gradleLogs: logFolder(workspace, 'gradle'),
    size, apkPath: available ? path : undefined, checksum, validated: r.validationPassed === true };
}

export function history(config: BuildConfig) {
  const dir = root(config);
  const entries = [];
  for (const id of dir ? readdirSync(dir) : []) {
    if (!sessionPattern.test(id)) continue;
    // A shared workspace may also contain unfinished runs or other applications.
    try { entries.push(readSession(config, id)); } catch { continue; }
  }
  return entries.sort((a, b) => b.finished.localeCompare(a.finished));
}

export function compare(config: BuildConfig, from: string, to: string) {
  const before = readSession(config, from), after = readSession(config, to);
  return { before, after, durationDeltaMs: after.durationMs - before.durationMs,
    sizeDelta: before.size && after.size ? after.size - before.size : undefined };
}

export function locate(config: BuildConfig, id: string, target: 'apk' | 'report' | 'compileLogs' | 'gradleLogs') {
  const entry = readSession(config, id);
  const file = target === 'apk' ? entry.apkPath : entry[target];
  if (!file) throw new Error('产物或日志不可用，请刷新历史');
  return file;
}

export function exportSession(config: BuildConfig, id: string) {
  const entry = readSession(config, id);
  return deliverApk(config, { workspace: entry.workspace, buildType: entry.buildType, debugBase: entry.base,
    apkPath: entry.apkPath, apkSha256: entry.checksum, versionName: entry.version, versionCode: entry.code });
}

export function reinstall(config: BuildConfig, id: string, serial?: string, run = adb, validate = validateApk) {
  const { apkPath, version, code, checksum, buildType, base } = readSession(config, id);
  if (!apkPath || !checksum || version === undefined || code === undefined) throw new Error('构建产物缺失或不完整');
  if (base) {
    return installBase(config, serial, run, validate, { id, checksum });
  }
  const result = validate({ apkPath, androidSdk: config.androidSdk, javaHome: config.javaHome,
    expected: { applicationId: config.applicationId, versionName: version, versionCode: code, buildType } });
  if (!result.validationPassed || result.apkSha256 !== checksum) throw new Error('APK 已变化或未通过校验，取消安装');
  return installOnDevice(config, apkPath, serial, run);
}

// Only the generated SDK copy is disposable. Keep logs, overlays, reports and compiler exports.
function treeSize(path: string): number {
  const file = lstatSync(path);
  if (file.isFile()) return file.size;
  if (!file.isDirectory()) throw new Error('临时目录中含有链接或特殊文件，取消清理');
  let bytes = 0;
  for (const name of readdirSync(path)) bytes += treeSize(join(path, name));
  return bytes;
}

export function cleanup(config: BuildConfig, id: string, confirmedBytes?: number) {
  buildWorkspace(config, new SdkRegistry().root);
  const { workspace } = readSession(config, id);
  let dir = join(workspace, 'gradle');
  for (const pattern of [/^p5-[\w-]{6}$/, /^p5-resources-[\w-]{6}$/, /^sdk$/]) {
    if (!stat(dir)) return { bytes: 0, removed: false };
    if (!lstatSync(dir).isDirectory()) throw new Error('临时目录异常');
    const names = readdirSync(dir).filter(name => pattern.test(name));
    if (!names.length) return { bytes: 0, removed: false };
    if (names.length !== 1) throw new Error('临时目录不唯一');
    dir = join(dir, names[0]!);
  }
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir ||
      !stat(join(dir, 'uniappxnativepackage'))?.isDirectory()) throw new Error('不是隔离的 Gradle 工程');
  const bytes = treeSize(dir);
  if (confirmedBytes === undefined) return { bytes, removed: false };
  if (!bytes || confirmedBytes !== bytes) throw new Error('目录大小已变化，请重新预览');
  rmSync(dir, { recursive: true });
  return { bytes, removed: true };
}
