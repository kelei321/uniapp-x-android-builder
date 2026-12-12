import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { diagnoseFailure } from './diagnostics.js';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { debugOptimization, debugServer } from './debug-base.js';
import { recordBase } from './base-install.js';
import { loadLaunch, parseLaunch, type Launch, type LaunchImages } from './launch.js';
import { sourceModules } from './native-modules.js';
import { compileProject, recordExport } from './compiler.js';
import { buildAndroidOffline, preflightAndroidBuild } from './gradle.js';
import { findAndroidTools } from './apk-validation.js';
import { asObject, readObject } from './jsonc.js';
import { readOptimizationConfig } from './optimization.js';
import { inspectProject } from './project.js';
import { SdkRegistry } from './sdk/registry.js';
import { readSigningEnvironment, signingRedactor } from './signing.js';

export type BuildConfig = {
  outputDir?: string;
  launch?: Launch;
  project: string; hbuilderx: string; androidSdk: string; javaHome: string; workspace: string;
  sdkVersion: string; applicationId: string; buildType: 'debug' | 'release';
  gradleUserHome?: string; optimizationConfig?: string; signing?: { keystore: string; keyAlias: string };
};

/** Paths in a local JSONC profile are relative to the profile, never to a previous build. */
export function readBuildConfig(file: string): BuildConfig {
  const path = resolve(file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > 1024 * 1024) throw new Error('Build config must be a nonempty local file of at most 1 MiB');
  let raw;
  try { raw = readObject(path); }
  catch { throw new Error('Invalid build config JSONC object'); }
  return parseBuildConfig(raw, dirname(path));
}

export function parseBuildConfig(raw: Record<string, unknown>, directory: string): BuildConfig {
  const fields = ['project', 'hbuilderx', 'androidSdk', 'javaHome', 'workspace', 'outputDir', 'sdkVersion', 'applicationId', 'buildType', 'gradleUserHome', 'optimizationConfig', 'signing', 'launch'];
  for (const key of Object.keys(raw)) if (!fields.includes(key)) throw new Error('Unsupported build config field: ' + key);
  function string(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value)) throw new Error('Invalid build config ' + label);
    return value;
  }
  const localPath = (value: unknown, label: string) => resolve(directory, string(value, label));
  const buildType = raw.buildType ?? 'debug';
  if (buildType !== 'debug' && buildType !== 'release') throw new Error('Invalid build config buildType; expected debug or release');
  if (raw.sdkVersion !== '4.87') throw new Error('Build config sdkVersion must be 4.87');
  const applicationId = string(raw.applicationId, 'applicationId');
  if (!/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/.test(applicationId)) throw new Error('Invalid build config applicationId');
  let signing: BuildConfig['signing'];
  if (raw.signing !== undefined) {
    const value = asObject(raw.signing, 'signing');
    for (const key of Object.keys(value)) if (!['keystore', 'keyAlias'].includes(key)) throw new Error('Unsupported signing config field: ' + key);
    signing = { keystore: localPath(value.keystore, 'signing.keystore'), keyAlias: string(value.keyAlias, 'signing.keyAlias') };
  }
  return {
    project: localPath(raw.project, 'project'), hbuilderx: localPath(raw.hbuilderx, 'hbuilderx'),
    androidSdk: localPath(raw.androidSdk, 'androidSdk'), javaHome: localPath(raw.javaHome, 'javaHome'),
    workspace: localPath(raw.workspace, 'workspace'), sdkVersion: raw.sdkVersion, applicationId, buildType,
    ...(raw.outputDir !== undefined ? { outputDir: localPath(raw.outputDir, 'outputDir') } : {}),
    ...(raw.gradleUserHome !== undefined ? { gradleUserHome: localPath(raw.gradleUserHome, 'gradleUserHome') } : {}),
    ...(raw.optimizationConfig !== undefined ? { optimizationConfig: localPath(raw.optimizationConfig, 'optimizationConfig') } : {}),
    ...(signing ? { signing } : {}),
    ...(raw.launch !== undefined ? { launch: parseLaunch(raw.launch, directory) } : {}),
  };
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

