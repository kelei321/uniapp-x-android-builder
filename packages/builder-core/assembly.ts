import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectAndroidOutput } from './compiler.js';
import { asObject, readObject } from './jsonc.js';

function directory(path: string): string {
  if (!lstatSync(path).isDirectory()) throw new Error('Unsafe assembly directory: ' + path);
  return realpathSync(path);
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Stage the 4.87 VDOM business files at their native project-relative paths.
 * The output is an overlay, not a complete or buildable Gradle project.
 * Never apply it over an existing sample source tree without removing that tree first.
 */
export function assembleBusinessResources(options: { output: string; workspace: string }) {
  if (!isAbsolute(options.output) || !isAbsolute(options.workspace)) {
    throw new Error('Absolute Android output and workspace paths required');
  }
  const output = directory(options.output);
  const apps = readdirSync(output).filter(name => /^__UNI__[A-Za-z0-9]+$/.test(name));
  if (apps.length !== 1 || !apps[0]) throw new Error('Expected exactly one exported AppID');
  const appId = apps[0];
  directory(join(output, appId));
  directory(join(output, appId, 'www'));
  const manifestPath = join(output, appId, 'www', 'manifest.json');
  if (!lstatSync(manifestPath).isFile()) throw new Error('Unsafe exported manifest');
  const manifest = readObject(manifestPath);
  const version = asObject(manifest.version, 'exported version');
  if (typeof version.name !== 'string' || !version.name.trim() ||
      (typeof version.code !== 'string' && typeof version.code !== 'number') ||
      !/^[1-9]\d*$/.test(String(version.code)) ||
      !Number.isSafeInteger(Number(version.code)) || Number(version.code) > 2100000000) {
    throw new Error('Invalid exported application version');
  }
  const identity = { appId, versionName: version.name, versionCode: Number(version.code) };
  const artifacts = inspectAndroidOutput(output, identity);
  const resourcePrefix = appId + '/www/';
  const kotlinPrefix = 'uniappx/app-android/src/';
  const entry = readFileSync(join(output, kotlinPrefix, 'index.kt'), 'utf8');
  const packageName = /^package\s+(uni\.[A-Za-z0-9_]+)\s*$/m.exec(entry)?.[1];
  const expectedPackage = 'uni.UNI' + appId.slice('__UNI__'.length);
  if (packageName !== expectedPackage) throw new Error('Exported Kotlin entry package does not match AppID');

  const files = artifacts.files.flatMap(file => {
    if (file.path.startsWith(resourcePrefix)) {
      return [{ ...file, target: 'uniappx/src/main/assets/apps/' + file.path }];
    }
    if (file.path.startsWith(kotlinPrefix)) {
      if (!file.path.endsWith('.kt')) throw new Error('Unsupported application source artifact: ' + file.path);
      return [{ ...file, target: 'uniappx/src/main/java/' + file.path.slice(kotlinPrefix.length) }];
    }
    return [];
  });
  const seen = new Set<string>();
  for (const file of files) {
    const parts = file.target.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\:*?"<>|]/.test(part) ||
        /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error('Unsafe assembly target: ' + file.target);
    }
    const key = file.target.toLowerCase();
    if (seen.has(key)) throw new Error('Conflicting assembly target: ' + file.target);
    seen.add(key);
  }
  const requested = resolve(options.workspace);
  const candidate = join(realpathSync(dirname(requested)), basename(requested));
  if (within(output, candidate) || within(candidate, output)) {
    throw new Error('Assembly workspace must be separate from Android output');
  }
  try { directory(candidate); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(candidate);
  }
  const root = directory(candidate);
  if (within(output, root) || within(root, output)) throw new Error('Unsafe assembly workspace');
  const workspace = mkdtempSync(join(root, 'p5-resources-'));
  const overlay = join(workspace, 'overlay');
  mkdirSync(overlay);
  const reportPath = join(workspace, 'assembly-report.json');
  try {
    for (const file of files) {
      const target = join(overlay, file.target);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(output, file.path), target, constants.COPYFILE_EXCL);
      if (digest(target) !== file.sha256) throw new Error('Assembly file hash mismatch: ' + file.path);
    }
    if (JSON.stringify(artifacts.files) !== JSON.stringify(inspectAndroidOutput(output, identity).files)) {
      throw new Error('Original Android output changed during assembly');
    }
    const report = {
      passed: true, buildReady: false, workspace, overlay, output, ...identity, compilerVersion: artifacts.compilerVersion,
      packageName, resourceCount: files.filter(file => file.path.startsWith(resourcePrefix)).length,
      kotlinCount: artifacts.kotlinCount, pendingPlugins: artifacts.plugins.map(plugin => plugin.id),
      files,
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2), { flag: 'wx' });
    return report;
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    writeFileSync(reportPath, JSON.stringify({ passed: false, buildReady: false, workspace, overlay, output, failure }, null, 2));
    throw new Error(failure + '; report: ' + reportPath);
  }
}
