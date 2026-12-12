import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildBase, BuildFailure, buildProject, readBuildConfig } from '../builder-core/build.js';
import { ProfileRegistry } from '../builder-core/profiles.js';
import { inspectProject } from '../builder-core/project.js';
import { preflightAndroidBuild } from '../builder-core/gradle.js';
import { diagnoseEnvironment } from '../builder-core/doctor.js';
import { readOptimizationConfig } from '../builder-core/optimization.js';
import { signingRedactor } from '../builder-core/signing.js';
import { cleanup, diagnoseSession, exportSession, history, locate, reinstall } from '../builder-core/history.js';
import { auditPermissions } from '../builder-core/permissions.js';
import { planPermissions, restorePermissions } from '../builder-core/permission-edit.js';
import { baseReceipt, installBase } from '../builder-core/base-install.js';
import { DeviceSelectionError, installApp, listDevices, type AppArtifact } from '../builder-core/devices.js';

type Request = { action: string; name?: string; outputDir?: string; project?: string; applicationId?: string; buildType?: string;
  selection?: string[]; token?: string; backup?: string;
  id?: string; bytes?: number; rebuild?: boolean; serial?: string; artifact?: AppArtifact };
type Send = (message: Record<string, unknown>) => void;

export function perform(request: Request, send: Send) {
  const registry = new ProfileRegistry();
  if (request.action === 'list') {
    const { current, profiles } = registry.list();
    return { current, profiles: profiles.map(({ name, available }) => ({ name, available })) };
  }
  if (!request.name) throw new Error('请选择配置');
  const file = registry.config(request.name);
  const config = readBuildConfig(file);
  const { project, applicationId, buildType, sdkVersion, hbuilderx, javaHome, androidSdk } = config;
  if (request.action === 'describe') {
    const opt = config.optimizationConfig ? readOptimizationConfig(config.optimizationConfig) : undefined;
    const info = inspectProject(project);
    return { project, applicationId, buildType, sdkVersion, outputDir: config.outputDir, version: info.versionName, hasBase: existsSync(baseReceipt(config)),
      abi: opt?.abiFilters?.join(', ') ?? '按项目配置', minify: opt?.minify };
  }
  if (request.project !== project || request.applicationId !== applicationId || request.buildType !== buildType) {
    throw new Error('配置已变化，请刷新后重新确认包名和构建类型');
  }
  if (request.action === 'audit') return auditPermissions(config, request.id);
  if (request.action === 'planPermissions') return planPermissions(config, request.id, request.selection);
  if (request.action === 'applyPermissions' && request.token) {
    return planPermissions(config, request.id, request.selection, request.token);
  }
  if (request.action === 'restorePermissions' && request.backup) return restorePermissions(config, request.backup);
  if (request.action === 'history') return { entries: history(config) };
  if (request.id) {
    const { action, id } = request;
    if (action === 'diagnose') return diagnoseSession(config, id);
    if (action === 'exportApk') {
      if (request.outputDir !== config.outputDir) throw new Error('输出目录已变化，请刷新配置');
      return { reveal: exportSession(config, id).path };
    }
    if (action === 'apk' || action === 'report' || action === 'compileLogs' || action === 'gradleLogs') {
      return { reveal: locate(config, id, action) };
    }
    if (action === 'preview' || action === 'clean') return cleanup(config, id, action === 'clean' ? request.bytes : undefined);
  }
  if (request.action === 'devices') return { devices: listDevices(config), hasBase: existsSync(baseReceipt(config)) };
  if (request.action === 'installHistory' || request.action === 'installBase' || request.action === 'installApp') {
    if (typeof request.serial !== 'string' || !request.serial) throw new Error('请选择已授权的设备。');
    if (request.action === 'installBase') return installBase(config, request.serial);
    if (request.action === 'installHistory') {
      if (!request.id) throw new Error('请选择构建记录。');
      return reinstall(config, request.id, request.serial);
    }
    if (!request.artifact) throw new Error('请先在当前面板生成应用 APK。');
    return installApp(config, request.artifact, request.serial);
  }
  if (request.action === 'check') {
    const doctor = diagnoseEnvironment({ hbuilderx, env: { JAVA_HOME: javaHome, ANDROID_HOME: androidSdk } });
    const details: Record<string, string> = { java: javaHome, 'android-sdk': androidSdk, hbuilderx };
    for (const check of doctor.checks) send({ stage: check.name, ok: check.ok, detail: check.ok ? details[check.name] ?? check.detail : check.detail });
    if (!doctor.ready) throw new Error('请修复上方未通过的环境检查');
    const { sdk } = preflightAndroidBuild(config);
    return { summary: 'SDK ' + sdk.version + ' 已校验，Gradle ' + sdk.toolchain.gradle + ' 和缓存目录可用' };
  }
  if (request.action !== 'base' && request.action !== 'build') throw new Error('未知构建操作');
  const build = request.action === 'base' ? buildBase : buildProject;
  const report = build(file, { rebuild: request.rebuild === true, onStage: (stage, workspace) => send({ stage, workspace }) });
  return { apk: report.apkPath, delivery: report.delivery, size: report.apkSize, report: join(report.workspace, 'reports/build-report.json'),
    artifact: request.action === 'build' && report.apkPath && report.apkSha256
      ? { project, applicationId, apk: report.apkPath, apkSha256: report.apkSha256 } : undefined,
    stages: report.stages, validated: report.validationPassed, exportStatus: report.exportCache?.status,
    gradleCacheHits: report.gradleCacheHits, cacheWarning: report.cacheWarning };
}

if (process.send && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.once('message', (request: Request) => {
    const send: Send = message => process.send?.(message);
    try {
      send({ result: perform(request, send) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof BuildFailure) send({ error: signingRedactor()(error.detail), diagnosis: error.diagnosis });
      else if (error instanceof DeviceSelectionError) send({ error: '设备已断开或未授权，请刷新设备。' });
      else if (message.includes('INSTALL_FAILED_UPDATE_INCOMPATIBLE')) {
        send({ error: '设备上已有同包名但签名不同的应用。请核对签名，未卸载原应用。' });
      } else send({ error: signingRedactor()(message) });
    }
  });
}
