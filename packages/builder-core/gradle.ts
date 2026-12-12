import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SdkRegistry } from './sdk/registry.js';
import { configureDebugBase, debugOptimization, debugServer, verifyDebugMapping } from './debug-base.js';
import { assembleBusinessProject } from './business.js';
import { configureShrinking, readOptimizationConfig } from './optimization.js';
import { emptyApkValidation, findAndroidTools, validateApk } from './apk-validation.js';
import type { ApkIdentity } from './apk-validation.js';
import type { LaunchImages } from './launch.js';
import { readSigningEnvironment, SIGNING_ENV, signingRedactor, withoutSigningEnvironment } from './signing.js';

type SdkVerifier = Pick<SdkRegistry, 'verify'>;
export type GradleProcessResult = { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error };
export type GradleRunner = (executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number, platform: NodeJS.Platform) => GradleProcessResult;
type GradleOptions = {
  sdkVersion: string;
  androidSdk: string;
  javaHome: string;
  workspace: string;
  gradleUserHome?: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  debugBase?: boolean;
  rebuild?: boolean;
  business?: { output: string; applicationId: string; iconRoot: string; sourceModules?: Record<string, unknown>;
    launch?: LaunchImages };
  optimizationConfig?: string;
  buildType?: 'debug' | 'release';
  signing?: { keystore: string; keyAlias: string };
};

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function requireDirectory(path: string, label: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Error('Missing or invalid ' + label + ': ' + path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe ' + label + ' directory: ' + path);
  return realpathSync(path);
}

function requireFile(path: string, label: string): void {
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Missing or invalid ' + label + ': ' + path);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error('Missing or invalid ' + label + ': ' + path);
  accessSync(path, constants.R_OK);
}

function decode(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gbk', { fatal: true }).decode(bytes); }
}

function copyTree(source: string, destination: string): void {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error('SDK contains a symbolic link: ' + source);
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source).sort()) copyTree(join(source, name), join(destination, name));
  } else if (stat.isFile()) {
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
  } else throw new Error('Unsupported SDK filesystem entry: ' + source);
}

function findGradle(userHome: string, version: string, platform: NodeJS.Platform): { home: string; executable: string } {
  const root = join(userHome, 'wrapper', 'dists', 'gradle-' + version + '-bin');
  if (!existsSync(root)) throw new Error('GRADLE_DISTRIBUTION_NOT_CACHED: Gradle ' + version + ' is not installed in the Gradle wrapper cache');
  requireDirectory(root, 'Gradle distribution cache');
  const executableName = platform === 'win32' ? 'gradle.bat' : 'gradle';
  const pending: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
  while (pending.length) {
    const current = pending.shift()!;
    for (const name of readdirSync(current.path).sort()) {
      const path = join(current.path, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error('Gradle cache contains a symbolic link: ' + path);
      if (!stat.isDirectory()) continue;
      if (name === 'gradle-' + version) {
        const executable = join(path, 'bin', executableName);
        try {
          requireFile(executable, 'Gradle executable');
          if (platform !== 'win32') accessSync(executable, constants.X_OK);
          return { home: realpathSync(path), executable };
        }
        catch { /* Continue looking for a complete cached distribution. */ }
      }
      if (current.depth < 4) pending.push({ path, depth: current.depth + 1 });
    }
  }
  throw new Error('GRADLE_DISTRIBUTION_NOT_CACHED: complete Gradle ' + version + ' distribution not found');
}

function parseJavaMajor(text: string): { version: string; major: number } {
  const value = /version\s+"([^"]+)"/i.exec(text)?.[1] ?? /(?:openjdk|java)\s+(\d+(?:\.\d+)+)/i.exec(text)?.[1];
  if (!value) throw new Error('Unable to determine JDK version');
  const major = Number(value.startsWith('1.') ? value.split('.')[1] : value.split('.')[0]);
  if (!Number.isInteger(major) || major < 17) throw new Error('JDK 17 or newer is required; found ' + value);
  return { version: value, major };
}

function workspaceRoot(requested: string, forbidden: string[]): string {
  if (!isAbsolute(requested)) throw new Error('Workspace path must be absolute');
  const normalized = resolve(requested);
  const parent = realpathSync(dirname(normalized));
  const candidate = join(parent, basename(normalized));
  for (const path of forbidden) {
    if (within(path, candidate) || within(candidate, path)) throw new Error('Workspace must be separate from SDK, Android SDK, JDK and Gradle cache: ' + path);
  }
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe workspace directory: ' + candidate);
  } else mkdirSync(candidate);
  const actual = realpathSync(candidate);
  for (const path of forbidden) {
    if (within(path, actual) || within(actual, path)) throw new Error('Workspace must be separate from SDK, Android SDK, JDK and Gradle cache: ' + path);
  }
  return actual;
}

