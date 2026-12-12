import { createHash } from 'node:crypto';
import { cpSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configureApplication } from './application.js';
import { configureIcons } from './icons.js';
import { configureSplash, renderSquare, type LaunchImages } from './launch.js';
import { asObject, readObject } from './jsonc.js';
import { applyBusinessPermissions, inspectProviderAuthorities, resolveSdkProviderConflict } from './manifest.js';
import { ZipArchive } from './sdk/zip.js';
import { selectSdkLibraries } from './dependencies.js';
import { resolveNativeModules } from './native-modules.js';
import { filterRuntimeRegistrations, pruneSampleModules, stripDemoLaunchSchemes, stripDemoPushPlaceholders } from './runtime.js';
import { integrateUtsModules } from './uts.js';
import { SdkRegistry } from './sdk/registry.js';
import { configureOptimization, convergeDependencies, requireRuntimeRegistrations } from './optimization.js';
import type { OptimizationConfig } from './optimization.js';

const sampleId = '__UNI__HelloUniAppX';
const sampleSources = new Set(['index.kt', 'pages', 'components', 'uni_modules', 'uniCloud', 'node-modules']);

/** Apply the staged application to the same private SDK copy used for UTS modules.
 * The 4.87 sample source tree is entirely generated business code, not the SDK runtime.
 */
