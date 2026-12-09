import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assembleBusinessResources } from './assembly.js';
import { inspectAndroidOutput } from './compiler.js';
import { readObject } from './jsonc.js';
import { scopeLibraryTheme } from './manifest.js';
import { SdkRegistry } from './sdk/registry.js';
import { ZipArchive } from './sdk/zip.js';

type Registry = Pick<SdkRegistry, 'verify'>;
type NativeFile = { path: string; size: number; sha256: string };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const identifier = /^[A-Za-z][A-Za-z0-9_-]*$/;
const namespacePattern = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/;
const coordinatePattern = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:[0-9][A-Za-z0-9_.-]*(?:@(?:aar|jar))?$/;

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function directory(path: string): string {
  if (!lstatSync(path).isDirectory()) throw new Error('Unsafe UTS directory: ' + path);
  return realpathSync(path);
}

function requireText(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size === 0) throw new Error('Invalid UTS input: ' + path);
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}

function safePath(path: string): void {
  if (path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:*?"<>|\x00-\x1f]/.test(part) ||
      /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Unsafe UTS artifact path: ' + path);
  }
}

function exactBytes(root: string, file: NativeFile): Buffer {
  safePath(file.path);
  const path = join(root, file.path);
  if (!lstatSync(path).isFile()) throw new Error('Invalid UTS artifact: ' + file.path);
  const bytes = readFileSync(path);
  if (bytes.length !== file.size || hash(bytes) !== file.sha256) throw new Error('UTS artifact changed: ' + file.path);
  return bytes;
}

function configFor(path: string, appMinSdk: number) {
  const config = existsSync(path) ? readObject(path) : {};
  for (const key of Object.keys(config)) {
    if (key !== 'minSdkVersion' && key !== 'dependencies') throw new Error('Unsupported UTS config field: ' + key);
  }
  const rawMin = config.minSdkVersion ?? 21;
  if ((typeof rawMin !== 'number' && typeof rawMin !== 'string') || !/^[1-9]\d*$/.test(String(rawMin)) ||
      !Number.isSafeInteger(Number(rawMin)) || Number(rawMin) > appMinSdk) {
    throw new Error('UTS minSdk exceeds or is incompatible with application minimum: ' + String(rawMin));
  }
  const rawDependencies = config.dependencies ?? [];
  if (!Array.isArray(rawDependencies) || !rawDependencies.every(dep => typeof dep === 'string' && coordinatePattern.test(dep))) {
    throw new Error('Unsupported UTS Maven dependency declaration');
  }
  return { minSdk: Number(rawMin), dependencies: [...new Set(rawDependencies as string[])].sort() };
}