type BuildReport = {
  debugBase?: boolean; passed: boolean; buildKind: 'business'; buildType: 'debug' | 'release'; workspace: string;
  stages: { name: string; passed: boolean; durationMs: number }[];
  applicationId: string; versionCode?: number; versionName?: string;
  compileReport?: string; gradleReport?: string; businessAssemblyReport?: string; apkValidationReport?: string;
  apkPath?: string; apkSize?: number; apkSha256?: string; mappingPath?: string;
  validationPassed: boolean; businessVerified: false; failedStage?: string; failure?: string;
  exportCache?: ReturnType<typeof compileProject>['cache'];
  gradleCacheHits?: number;
  cacheWarning?: string;
  delivery?: { path: string } | { error: string };
  diagnosis?: ReturnType<typeof diagnoseFailure>;
};

export class BuildFailure extends Error {
  constructor(readonly diagnosis: ReturnType<typeof diagnoseFailure>, readonly detail: string) {
    super(diagnosis.title + ' · ' + diagnosis.source + '\n' + diagnosis.advice + '\n' + detail);
  }
}

type BuildServices = Partial<{
  rebuild: boolean;
  onStage: (name: string, workspace: string) => void;
  compile: typeof compileProject;
  build: typeof buildAndroidOffline;
  preflight: typeof preflightAndroidBuild;
}>;

export function buildProject(configFile: string, services: BuildServices = {}): BuildReport {
  return runBuild(readBuildConfig(configFile), services, false);
}

export function buildBase(configFile: string, services: BuildServices = {}) {
  const config = readBuildConfig(configFile);
  return runBuild({ ...config, buildType: 'debug', signing: undefined }, services, true);
}

export function buildWorkspace(config: BuildConfig, sdkRoot: string) {
  return isolatedDirectory(config, sdkRoot, 'workspace');
}

function isolatedDirectory(config: BuildConfig, sdkRoot: string, key: 'workspace' | 'outputDir') {
  const output = key === 'outputDir';
  const directory = config[key];
  if (!directory) throw new Error('请先在配置中设置 APK 输出目录');
  // Check the destination before creating anything, including aliases through existing parents.
  const root = join(realpathSync(dirname(directory)), basename(directory));
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(output ? 'APK 输出目录不能是文件或链接' : 'Unsafe build workspace');
  const forbidden = [config.project, config.hbuilderx, config.androidSdk, config.javaHome, sdkRoot,
    config.gradleUserHome ?? process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle')];
  if (output) forbidden.push(config.workspace);
  for (const path of forbidden) {
    const actual = existsSync(path) ? realpathSync(path) : resolve(path);
    if (within(actual, root) || within(root, actual)) throw new Error(output
      ? 'APK 输出目录须与构建目录、项目和工具链分开' : 'Build workspace must be separate from project, SDK and toolchain');
  }
  return root;
}

export function outputDirectory(config: BuildConfig) {
  return isolatedDirectory(config, new SdkRegistry().root, 'outputDir');
}

export function deliverApk(config: BuildConfig, apk: {
  workspace: string; buildType: BuildConfig['buildType']; debugBase?: boolean;
  apkPath?: string; apkSha256?: string; versionName?: string; versionCode?: number;
}) {
  const dir = outputDirectory(config);
  if (!apk.apkPath || !apk.apkSha256 || !apk.versionName || !Number.isSafeInteger(apk.versionCode)) {
    throw new Error('构建产物缺失或不完整，无法导出');
  }
  const version = apk.versionName.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 64);
  const kind = apk.debugBase ? 'base' : apk.buildType;
  const name = [config.applicationId, version, apk.versionCode, kind, basename(apk.workspace)].join('-') + '.apk';
  const path = join(dir, name);
  // Write the exact bytes checked against the original build, even if the source changes later.
  const bytes = readFileSync(apk.apkPath);
  if (createHash('sha256').update(bytes).digest('hex') !== apk.apkSha256) {
    throw new Error('APK 与构建报告不符，已取消导出');
  }
  mkdirSync(dir, { recursive: true });
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('同名文件已存在，未覆盖：' + path);
    throw error;
  }
  try {
    writeFileSync(fd, bytes);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
  return { path };
}

