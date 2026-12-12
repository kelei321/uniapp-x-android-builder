import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readObject } from './jsonc.js';
import { ZipArchive } from './sdk/zip.js';

export type OptimizationConfig = {
  abiFilters?: string[];
  sdkLibraries?: string[];
  excludeMaven: string[];
  minify: boolean;
  keepClasses?: string[];
};

/** Selection is an explicit dependency contract, never inferred from plugin IDs or keywords. */
export function readOptimizationConfig(path: string): OptimizationConfig {
  if (!isAbsolute(path)) throw new Error('Optimization config path must be absolute');
  return parseOptimizationConfig(readObject(path));
}

export function parseOptimizationConfig(raw: Record<string, unknown>): OptimizationConfig {
  for (const key of Object.keys(raw)) {
    if (!['abiFilters', 'sdkLibraries', 'excludeMaven', 'minify', 'keepClasses'].includes(key)) throw new Error('Unsupported optimization field: ' + key);
  }
  function strings(key: string, pattern: RegExp): string[] | undefined {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && pattern.test(item)) || new Set(value).size !== value.length) {
      throw new Error('Invalid optimization ' + key);
    }
    return value as string[];
  }
  const abiFilters = strings('abiFilters', /^(?:arm64-v8a|armeabi-v7a|x86|x86_64)$/);
  const sdkLibraries = strings('sdkLibraries', /^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:aar|jar)$/);
  const excludeMaven = strings('excludeMaven', /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:[0-9][A-Za-z0-9_.-]*(?:@(?:aar|jar))?$/) ?? [];
  const keepClasses = strings('keepClasses', /^[A-Za-z_$][\w$]*(?:\.(?:[\w$]+|\*|\*\*))*$/);
  if (abiFilters?.length === 0 || sdkLibraries?.length === 0) throw new Error('Optimization selections must not be empty');
  if (raw.minify !== undefined && typeof raw.minify !== 'boolean') throw new Error('Optimization minify must be boolean');
  return { abiFilters, sdkLibraries, excludeMaven, keepClasses, minify: raw.minify ?? true };
}

