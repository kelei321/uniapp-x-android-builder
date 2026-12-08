import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { asObject, readObject } from './jsonc.js';
import type { JsonObject } from './jsonc.js';

function kind(path: string): 'file' | 'directory' | 'missing' {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('Symbolic link is not supported: ' + path);
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
    throw new Error('Unsupported filesystem entry: ' + path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label + ' must be a nonempty string');
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error(label + ' must be a positive integer');
  }
  return number;
}

function optionalObject(value: unknown, label: string): JsonObject {
  return value === undefined ? {} : asObject(value, label);
}

function strings(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(label + ' must be an array of strings');
  }
  return value as string[];
}

function nativeFiles(root: string, directory: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Symbolic link is not supported: ' + path);
    if (entry.isDirectory()) result.push(...nativeFiles(root, path));
    else if (entry.isFile() && (/\.(aar|jar)$/i.test(entry.name) || entry.name === 'AndroidManifest.xml')) {
      result.push(relative(root, path).split(sep).join('/'));
    }
  }
  return result.sort();
}

function scanPlugins(root: string) {
  const modules = join(root, 'uni_modules');
  if (kind(modules) === 'missing') return [];
  if (kind(modules) !== 'directory') throw new Error('uni_modules must be a directory');
  const plugins = [];
  for (const entry of readdirSync(modules, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isSymbolicLink()) throw new Error('Symbolic link is not supported: ' + entry.name);
    if (!entry.isDirectory()) continue;
    const folder = join(modules, entry.name);
    const metadataPath = join(folder, 'package.json');
    if (kind(metadataPath) !== 'file') throw new Error('Missing plugin package.json: ' + entry.name);
    const metadata = readObject(metadataPath);
    const id = requiredString(metadata.id ?? metadata.name, entry.name + '.id');
    if (id !== entry.name) throw new Error('Plugin id does not match directory: ' + entry.name);
    const info = optionalObject(metadata.uni_modules, id + '.uni_modules');
    const extension = optionalObject(metadata.dcloudext, id + '.dcloudext');
    const uts = join(folder, 'utssdk');
    const hasUts = kind(uts) === 'directory';
    const android = join(uts, 'app-android');
    const hasAndroid = hasUts && kind(android) === 'directory';
    const configPath = join(android, 'config.json');
    const config = hasAndroid && kind(configPath) === 'file' ? readObject(configPath) : {};
    const files = hasAndroid ? nativeFiles(root, android) : [];
    plugins.push({
      id,
      version: requiredString(metadata.version, id + '.version'),
      type: typeof extension.type === 'string' ? extension.type : null,
      dependencies: strings(info.dependencies, id + '.dependencies'),
      encryptedFiles: strings(info.encrypt, id + '.encrypt'),
      hasUts,
      android: hasAndroid ? {
        minSdkVersion: config.minSdkVersion === undefined ? null : positiveInteger(config.minSdkVersion, id + '.minSdkVersion'),
        mavenDependencies: strings(config.dependencies, id + '.android.dependencies'),
        libraries: files.filter(file => /\.(aar|jar)$/i.test(file)),
        manifests: files.filter(file => file.endsWith('/AndroidManifest.xml')),
      } : null,
    });
  }
  return plugins;
}

export function inspectProject(directory: string) {
  const requested = resolve(directory);
  if (kind(requested) !== 'directory') throw new Error('Project directory not found: ' + requested);
  const root = realpathSync(requested);
  for (const file of ['manifest.json', 'pages.json', 'App.uvue', 'main.uts']) {
    if (kind(join(root, file)) !== 'file') throw new Error('Missing project file: ' + file);
  }
  const manifest = readObject(join(root, 'manifest.json'));
  asObject(manifest['uni-app-x'], 'manifest.uni-app-x');
  readObject(join(root, 'pages.json'));
  const android = optionalObject(manifest['app-android'], 'app-android');
  const distribute = optionalObject(android.distribute, 'app-android.distribute');
  const legacy = optionalObject(manifest.app, 'app');
  const legacyDistribute = optionalObject(legacy.distribute, 'app.distribute');
  const legacyAndroid = optionalObject(legacyDistribute.android, 'app.distribute.android');
  const plugins = scanPlugins(root);
  const ids = new Set(plugins.map(plugin => plugin.id));
  return {
    root,
    name: requiredString(manifest.name, 'manifest.name'),
    appId: requiredString(manifest.appid, 'manifest.appid'),
    versionName: requiredString(manifest.versionName, 'manifest.versionName'),
    versionCode: positiveInteger(manifest.versionCode, 'manifest.versionCode'),
    renderer: typeof manifest['uni-app-x'] === 'object' && asObject(manifest['uni-app-x'], 'uni-app-x').vapor === true ? 'vapor' : 'unspecified',
    android: {
      // Keep declarations separate; P1 does not resolve effective build settings.
      distribute,
      legacyAndroid,
      legacyIcons: optionalObject(legacyDistribute.icons, 'app.distribute.icons'),
    },
    plugins,
    missingPluginDependencies: plugins.flatMap(plugin => plugin.dependencies.filter(id => !ids.has(id)).map(id => ({ plugin: plugin.id, dependency: id }))),
  };
}