export function createWindowsBatchInvocation(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
) {
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
  const command = '"' + quote(executable) + ' ' + args.map(quote).join(' ') + '"';
  return {
    executable: env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', command],
    options: {
      cwd,
      env,
      shell: false as const,
      windowsHide: true,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer' as const,
      windowsVerbatimArguments: true as const,
    },
  };
}

const defaultRunner: GradleRunner = (executable, args, cwd, env, timeout, platform) => {
  if (platform === 'win32' && /\.bat$/i.test(executable)) {
    const invocation = createWindowsBatchInvocation(executable, args, cwd, env, timeout);
    return spawnSync(invocation.executable, invocation.args, invocation.options);
  }
  return spawnSync(executable, args, {
    cwd, env, shell: false, windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
  });
};

/** Shared file/cache preflight; does not execute Gradle, resolve dependencies or download anything. */
export function preflightAndroidBuild(options: Pick<GradleOptions, 'sdkVersion' | 'androidSdk' | 'javaHome' | 'workspace' | 'gradleUserHome' | 'platform'>, registry: SdkVerifier = new SdkRegistry()) {
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  if (![options.androidSdk, options.javaHome, options.workspace, options.gradleUserHome ?? process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle')].every(isAbsolute)) {
    throw new Error('Android SDK, JDK, workspace and Gradle user home paths must be absolute');
  }
  const sdk = registry.verify(options.sdkVersion);
  if (options.sdkVersion !== '4.87' || sdk.version !== '4.87' || sdk.buildCode !== 14196 ||
    sdk.toolchain.gradle !== '8.14.3' || sdk.toolchain.agp !== '8.12.0' || sdk.toolchain.kotlin !== '2.2.0') {
    throw new Error('Unsupported Android VDOM SDK/toolchain; expected 4.87 build 14196');
  }
  const sdkRoot = requireDirectory(sdk.root, 'registered uni-app x SDK');
  const androidSdk = requireDirectory(options.androidSdk, 'Android SDK');
  const javaHome = requireDirectory(options.javaHome, 'JDK');
  const java = join(javaHome, 'bin', windows ? 'java.exe' : 'java');
  const javac = join(javaHome, 'bin', windows ? 'javac.exe' : 'javac');
  requireFile(java, 'Java executable');
  requireFile(javac, 'JDK compiler');
  const platformDir = requireDirectory(join(androidSdk, 'platforms', 'android-' + sdk.toolchain.appCompileSdk), 'Android SDK platform');
  requireFile(join(platformDir, 'android.jar'), 'Android platform android.jar');
  const buildTools = requireDirectory(join(androidSdk, 'build-tools'), 'Android SDK build-tools');
  const buildToolName = windows ? 'aapt2.exe' : 'aapt2';
  const signerName = windows ? 'apksigner.bat' : 'apksigner';
  const buildToolVersions = readdirSync(buildTools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (!buildToolVersions.some(version => {
    const root = join(buildTools, version);
    try { requireDirectory(root, 'Android SDK build-tools version'); requireFile(join(root, buildToolName), 'aapt2'); requireFile(join(root, signerName), 'apksigner'); return true; }
    catch { return false; }
  })) throw new Error('Android SDK build-tools with aapt2 and apksigner are required');
  const gradleUserHome = requireDirectory(options.gradleUserHome ?? process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle'), 'Gradle user home');
  const dependencyCache = join(gradleUserHome, 'caches', 'modules-2', 'files-2.1');
  requireDirectory(dependencyCache, 'Gradle offline dependency cache');
  const gradle = findGradle(gradleUserHome, sdk.toolchain.gradle, platform);
  const forbidden = [sdkRoot, androidSdk, javaHome, gradleUserHome, gradle.home];
  return { sdk, sdkRoot, androidSdk, javaHome, java, gradleUserHome, gradle, forbidden, platform };
}

export function buildAndroidOffline(options: GradleOptions, registry: SdkVerifier = new SdkRegistry(), runner: GradleRunner = defaultRunner) {
  const buildType = options.buildType ?? 'debug';
  if (buildType !== 'debug' && buildType !== 'release') throw new Error('Invalid build type; expected debug or release');
  const redact = signingRedactor();
  const signing = buildType === 'release' ? readSigningEnvironment(process.env, options.signing) : undefined;
  const task = buildType === 'release' ? ':app:assembleRelease' : ':app:assembleDebug';
  const buildKind = options.business ? 'business' : 'sample';
  if (options.optimizationConfig && !options.business) throw new Error('Optimization config requires a business build');
  if (options.debugBase && (!options.business || buildType !== 'debug')) throw new Error('Custom base requires a Debug business project');
  const profile = options.optimizationConfig ? readOptimizationConfig(options.optimizationConfig) : undefined;
  const optimization = options.debugBase ? debugOptimization(profile) : profile;
  if (options.business && (!isAbsolute(options.business.output) || !isAbsolute(options.business.iconRoot) || !options.business.applicationId.trim())) {
    throw new Error('Business build requires absolute output and icon root paths and an applicationId');
  }
  const { sdk, sdkRoot, androidSdk, javaHome, java, gradleUserHome, gradle, forbidden, platform } = preflightAndroidBuild(options, registry);
  const businessInputs = options.business ? {
    output: requireDirectory(options.business.output, 'business Android output'),
    iconRoot: requireDirectory(options.business.iconRoot, 'business icon root'),
    applicationId: options.business.applicationId,
    sourceModules: options.business.sourceModules,
    launch: options.business.launch,
  } : undefined;
  if (businessInputs) {
    for (const input of [businessInputs.output, businessInputs.iconRoot]) {
      if (forbidden.some(path => within(path, input) || within(input, path))) throw new Error('Business input must be separate from SDK and toolchain: ' + input);
    }
    forbidden.push(businessInputs.output, businessInputs.iconRoot);
  }
  const root = workspaceRoot(options.workspace, forbidden);
  if (signing && [root, sdkRoot, ...(businessInputs ? [businessInputs.output, businessInputs.iconRoot] : [])].some(path => within(path, signing.keystore))) {
    throw new Error('Signing keystore must be outside build workspaces, SDK and business inputs');
  }
  const workspace = mkdtempSync(join(root, businessInputs ? 'p5-' : 'p4-'));
  const copy = join(workspace, 'sdk');
  const reports = join(workspace, 'reports');
  mkdirSync(reports);
  let project = join(copy, 'uniappxnativepackage');
  let assembly: ReturnType<typeof assembleBusinessProject> | undefined;
  let identity: ApkIdentity | undefined;
  let validation = emptyApkValidation();
  let r8Enabled = false;
  let r8Executed = false;
  const taskCache = { enabled: !!businessInputs && !options.rebuild, restored: [] as string[] };
  const commands: { name: string; exitCode: number | null; durationMs: number }[] = [];
  const env: NodeJS.ProcessEnv = withoutSigningEnvironment({
    ...process.env,
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidSdk,
    ANDROID_SDK_ROOT: androidSdk,
    GRADLE_USER_HOME: gradleUserHome,
  });
  function invoke(name: string, executable: string, args: string[], cwd: string, timeout: number, toolEnv = env): string {
    const start = Date.now();
    const result = runner(executable, args, cwd, toolEnv, timeout, platform);
    commands.push({ name, exitCode: result.status, durationMs: Date.now() - start });
    const stdout = decode(result.stdout ?? Buffer.alloc(0));
    const stderr = decode(result.stderr ?? Buffer.alloc(0));
    writeFileSync(join(reports, name + '.stdout.log'), redact(stdout));
    writeFileSync(join(reports, name + '.stderr.log'), redact(stderr));
    if (result.error) throw new Error(redact(name + ': ' + result.error.message));
    if (result.status !== 0) {
      if (/no cached version|not available for offline mode|no cached resource/i.test(stdout + stderr)) {
        throw new Error('GRADLE_OFFLINE_DEPENDENCY_MISSING: ' + name + ' failed because a dependency is not cached');
      }
      throw new Error(name + ': process exited with code ' + String(result.status));
    }
    return stdout + '\n' + stderr;
  }
  function saveFailure(error: unknown): never {
    const failure = redact(error instanceof Error ? error.message : String(error));
    writeFileSync(join(reports, 'gradle-build-report.json'), JSON.stringify({
      ...validation, passed: false, buildType, buildKind, ...identity, r8Enabled, r8Executed, resourceShrinkingEnabled: r8Enabled,
      abiFilters: assembly?.optimization?.abiFilters ?? [], ...(assembly ? { businessAssemblyReport: join(assembly.workspace, 'business-report.json') } : {}), sdkVersion: options.sdkVersion, sdkArchiveSha256: sdk.archiveSha256, workspace, project, gradleVersion: sdk.toolchain.gradle,
      androidSdk, javaHome, gradleUserHome, offline: true, task, taskCache, commands, failure,
    }, null, 2));
    throw new Error(failure + '; report: ' + join(reports, 'gradle-build-report.json'));
  }
  try {
    if (businessInputs) {
      // Assemble once, inside this build workspace. Do not copy the sample over the assembled SDK.
      assembly = assembleBusinessProject({ ...businessInputs, workspace, optimization, buildType }, registry);
      project = requireDirectory(assembly.project, 'assembled business project');
      if (!within(workspace, project) || !assembly.passed || !assembly.overlayApplied ||
          !assembly.launcherConfigured || assembly.applicationId !== businessInputs.applicationId ||
          !assembly.runtimeConfiguration || !assembly.icons?.length || assembly.sdkArchiveSha256 !== sdk.archiveSha256) {
        throw new Error('Business assembly is incomplete; refusing Gradle execution');
      }
    } else {
      copyTree(sdkRoot, copy);
    }
    if (options.debugBase) {
      if (!assembly?.dependencySelection?.retainedSdkLibraries.includes(debugServer)) throw new Error('Missing ' + debugServer);
      configureDebugBase(project);
    }
    const appGradle = readFileSync(join(project, 'app/build.gradle'), 'utf8');
    const applicationId = /^\s*applicationId\s+["']([^"']+)["'][ \t]*$/m.exec(appGradle)?.[1];
    const versionCode = /^\s*versionCode\s+(\d+)[ \t]*$/m.exec(appGradle)?.[1];
    const versionName = /^\s*versionName\s+["']([^"']*)["'][ \t]*$/m.exec(appGradle)?.[1];
    if (applicationId && versionCode && versionName !== undefined) identity = { applicationId, versionCode: Number(versionCode), versionName };
    // Business expectations come from the exported manifest, not the generated Gradle output.
    if (assembly) identity = { applicationId: assembly.applicationId!, versionCode: assembly.versionCode!, versionName: assembly.versionName! };
    if (buildType === 'release' && !identity) throw new Error('Unable to read Release application identity from SDK Gradle configuration');
    if (buildType === 'release' && !optimization) configureShrinking(project, 'release', true);
    r8Enabled = optimization?.minify ?? buildType === 'release';
    const tools = findAndroidTools(androidSdk, platform);
    if (signing && (!tools.zipalign || !tools.apksignerJar || !tools.aapt2)) throw new Error('Release requires installed zipalign, apksigner.jar and aapt2');
    const gradleProject = join(project, 'build.gradle');
    requireFile(gradleProject, 'SDK Gradle root build.gradle');
    requireFile(join(project, 'settings.gradle'), 'SDK Gradle settings.gradle');
    const wrapper = readFileSync(join(project, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'utf8');
    if (!new RegExp('gradle-' + sdk.toolchain.gradle.replace(/\./g, '\\.') + '-(?:bin|all)\\.zip').test(wrapper)) {
      throw new Error('SDK Gradle wrapper version does not match registered toolchain');
    }
    if (existsSync(join(project, 'app', 'build'))) throw new Error('Stale SDK template build output exists');
    const localProperties = join(project, 'local.properties');
    if (existsSync(localProperties)) throw new Error('Unexpected local.properties in SDK template');
    writeFileSync(localProperties, 'sdk.dir=' + androidSdk.replace(/\\/g, '/') + '\n', { flag: 'wx' });
    const javaVersion = invoke('java-version', java, ['-version'], project, 30_000);
    const jdk = parseJavaMajor(javaVersion);
    const gradleVersion = invoke('gradle-version', gradle.executable, ['--version'], project, 30_000);
    if (!new RegExp('Gradle\\s+' + sdk.toolchain.gradle.replace(/\./g, '\\b\\.')).test(gradleVersion)) {
      throw new Error('Cached Gradle executable version does not match SDK wrapper');
    }
    if (taskCache.enabled) {
      // Only the isolated SDK copy is modified. Never publish project outputs to a remote cache.
      appendFileSync(join(project, 'settings.gradle'), '\nbuildCache {\n    local { enabled = true }\n    if (remote != null) remote.enabled = false\n}\n');
    }
    const buildLog = invoke('gradle-build', gradle.executable,
      ['--offline', '--no-daemon', '--console=plain', '--stacktrace',
        ...(businessInputs ? [taskCache.enabled ? '--build-cache' : '--no-build-cache'] : []), task],
      project, options.timeoutMs ?? 30 * 60_000);
    if (!/BUILD SUCCESSFUL/.test(buildLog)) throw new Error('Gradle did not report BUILD SUCCESSFUL');
    const executed = new Set<string>();
    for (const match of buildLog.matchAll(/^> Task (:[^\s]+)( FROM-CACHE)?[ \t]*\r?$/gm)) {
      if (match[2]) taskCache.restored.push(match[1]!);
      else executed.add(match[1]!);
    }
    const completed = (name: string) => executed.has(name) || taskCache.restored.includes(name);
    const r8Task = buildType === 'release' ? ':app:minifyReleaseWithR8' : ':app:minifyDebugWithR8';
    r8Executed = r8Enabled && executed.has(r8Task);
    if (options.debugBase && r8Enabled) {
      if (!completed(r8Task)) throw new Error('Missing custom base R8 execution evidence');
      verifyDebugMapping(readFileSync(join(project, 'app/build/outputs/mapping/debug/mapping.txt'), 'utf8'));
    }
    let apk = join(project, 'app', 'build', 'outputs', 'apk', buildType, buildType === 'release' ? 'app-release-unsigned.apk' : 'app-debug.apk');
    requireFile(apk, buildType + ' APK');
    if (signing) {
      // AGP's integrated R8 shrinker converts the shrunk resources instead of running shrinkReleaseRes.
      const resourcesShrunk = completed(':app:shrinkReleaseRes') || completed(':app:convertShrunkResourcesToBinaryRelease');
      if (r8Enabled && (!completed(r8Task) || !existsSync(join(project, 'app/build/outputs/mapping/release/mapping.txt')) || !resourcesShrunk)) {
        throw new Error('Release R8/resource shrinking execution evidence is missing');
      }
      const artifacts = join(workspace, 'artifacts');
      mkdirSync(artifacts);
      const aligned = join(artifacts, 'app-release-aligned.apk');
      invoke('apk-align', tools.zipalign!, ['-P', '16', '-v', '4', apk, aligned], project, 120_000);
      const signed = join(artifacts, 'app-release.apk');
      validation = emptyApkValidation(signed);
      const signingEnv = { ...env, ...Object.fromEntries(SIGNING_ENV.map(name => [name, process.env[name]])) };
      invoke('apk-sign', java, ['-jar', tools.apksignerJar!, 'sign', '--ks', signing.keystore, '--ks-key-alias', signing.keyAlias,
        '--ks-pass', 'env:UXBUILDER_ANDROID_STORE_PASSWORD', '--key-pass', 'env:UXBUILDER_ANDROID_KEY_PASSWORD', '--out', signed, aligned], project, 120_000, signingEnv);
      apk = signed;
    }
    if (signing || options.debugBase) {
      validation = validateApk({ apkPath: apk, androidSdk, javaHome, platform,
        expected: { ...identity!, buildType, debugBase: options.debugBase, abiFilters: assembly?.optimization?.abiFilters } },
      (name, executable, args) => invoke(name, executable, args, project, 120_000));
      writeFileSync(join(reports, 'apk-validation-report.json'), JSON.stringify(validation, null, 2));
      if (!validation.validationPassed) throw new Error((signing ? 'Release' : 'Custom base') + ' APK validation failed: ' + [...validation.failures, ...validation.pendingValidations].join('; '));
    }
    const apkBytes = signing || options.debugBase ? undefined : readFileSync(apk);
    const report = {
      ...validation, apkPath: apk, buildType, ...(options.debugBase ? { debugBase: true, baseOptimization: optimization } : {}), ...identity, r8Enabled, r8Executed, resourceShrinkingEnabled: r8Enabled, abiFilters: assembly?.optimization?.abiFilters ?? [],
      passed: true, buildKind, ...(assembly?.optimization ? { optimization: assembly.optimization } : {}), ...(assembly ? { businessAssemblyReport: join(assembly.workspace, 'business-report.json'), appId: assembly.appId,
        applicationId: assembly.applicationId, businessVerified: false, pendingBusinessValidation: assembly.pending.filter(item => item !== 'offline Gradle build') } : {}), sdkVersion: options.sdkVersion, sdkBuildCode: sdk.buildCode, sdkArchiveSha256: sdk.archiveSha256, workspace, project, apk,
      apkSize: validation.apkSize ?? apkBytes!.length, apkSha256: validation.apkSha256 ?? createHash('sha256').update(apkBytes!).digest('hex'),
      gradleVersion: sdk.toolchain.gradle, agpVersion: sdk.toolchain.agp, kotlinVersion: sdk.toolchain.kotlin,
      jdkVersion: jdk.version, androidCompileSdk: sdk.toolchain.appCompileSdk,
      androidSdk, javaHome, gradleUserHome, offline: true, task, taskCache, commands,
    };
    writeFileSync(join(reports, 'gradle-build-report.json'), JSON.stringify(report, null, 2));
    registry.verify(options.sdkVersion);
    return report;
  } catch (error) {
    return saveFailure(error);
  }
}