export function assembleBusinessProject(options: { output: string; workspace: string; applicationId?: string; iconRoot?: string;
  launch?: LaunchImages; sourceModules?: Record<string, unknown>; optimization?: OptimizationConfig; buildType?: 'debug' | 'release' }, registry: Pick<SdkRegistry, 'verify'> = new SdkRegistry()) {
  if (options.iconRoot !== undefined && options.applicationId === undefined) throw new Error('Icon root requires applicationId');
  if (options.optimization && (!options.applicationId || !options.iconRoot)) throw new Error('Optimization requires application identity and icons');
  const uts = integrateUtsModules(options, registry);
  const main = join(uts.project, 'uniappx', 'src', 'main');
  const staged = join(uts.overlay, 'uniappx', 'src', 'main');
  const java = join(main, 'java');
  const apps = join(main, 'assets', 'apps');
  const manifestPath = join(main, 'AndroidManifest.xml');
  const reportPath = join(uts.workspace, 'business-report.json');
  function inspectTree(path: string): void {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) inspectTree(join(path, name));
    } else if (!stat.isFile()) throw new Error('Unsafe business overlay entry: ' + path);
  }
  function hashes(root: string, relative = ''): Record<string, string> {
    const result: Record<string, string> = {};
    for (const name of readdirSync(join(root, relative)).sort()) {
      const path = relative ? relative + '/' + name : name;
      const full = join(root, path);
      if (lstatSync(full).isDirectory()) Object.assign(result, hashes(root, path));
      else result[path] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
    return result;
  }
  try {
    for (const path of [main, staged]) inspectTree(path);
    if (readdirSync(apps).join(',') !== sampleId ||
        readdirSync(java).some(name => !sampleSources.has(name)) ||
        !/^package\s+uni\.UNIHelloUniAppX\s*$/m.test(readFileSync(join(java, 'index.kt'), 'utf8'))) {
      throw new Error('Unexpected 4.87 sample business tree; refusing replacement');
    }
    const manifest = readFileSync(manifestPath, 'utf8');
    const marker = /(<meta-data\s+android:name="DCLOUD_UNI_APPID"\s+android:value=")__UNI__HelloUniAppX(")/g;
    if ([...manifest.matchAll(marker)].length !== 1) throw new Error('Unexpected SDK AppID registration');
    const sourceJava = join(staged, 'java');
    const sourceApps = join(staged, 'assets', 'apps');
    if (readdirSync(sourceApps).join(',') !== uts.appId) throw new Error('Unexpected staged application identity');
    const sourceHashes = hashes(sourceJava);
    const resourceHashes = hashes(sourceApps);
    rmSync(java, { recursive: true });
    rmSync(apps, { recursive: true });
    cpSync(sourceJava, java, { recursive: true, force: false, errorOnExist: true });
    cpSync(sourceApps, apps, { recursive: true, force: false, errorOnExist: true });
    if (JSON.stringify(sourceHashes) !== JSON.stringify(hashes(java)) ||
        JSON.stringify(resourceHashes) !== JSON.stringify(hashes(apps))) throw new Error('Business overlay hash mismatch');
    writeFileSync(manifestPath, manifest.replace(marker, (_, prefix: string, suffix: string) => prefix + uts.appId + suffix));
    const identity = options.applicationId === undefined ? undefined : configureApplication(uts.project, uts.appId, options.applicationId);
    let dependencySelection: Omit<ReturnType<typeof selectSdkLibraries>, 'appGradle'> & { removedProviders: string[]; reason: string; addedMaven?: string[] } | undefined;
    let permissions: string[] | undefined;
    let icons: ReturnType<typeof configureIcons> | undefined;
    let splash: ReturnType<typeof configureSplash>;
    let optimization: ReturnType<typeof configureOptimization> | undefined;
    let runtimeConfiguration: { removedModules: string[]; retainedRegistrations: Record<string, string[]>;
      nativeModules: ReturnType<typeof resolveNativeModules>['report'] } | undefined;
    if (identity) {
      const exported = readObject(join(apps, uts.appId, 'www/manifest.json'));
      const android = asObject(exported['app-android'] ?? {}, 'app-android');
      const distribute = asObject(android.distribute ?? {}, 'Android distribute');
      const result = applyBusinessPermissions(readFileSync(manifestPath, 'utf8'), distribute.permissions ?? []);
      const exportedModules = asObject(distribute.modules ?? {}, 'Android modules');
      const settingsPath = join(uts.project, 'settings.gradle');
      const appGradlePath = join(uts.project, 'app/build.gradle');
      const uniGradlePath = join(uts.project, 'uniappx/build.gradle');
      const appManifestPath = join(uts.project, 'app/src/main/AndroidManifest.xml');
      const plugins = uts.modules.map(module => module.id);
      const pruned = pruneSampleModules(readFileSync(settingsPath, 'utf8'), readFileSync(appGradlePath, 'utf8'),
        readFileSync(uniGradlePath, 'utf8'), plugins);
      const sdkLibs = join(uts.project, '..', 'SDK', 'libs');
      const available = readdirSync(sdkLibs).filter(name => /\.(aar|jar)$/i.test(name));
      const { declared, optimization: profile, report: nativeModules } = resolveNativeModules(
        options.sourceModules, exportedModules, plugins, available, pruned.app + '\n' + pruned.uni, options.optimization);
      const registrations = filterRuntimeRegistrations(pruned.app, declared);
      let appXml = stripDemoPushPlaceholders(readFileSync(appManifestPath, 'utf8'), declared);
      const sourceTexts = Object.keys(sourceHashes).filter(path => path.endsWith('.kt')).map(path => readFileSync(join(java, path), 'utf8'));
      for (const module of uts.modules) {
        for (const file of module.files.filter(file => file.target.endsWith('.kt'))) {
          sourceTexts.push(readFileSync(join(uts.project, module.id, file.target), 'utf8'));
        }
      }
      const { appGradle: selectedGradle, ...selection } = selectSdkLibraries(sdkLibs, Object.keys(declared), uts.modules, sourceTexts, registrations.gradle, profile?.sdkLibraries);
      const converged = profile ? convergeDependencies(selectedGradle, pruned.uni, available, profile) : undefined;
      const retainedSdkLibraries = selection.retainedSdkLibraries;
      if (profile?.sdkLibraries) requireRuntimeRegistrations(sdkLibs, retainedSdkLibraries, registrations.retained);
      const providers = retainedSdkLibraries.filter(name => name.endsWith('.aar')).flatMap(name => {
        const archive = new ZipArchive(readFileSync(join(sdkLibs, name)));
        return inspectProviderAuthorities(archive.file('AndroidManifest.xml').toString('utf8'), identity.applicationId, name);
      });
      providers.push(...inspectProviderAuthorities(appXml, identity.applicationId, 'app'));
      providers.push(...inspectProviderAuthorities(result.xml, identity.applicationId, 'uniappx'));
      for (const module of uts.modules) {
        providers.push(...inspectProviderAuthorities(readFileSync(join(uts.project, module.id, 'src/main/AndroidManifest.xml'), 'utf8'), identity.applicationId, module.id));
        for (const file of module.files.filter(file => file.target.startsWith('libs/') && file.target.endsWith('.aar'))) {
          const aar = new ZipArchive(readFileSync(join(uts.project, module.id, file.target)));
          providers.push(...inspectProviderAuthorities(aar.file('AndroidManifest.xml').toString('utf8'), identity.applicationId, module.id + '/' + file.target));
        }
      }
      const resolution = resolveSdkProviderConflict(appXml, { ...declared, ...Object.fromEntries(uts.modules.map(module => [module.id, true])) }, providers, identity.applicationId);
      appXml = resolution.xml;
      dependencySelection = { ...selection, ...(converged ? { removedMaven: converged.removedMaven,
        addedMaven: converged.addedMaven, retainedMaven: selection.retainedMaven.filter(coordinate => !converged.removedMaven.includes(coordinate)) } : {}), removedProviders: resolution.removedProviders, reason: selection.retainedReason };
      const uniXml = stripDemoLaunchSchemes(result.xml);
      writeFileSync(settingsPath, pruned.settings);
      writeFileSync(appGradlePath, converged?.app ?? selectedGradle);
      writeFileSync(uniGradlePath, converged?.uni ?? pruned.uni);
      writeFileSync(appManifestPath, appXml);
      writeFileSync(manifestPath, uniXml);
      if (options.iconRoot !== undefined) {
        const icon = options.launch?.icon;
        icons = configureIcons(uts.project, options.iconRoot, icon ? {} : asObject(distribute.icons, 'Android icons'),
          icon ? size => renderSquare(icon, size) : undefined);
        if (options.launch) splash = configureSplash(uts.project, options.launch);
      }
      if (profile) optimization = configureOptimization(uts.project, profile, distribute, options.buildType);
      permissions = result.permissions;
      runtimeConfiguration = { removedModules: pruned.removedModules, retainedRegistrations: registrations.retained, nativeModules };
    }
    registry.verify('4.87');
    const report = {
      ...uts, ...(dependencySelection ? { dependencySelection } : {}), ...(optimization ? { optimization } : {}), buildReady: false, overlayApplied: true, ...(identity ?? {}), ...(permissions === undefined ? {} : { declaredPermissions: permissions }),
      ...(runtimeConfiguration === undefined ? {} : { runtimeConfiguration }), ...(icons === undefined ? {} : { icons }),
      ...(splash ? { splash } : {}),
      kotlinCount: Object.keys(sourceHashes).length, resourceCount: Object.keys(resourceHashes).length,
      pending: [...(identity ? [] : ['application launcher and identity']), ...(icons ? [] : ['application icon configuration']), 'SDK library and Maven dependency selection', 'merged manifest and runtime verification', 'offline Gradle build'],
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2), { flag: 'wx' });
    return report;
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    writeFileSync(reportPath, JSON.stringify({ passed: false, buildReady: false, project: uts.project, failure }, null, 2), { flag: 'wx' });
    throw new Error(failure + '; report: ' + reportPath);
  }
}
