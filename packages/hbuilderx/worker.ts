import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBase, buildProject, readBuildConfig } from '../builder-core/build.js';
import { ProfileRegistry } from '../builder-core/profiles.js';
import { inspectProject } from '../builder-core/project.js';
import { preflightAndroidBuild } from '../builder-core/gradle.js';
import { diagnoseEnvironment } from '../builder-core/doctor.js';
import { readOptimizationConfig } from '../builder-core/optimization.js';
import { signingRedactor } from '../builder-core/signing.js';
import { cleanup, history, locate, reinstall } from '../builder-core/history.js';
import { onlineDevices } from '../builder-core/base-install.js';

type Request = { action: string; name?: string; project?: string; applicationId?: string; buildType?: string;
  id?: string; bytes?: number; device?: string };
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
    return { project, applicationId, buildType, sdkVersion, version: info.versionName,
      abi: opt?.abiFilters?.join(', ') ?? '按项目配置', minify: opt?.minify };
  }
  if (request.project !== project || request.applicationId !== applicationId || request.buildType !== buildType) {
    throw new Error('配置已变化，请刷新后重新确认包名和构建类型');
  }
  if (request.action === 'history') return { entries: history(config) };
  if (request.id) {
    const { action, id, device } = request;
    if (action === 'apk' || action === 'report' || action === 'compileLogs' || action === 'gradleLogs') {
      return { reveal: locate(config, id, action) };
    }
    if (action === 'preview' || action === 'clean') return cleanup(config, id, action === 'clean' ? request.bytes : undefined);
    if (action === 'devices') return { devices: onlineDevices(config).devices };
    if (action === 'install' && device) return reinstall(config, id, device);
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
  const report = build(file, { onStage: (stage, workspace) => send({ stage, workspace }) });
  return { apk: report.apkPath, size: report.apkSize, report: join(report.workspace, 'reports/build-report.json'),
    stages: report.stages, validated: report.validationPassed };
}

if (process.send && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.once('message', (request: Request) => {
    const send: Send = message => process.send?.(message);
    try {
      send({ result: perform(request, send) });
    } catch (error) {
      send({ error: signingRedactor()(error instanceof Error ? error.message : String(error)) });
    }
  });
}