function runBuild(config: BuildConfig, services: BuildServices, debugBase: boolean): BuildReport {
  const registry = new SdkRegistry();
  const redact = signingRedactor();
  const root = buildWorkspace(config, registry.root);
  mkdirSync(root, { recursive: true });
  const workspace = mkdtempSync(join(root, debugBase ? 'p10-' : 'p9-'));
  const reports = join(workspace, 'reports'), artifacts = join(workspace, 'artifacts');
  mkdirSync(reports); mkdirSync(artifacts);
  const reportPath = join(reports, 'build-report.json');
  const report: BuildReport = { ...(debugBase ? { debugBase: true } : {}), passed: false, buildKind: 'business', buildType: config.buildType, workspace,
    applicationId: config.applicationId, stages: [], validationPassed: false, businessVerified: false };
  function saveReport() {
    const json = JSON.stringify(report, (_key, value: unknown) => typeof value === 'string' ? redact(value) : value, 2);
    writeFileSync(reportPath, json);
  }
  let stage = 'preflight';
  let launch: LaunchImages | undefined;
  function step<T>(name: string, action: () => T): T {
    stage = name;
    services.onStage?.(name, workspace);
    const start = Date.now();
    try {
      const result = action();
      report.stages.push({ name, passed: true, durationMs: Date.now() - start });
      return result;
    } catch (error) {
      report.stages.push({ name, passed: false, durationMs: Date.now() - start });
      throw error;
    }
  }
  function collect(source: string, name: string): string {
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) throw new Error('Missing delivery artifact: ' + name);
    const target = join(artifacts, name);
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    return target;
  }
  try {
    step('preflight', () => {
      inspectProject(config.project);
      if (config.launch) launch = loadLaunch(config.launch);
      for (const name of ['cli.exe', 'HBuilderX.exe', 'plugins']) {
        const stat = lstatSync(join(config.hbuilderx, name));
        if (stat.isSymbolicLink() || (name === 'plugins' ? !stat.isDirectory() : !stat.isFile() || !stat.size)) throw new Error('Invalid HBuilderX installation');
      }
      const profile = config.optimizationConfig ? readOptimizationConfig(config.optimizationConfig) : undefined;
      if (debugBase) debugOptimization(profile);
      if (config.buildType === 'release') {
        const signing = readSigningEnvironment(process.env, config.signing);
        if ([root, registry.root].some(path => within(path, signing.keystore))) throw new Error('Signing keystore must be outside workspaces and SDK');
        const tools = findAndroidTools(config.androidSdk);
        if (!tools.aapt2 || !tools.zipalign || !tools.apksignerJar) throw new Error('Release requires installed aapt2, zipalign and apksigner.jar');
      }
      const environment = (services.preflight ?? preflightAndroidBuild)(config, registry);
      if (debugBase) {
        const tools = findAndroidTools(config.androidSdk);
        if (!tools.aapt2 || !tools.zipalign || !tools.apksignerJar) throw new Error('Custom base requires aapt2, zipalign and apksigner.jar');
        if (!lstatSync(join(environment.sdkRoot, 'SDK/libs', debugServer)).isFile()) throw new Error('Missing debug server');
      }
    });
    const compileRoot = join(workspace, 'compile');
    mkdirSync(compileRoot);
    const compiled = step('compile', () => {
      const result = (services.compile ?? compileProject)({ project: config.project, hbuilderx: config.hbuilderx,
        workspace: compileRoot, cacheRoot: root, rebuild: services.rebuild });
      const copy = resolve(result.output, '../../..');
      if (!result.passed || !within(compileRoot, result.workspace) || !within(result.workspace, copy) ||
          result.output !== join(copy, 'unpackage/resources/app-android')) throw new Error('Compiler did not return this run\'s isolated Android output');
      return result;
    });
    report.compileReport = join(compiled.workspace, 'reports/acceptance-report.json');
    report.exportCache = compiled.cache;
    const iconRoot = resolve(compiled.output, '../../..');
    report.versionCode = compiled.artifacts.versionCode; report.versionName = compiled.artifacts.versionName;
    const gradleRoot = join(workspace, 'gradle');
    mkdirSync(gradleRoot);
    const built = step('gradle', () => (services.build ?? buildAndroidOffline)({
      debugBase, rebuild: services.rebuild, sdkVersion: config.sdkVersion, androidSdk: config.androidSdk, javaHome: config.javaHome, workspace: gradleRoot,
      gradleUserHome: config.gradleUserHome, buildType: config.buildType, optimizationConfig: config.optimizationConfig, signing: config.signing,
      business: { output: compiled.output, applicationId: config.applicationId, iconRoot, launch,
        sourceModules: sourceModules(iconRoot, compiled.artifacts.appId) },
    }, registry));
    report.gradleReport = join(built.workspace, 'reports/gradle-build-report.json');
    report.gradleCacheHits = built.taskCache?.restored.length;
    step('artifacts', () => {
      if (!built.passed || built.buildKind !== 'business' || built.buildType !== config.buildType || built.applicationId !== config.applicationId ||
          built.versionCode !== report.versionCode || built.versionName !== report.versionName || !within(gradleRoot, built.workspace) ||
          !within(built.workspace, built.project) || !within(built.workspace, built.apkPath) || (debugBase && (!built.debugBase || !built.baseOptimization)) ||
          ((debugBase || config.buildType === 'release') && !built.validationPassed)) {
        throw new Error('Build identity, workspace or APK validation mismatch');
      }
      report.apkPath = collect(built.apkPath, debugBase ? 'android_debug.apk' : 'app-' + config.buildType + '.apk');
      report.apkSize = built.apkSize; report.apkSha256 = built.apkSha256; report.validationPassed = built.validationPassed;
      report.compileReport = collect(report.compileReport!, 'compile-report.json');
      report.gradleReport = collect(report.gradleReport!, 'gradle-build-report.json');
      report.businessAssemblyReport = collect(built.businessAssemblyReport!, 'business-report.json');
      if (debugBase || config.buildType === 'release') report.apkValidationReport = collect(join(built.workspace, 'reports/apk-validation-report.json'), 'apk-validation-report.json');
      if (config.buildType === 'release' && built.r8Enabled) report.mappingPath = collect(join(built.project, 'app/build/outputs/mapping/release/mapping.txt'), 'mapping.txt');
    });
    if (debugBase) step('register-base', () => recordBase(config, workspace, iconRoot, report.apkSha256!, built.baseOptimization!, launch));
    report.passed = true;
    if (config.outputDir) {
      try {
        report.delivery = deliverApk(config, report);
      } catch (error) {
        report.delivery = { error: redact(error instanceof Error ? error.message : String(error)) };
      }
    }
    saveReport();
    try {
      recordExport(workspace, compiled);
    } catch {
      report.cacheWarning = 'Unable to update local Android export cache index';
      saveReport();
    }
    return report;
  } catch (error) {
    report.failedStage = stage;
    report.failure = redact(error instanceof Error ? error.message : String(error));
    const diagnosis = diagnoseFailure(workspace, stage, report.failure);
    report.diagnosis = diagnosis;
    saveReport();
    throw new BuildFailure(diagnosis, report.failure + '; pipeline report: ' + reportPath);
  }
}