export function convergeDependencies(app: string, uni: string, available: readonly string[], config: OptimizationConfig) {
  const retained = config.sdkLibraries ?? [...available];
  for (const name of retained) {
    if (!available.includes(name)) throw new Error('Optimization SDK library not found: ' + name);
  }
  const excluded = available.filter(name => !retained.includes(name));
  // Change the application runtime classpath only. Keep compileOnly SDK inputs intact
  // so absent direct references are caught by R8, not hidden by a compile-time stub.
  if (config.sdkLibraries) {
    const tree = /^[ \t]*implementation fileTree\(include: \['\*\.aar','\*\.jar'\], dir: '\.\.\/\.\.\/SDK\/libs'\)[ \t]*$/gm;
    if ([...app.matchAll(tree)].length !== 1) throw new Error('Unexpected SDK runtime fileTree');
    app = app.replace(tree, retained.map(name => "    implementation files('../../SDK/libs/" + name + "')").join('\n'));
  }
  const removedMaven = new Set<string>();
  const prune = (text: string) => text.replace(/^[ \t]*implementation[ \t]*(\()?[ \t]*(['"])([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:[0-9][A-Za-z0-9_.-]*(?:@(?:aar|jar))?)\2[ \t]*(\))?([^\r\n]*)(?:\r?\n|$)/gm,
    (line, open: string | undefined, _quote: string, coordinate: string, close: string | undefined, tail: string) => {
      if (!config.excludeMaven.includes(coordinate)) return line;
      // Refuse multiline closures or other code instead of leaving malformed Gradle.
      const suffix = tail.trim();
      if (Boolean(open) !== Boolean(close) || (suffix && !suffix.startsWith('//') && !/^\{\s*exclude\(group:\s*(['"])[A-Za-z0-9_.-]+\1\)\s*\}\s*(?:\/\/.*)?$/.test(suffix))) {
        throw new Error('Unsupported Maven exclusion declaration: ' + coordinate);
      }
      removedMaven.add(coordinate);
      return '';
    });
  app = prune(app);
  uni = prune(uni);
  for (const coordinate of config.excludeMaven) {
    if (!removedMaven.has(coordinate)) throw new Error('Optimization Maven declaration not found: ' + coordinate);
  }
  if ((config.sdkLibraries || config.excludeMaven.length) && !config.minify) throw new Error('Dependency selection requires R8 missing-class validation');
  // A flat AAR has no POM. Restore the 1.2.29 upstream runtime dependency.
  const addedMaven = retained.includes('android-gif-drawable-1.2.29.aar') ? ['com.getkeepsafe.relinker:relinker:1.4.5'] : [];
  if (addedMaven.length) app += '\ndependencies {\n' + addedMaven.map(coordinate => "    implementation '" + coordinate + "'").join('\n') + '\n}\n';
  return { app, uni, retainedSdkLibraries: [...retained].sort(), excludedSdkLibraries: excluded.sort(), removedMaven: [...removedMaven].sort(), addedMaven };
}

export function requireRuntimeRegistrations(libRoot: string, names: readonly string[], registrations: Record<string, string[]>) {
  const required = new Set(Object.values(registrations).flat().map(name => name.replace(/\./g, '/') + '.class'));
  for (const name of names) {
    const archive = new ZipArchive(readFileSync(join(libRoot, name)));
    const bytes = name.endsWith('.jar') ? undefined : archive.entries.some(entry => entry.name === 'classes.jar') ? archive.file('classes.jar') : undefined;
    // A valid empty classes.jar has no possible registration entry points.
    if (bytes?.equals(Buffer.from('504b0506000000000000000000000000000000000000', 'hex'))) continue;
    const classes = bytes ? new ZipArchive(bytes) : name.endsWith('.jar') ? archive : undefined;
    for (const entry of classes?.entries ?? []) required.delete(entry.name);
  }
  if (required.size) throw new Error('Optimization excludes runtime registration classes: ' + [...required].join(', '));
}

export function configureOptimization(project: string, config: OptimizationConfig, distribute: Record<string, unknown>, buildType: 'debug' | 'release' = 'debug') {
  const declared = distribute.abiFilters;
  const abiFilters = config.abiFilters ?? declared ?? ['arm64-v8a'];
  if (!Array.isArray(abiFilters) || !abiFilters.length || !abiFilters.every(abi => typeof abi === 'string' && /^(?:arm64-v8a|armeabi-v7a|x86|x86_64)$/.test(abi)) || new Set(abiFilters).size !== abiFilters.length) {
    throw new Error('Invalid Android abiFilters');
  }
  if (distribute.disableLegacyPackaging !== undefined && typeof distribute.disableLegacyPackaging !== 'boolean') throw new Error('Invalid disableLegacyPackaging');
  const path = join(project, 'app/build.gradle');
  let app = readFileSync(path, 'utf8');
  app += '\n// ABI/JNI packaging configuration for the isolated project.\nandroid {\n' + [
    "    defaultConfig { ndk { abiFilters " + abiFilters.map(abi => "'" + abi + "'").join(', ') + ' } }',
    '    packaging { jniLibs { useLegacyPackaging = ' + String(distribute.disableLegacyPackaging !== true) + ' } }',
    '}', '',
  ].join('\n');
  writeFileSync(path, app);
  configureShrinking(project, buildType, config.minify, config.keepClasses);
  return { abiFilters: abiFilters as string[], compressedNativeLibraries: distribute.disableLegacyPackaging !== true, minify: config.minify,
    shrinkResources: config.minify, signing: buildType === 'debug' ? 'debug' : 'local-keystore', dependencyClosure: config.sdkLibraries ? 'explicit configuration; runtime acceptance required' : 'all SDK libraries retained' };
}

/** Configure only the requested app build type; library consumer rules remain intact. */
export function configureShrinking(project: string, buildType: 'debug' | 'release', minify: boolean, keepClasses: readonly string[] = []) {
  if (buildType === 'debug' && !minify) return;
  const path = join(project, 'app/build.gradle');
  writeFileSync(path, readFileSync(path, 'utf8') + [
    '\nandroid { buildTypes { ' + buildType + ' {',
    ...(buildType === 'release' ? ['    debuggable false', '    signingConfig null'] : []),
    '    minifyEnabled ' + String(minify),
    '    shrinkResources ' + String(minify),
    ...(minify ? ["    proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'uxbuilder-rules.pro'"] : []),
    '} } }', '',
  ].join('\n'));
  if (minify) writeFileSync(join(project, 'app/uxbuilder-rules.pro'), [
    '# Runtime registration, UTS JSON models and SDK JNI/reflection entry points.',
    '-keep class **.BuildConfig { *; }',
    '-keep class io.dcloud.** { *; }',
    '-keep class uts.** { *; }',
    '-keep class uni.** { *; }',
    ...keepClasses.map(name => '-keep class ' + name + ' { *; }'),
    '-keepclasseswithmembernames,includedescriptorclasses class * { native <methods>; }',
    '-keepattributes Signature,InnerClasses,EnclosingMethod,*Annotation*',
    '# Fastjson 1.2.83 optional adapters; suppress by referring adapter, not missing target.',
    '-dontwarn com.alibaba.fastjson.serializer.AwtCodec',
    '-dontwarn com.alibaba.fastjson.serializer.GuavaCodec',
    '-dontwarn com.alibaba.fastjson.serializer.JodaCodec',
    '-dontwarn com.alibaba.fastjson.support.moneta.MonetaCodec',
    '-dontwarn com.alibaba.fastjson.support.jaxrs.**',
    '-dontwarn com.alibaba.fastjson.support.springfox.SwaggerJsonSerializer', '',
  ].join('\n'), { flag: 'wx' });
}