function normalizeManifest(text: string, fallback: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('Unsupported UTS manifest declaration');
  const start = /<manifest\b[^>]*>/.exec(text);
  if (!start || !/<\/manifest\s*>/.test(text)) throw new Error('Unsupported UTS AndroidManifest.xml');
  const attr = /\s+package\s*=\s*(["'])([^"']+)\1/.exec(start[0]);
  const namespace = attr?.[2] ?? fallback;
  if (!namespacePattern.test(namespace)) throw new Error('Invalid UTS manifest namespace');
  // AGP 8 requires namespace in Gradle, not the source manifest package attribute.
  const header = attr ? start[0].replace(attr[0], '') : start[0];
  return { namespace, xml: scopeLibraryTheme(text.replace(start[0], header)) };
}

function addDependency(text: string, expression: string): string {
  const marker = /^([ \t]*)dependencies\s*\{/m;
  if ([...text.matchAll(/^[ \t]*dependencies\s*\{/gm)].length !== 1) throw new Error('Unexpected SDK module dependency block');
  return text.replace(marker, '$&\n    ' + expression);
}

function projectReference(text: string, id: string): string {
  const references = [...text.matchAll(/project\s*\(\s*['"]:(.*?)['"]\s*\)/g)].filter(match => match[1] === id);
  if (references.length > 1) throw new Error('Duplicate SDK project reference: ' + id);
  return references.length ? text : addDependency(text, "implementation project(':" + id + "')");
}

function moduleGradle(namespace: string, minSdk: number, compileSdk: number, dependencies: string[], libraries: string[]) {
  return [
    'plugins {',
    '    alias(libs.plugins.android.library)',
    '    alias(libs.plugins.jetbrains.kotlin.android)',
    "    id 'io.dcloud.uts.kotlin'",
    '}',
    'android {',
    "    namespace '" + namespace + "'",
    '    compileSdk ' + compileSdk,
    '    defaultConfig { minSdk ' + minSdk + ' }',
    '    compileOptions {',
    '        sourceCompatibility JavaVersion.VERSION_1_8',
    '        targetCompatibility JavaVersion.VERSION_1_8',
    '    }',
    "    kotlinOptions { jvmTarget = '1.8' }",
    '}',
    'dependencies {',
    "    compileOnly fileTree(include: ['*.aar', '*.jar'], dir: '../../SDK/libs')",
    "    compileOnly 'com.alibaba:fastjson:1.2.83'",
    "    compileOnly 'androidx.core:core-ktx:1.10.1'",
    "    compileOnly 'org.jetbrains.kotlinx:kotlinx-coroutines-core:1.6.4'",
    "    compileOnly 'org.jetbrains.kotlinx:kotlinx-coroutines-android:1.6.4'",
    ...libraries.map(lib => "    compileOnly files('" + lib + "')"),
    ...dependencies.map(dep => "    implementation '" + dep + "'"),
    '}',
    '',
  ].join('\n');
}

/** Create a private SDK copy with UTS modules wired into app and uniappx.
 * Business resources remain in the separate overlay until application bootstrap assembly.
 */
export function integrateUtsModules(options: { output: string; workspace: string }, registry: Registry = new SdkRegistry()) {
  if (!isAbsolute(options.output) || !isAbsolute(options.workspace)) throw new Error('Absolute UTS input and workspace paths required');
  const sdk = registry.verify('4.87');
  if (sdk.version !== '4.87' || sdk.buildCode !== 14196 || sdk.toolchain.appCompileSdk !== 34) throw new Error('Unsupported UTS SDK');
  const sdkRoot = directory(sdk.root);
  const output = directory(options.output);
  const requested = resolve(options.workspace);
  const candidate = join(realpathSync(dirname(requested)), relative(dirname(requested), requested));
  const actual = existsSync(candidate) ? directory(candidate) : candidate;
  if (within(sdkRoot, actual) || within(actual, sdkRoot) || within(sdkRoot, output) || within(output, sdkRoot)) {
    throw new Error('UTS input and workspace must be separate from registered SDK');
  }
  const business = assembleBusinessResources(options);
  const artifacts = inspectAndroidOutput(output, business);
  const copy = join(business.workspace, 'sdk');
  const project = join(copy, 'uniappxnativepackage');
  const reportPath = join(business.workspace, 'uts-report.json');
  try {
    const plans = artifacts.plugins.map(plugin => {
      const id = plugin.id;
      if (!identifier.test(id) || /^(?:app|uniappx|app-comm|gradle|build)$/i.test(id)) throw new Error('Unsafe or reserved UTS module id: ' + id);
      const prefix = 'uni_modules/' + id + '/utssdk/app-android/';
      if (!plugin.kotlin.includes('src/index.kt')) throw new Error('Missing UTS Kotlin entry: ' + id);
      const inputFiles = artifacts.files.filter(file => file.path.startsWith(prefix));
      const kotlinPackage = /^package\s+(uts\.sdk\.modules\.[A-Za-z_]\w*)\s*$/m.exec(requireText(join(output, prefix, 'src/index.kt')))?.[1];
      if (!kotlinPackage) throw new Error('Unsupported UTS Kotlin package: ' + id);
      const config = configFor(join(output, prefix, 'config.json'), sdk.toolchain.appMinSdk);
      const manifestFile = inputFiles.find(file => file.path === prefix + 'AndroidManifest.xml');
      const manifest = normalizeManifest(manifestFile ? exactBytes(output, manifestFile).toString('utf8') :
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"></manifest>\n', kotlinPackage);
      const files = inputFiles.flatMap(file => {
        const rel = file.path.slice(prefix.length);
        safePath(rel);
        if (rel === 'config.json' || rel === 'AndroidManifest.xml') return [];
        if (rel.startsWith('src/') && rel.endsWith('.kt')) return [{ ...file, target: 'src/main/java/' + rel.slice(4) }];
        if (/^libs\/[A-Za-z0-9_.-]+\.(?:aar|jar)$/i.test(rel)) return [{ ...file, target: rel }];
        if (/^(res|assets|jniLibs)\//.test(rel)) return [{ ...file, target: 'src/main/' + rel }];
        throw new Error('Unsupported UTS artifact: ' + file.path);
      });
      const seen = new Set<string>();
      for (const file of files) {
        safePath(file.target);
        const key = file.target.toLowerCase();
        if (seen.has(key)) throw new Error('Duplicate UTS target: ' + file.target);
        seen.add(key);
      }
      return { id, kotlinPackage, config, manifest, files, libraries: files.filter(file => file.target.startsWith('libs/')).map(file => file.target) };
    });
    const ids = new Set<string>();
    const packages = new Set<string>();
    const localLibraries = new Set<string>();
    const requestedDependencies = new Map<string, string>();
    for (const plan of plans) {
      if (ids.has(plan.id.toLowerCase()) || packages.has(plan.kotlinPackage)) throw new Error('Duplicate UTS module or package: ' + plan.id);
      ids.add(plan.id.toLowerCase());
      packages.add(plan.kotlinPackage);
      for (const lib of plan.libraries) {
        const name = lib.slice(5).toLowerCase();
        if (localLibraries.has(name)) throw new Error('Duplicate UTS local library: ' + name);
        localLibraries.add(name);
      }
      for (const dep of plan.config.dependencies) {
        const key = dep.split(':').slice(0, 2).join(':');
        const previous = requestedDependencies.get(key);
        if (previous && previous !== dep) throw new Error('Conflicting UTS Maven declarations: ' + previous + ' / ' + dep);
        requestedDependencies.set(key, dep);
      }
    }
    cpSync(sdkRoot, copy, { recursive: true, errorOnExist: true, force: false });
    const settingsPath = join(project, 'settings.gradle');
    const appPath = join(project, 'app', 'build.gradle');
    const uniPath = join(project, 'uniappx', 'build.gradle');
    let settings = requireText(settingsPath);
    let app = requireText(appPath);
    let uni = requireText(uniPath);
    const sdkDeclarations = new Set<string>();
    for (const text of [app, uni]) {
      for (const match of text.matchAll(/['"]([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:[0-9][A-Za-z0-9_.-]*(?:@(?:aar|jar))?)['"]/g)) {
        if (match[1]) sdkDeclarations.add(match[1]);
      }
    }
    const dependencyDifferences = [...requestedDependencies.values()].flatMap(dep => {
      const key = dep.split(':').slice(0, 2).join(':') + ':';
      return [...sdkDeclarations].filter(existing => existing.startsWith(key) && existing !== dep).map(existing => ({ requested: dep, sdkDeclared: existing }));
    });
    const sdkLibs = readdirSync(join(copy, 'SDK', 'libs')).map(name => name.toLowerCase());
    for (const name of localLibraries) if (sdkLibs.includes(name)) throw new Error('UTS library collides with SDK library: ' + name);
    // The 4.87 SDK ships this plugin as an AAR as well as accepting its exported UTS module.
    // Remove only the verified duplicate from the isolated copy, so all fileTree consumers agree.
    const excludedSdkAars: { module: string; path: string; sha256: string }[] = [];
    const installApk = plans.find(plan => plan.id === 'uni-installApk');
    const duplicate = 'uni-installApk-release.aar';
    if (installApk && sdkLibs.includes(duplicate.toLowerCase())) {
      const path = join(copy, 'SDK', 'libs', duplicate);
      if (installApk.kotlinPackage !== 'uts.sdk.modules.uniInstallApk' ||
          installApk.manifest.namespace !== 'io.dcloud.uni.installApk' || !lstatSync(path).isFile()) {
        throw new Error('Unexpected uni-installApk SDK AAR replacement identity');
      }
      const bytes = readFileSync(path);
      const aar = new ZipArchive(bytes);
      const xml = new TextDecoder('utf-8', { fatal: true }).decode(aar.file('AndroidManifest.xml'));
      const header = /<manifest\b[^>]*>/.exec(xml)?.[0] ?? '';
      const namespace = /\s+package\s*=\s*(["'])([^"']+)\1/.exec(header)?.[2];
      if (namespace !== installApk.manifest.namespace) throw new Error('Unexpected uni-installApk SDK AAR namespace');
      rmSync(path);
      excludedSdkAars.push({ module: installApk.id, path: 'SDK/libs/' + duplicate, sha256: hash(bytes) });
    }
    const modules = [];
    for (const plan of plans) {
      const folder = join(project, plan.id);
      const includes = [...settings.matchAll(/^\s*include\s+['"]:(.*?)['"]\s*$/gm)].filter(match => match[1] === plan.id);
      const existing = existsSync(folder);
      if (includes.length > 1 || existing !== (includes.length === 1)) throw new Error('Inconsistent SDK module declaration: ' + plan.id);
      if (existing) {
        // Only the known 4.87 sample collision is supported; never erase an arbitrary SDK module.
        if (plan.id !== 'uts-openSchema' || plan.kotlinPackage !== 'uts.sdk.modules.utsOpenSchema') throw new Error('Unsupported existing SDK module collision: ' + plan.id);
        directory(folder);
        if (!requireText(join(folder, 'build.gradle')).includes("id 'io.dcloud.uts.kotlin'")) throw new Error('Unexpected UTS replacement template');
        rmSync(folder, { recursive: true });
      } else {
        if (readdirSync(project).some(name => name.toLowerCase() === plan.id.toLowerCase())) throw new Error('Case-insensitive SDK module collision: ' + plan.id);
        settings = settings.trimEnd() + "\ninclude ':" + plan.id + "'\n";
      }
      mkdirSync(join(folder, 'src', 'main'), { recursive: true });
      for (const file of plan.files) {
        const target = join(folder, file.target);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, exactBytes(output, file), { flag: 'wx' });
        if (hash(readFileSync(target)) !== file.sha256) throw new Error('UTS copy hash mismatch: ' + file.path);
      }
      writeFileSync(join(folder, 'src/main/AndroidManifest.xml'), plan.manifest.xml, { flag: 'wx' });
      writeFileSync(join(folder, 'build.gradle'), moduleGradle(plan.manifest.namespace, plan.config.minSdk, sdk.toolchain.appCompileSdk, plan.config.dependencies, plan.libraries), { flag: 'wx' });
      app = projectReference(app, plan.id);
      uni = projectReference(uni, plan.id);
      // Local AARs cannot be packaged as direct implementation dependencies of an Android library.
      // Compile against them in the UTS module; package them once from the final app.
      for (const lib of plan.libraries) {
        app = addDependency(app, "implementation files('../" + plan.id + '/' + lib + "')");
      }
      modules.push({ id: plan.id, replacedSample: existing, kotlinPackage: plan.kotlinPackage, namespace: plan.manifest.namespace,
        minSdk: plan.config.minSdk, dependencies: plan.config.dependencies, files: plan.files,
        manifestSha256: hash(Buffer.from(plan.manifest.xml)) });
    }
    writeFileSync(settingsPath, settings);
    writeFileSync(appPath, app);
    writeFileSync(uniPath, uni);
    if (JSON.stringify(artifacts.files) !== JSON.stringify(inspectAndroidOutput(output, business).files)) throw new Error('Original Android output changed during UTS integration');
    registry.verify('4.87');
    const report = { passed: true, buildReady: false, workspace: business.workspace, project, overlay: business.overlay,
      sdkVersion: sdk.version, sdkArchiveSha256: sdk.archiveSha256, appId: business.appId, modules, dependencyDifferences, excludedSdkAars,
      pending: ['business overlay application', 'application bootstrap and manifest merge', 'offline Gradle build'] };
    writeFileSync(reportPath, JSON.stringify(report, null, 2), { flag: 'wx' });
    return report;
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    writeFileSync(reportPath, JSON.stringify({ passed: false, buildReady: false, project, failure }, null, 2));
    throw new Error(failure + '; report: ' + reportPath);
  }
}
