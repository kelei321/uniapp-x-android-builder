import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectProject } from './project.js';
import { asObject, readObject } from './jsonc.js';
import { withoutSigningEnvironment } from './signing.js';

const expectedVersion = '4.87.2025121004';
const compilerVersion = '4.87';
const excluded = new Set(['.git', 'unpackage']);
const privateFile = /\.(jks|keystore|p12|pfx|pem|key)$/i;
type Identity = Pick<ReturnType<typeof inspectProject>, 'appId' | 'versionName' | 'versionCode'>;
type Plugins = ReturnType<typeof inspectProject>['plugins'];
type ScanMode = 'all' | 'copy' | 'source';
export type ProcessResult = { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error };
export type Runner = (cli: string, args: string[], timeout: number) => ProcessResult;

export function decodeCli(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gbk', { fatal: true }).decode(bytes); }
}

function plain(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\uFEFF\u200B-\u200D]/g, '');
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function walk(root: string, visit: (path: string, rel: string, directory: boolean) => void, mode: ScanMode = 'all', current = root): void {
  for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (mode === 'source' && entry.name.toLowerCase() === '.git') continue;
    if (mode === 'copy' && (excluded.has(entry.name.toLowerCase()) || privateFile.test(entry.name))) continue;
    const path = join(current, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error('Unsupported filesystem entry: ' + path);
    visit(path, relative(root, path).split(sep).join('/'), stat.isDirectory());
    if (stat.isDirectory()) walk(root, visit, mode, path);
  }
}

function hash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function inventory(root: string, mode: ScanMode = 'all', include?: (path: string) => boolean) {
  const files: { path: string; size: number; sha256: string }[] = [];
  walk(root, (path, rel, directory) => {
    if (!directory && (!include || include(rel))) files.push({ path: rel, size: lstatSync(path).size, sha256: hash(path) });
  }, mode);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function inspectAndroidOutput(root: string, identity: Identity, declared: Plugins = []) {
  if (!/^__UNI__[A-Za-z0-9]+$/.test(identity.appId)) throw new Error('Unsupported AppID');
  if (!lstatSync(root).isDirectory()) throw new Error('Android output is not a directory');
  const files = inventory(root);
  const manifestPath = identity.appId + '/www/manifest.json';
  const entry = 'uniappx/app-android/src/index.kt';
  if (!files.some(file => file.path === manifestPath && file.size > 0)) throw new Error('Missing exported manifest');
  if (!files.some(file => file.path === entry && file.size > 0)) throw new Error('Missing Kotlin entry');
  const manifest = readObject(join(root, manifestPath));
  const version = asObject(manifest.version, 'exported version');
  const compiler = asObject(manifest['uni-app-x'], 'exported uni-app-x');
  if (manifest.id !== identity.appId || version.name !== identity.versionName || String(version.code) !== String(identity.versionCode)) throw new Error('Exported application identity mismatch');
  if (compiler.compilerVersion !== compilerVersion) throw new Error('Exported compiler version mismatch');
  const kotlin = files.filter(file => file.path.startsWith('uniappx/app-android/src/') && file.path.endsWith('.kt'));
  for (const file of kotlin) if (file.size === 0) throw new Error('Empty application Kotlin artifact: ' + file.path);
  const plugins = new Map<string, string[]>();
  for (const file of files) {
    const match = /^uni_modules\/([^/]+)\/utssdk\/app-android\/(.+)$/.exec(file.path);
    if (match?.[1] && match[2]) {
      if (/\.(kt|aar|jar)$/i.test(match[2]) || /(?:^|\/)(AndroidManifest\.xml|config\.json)$/.test(match[2])) {
        if (file.size === 0) throw new Error('Empty UTS artifact: ' + file.path);
      }
      const list = plugins.get(match[1]) ?? [];
      list.push(match[2]);
      plugins.set(match[1], list);
    }
  }
  const available = new Set(files.filter(file => file.size > 0).map(file => file.path));
  for (const plugin of declared) {
    if (!plugins.has(plugin.id) || !plugin.android) continue;
    for (const library of plugin.android.libraries) {
      if (!available.has(library)) throw new Error('Missing declared UTS library: ' + library);
    }
    for (const manifest of plugin.android.manifests) {
      if (!available.has(manifest)) throw new Error('Missing declared UTS manifest: ' + manifest);
    }
  }
  return { appId: identity.appId, versionName: identity.versionName, versionCode: identity.versionCode, compilerVersion, kotlinCount: kotlin.length,
    plugins: [...plugins].map(([id, paths]) => ({ id, kotlin: paths.filter(p => p.endsWith('.kt')), libraries: paths.filter(p => /\.(aar|jar)$/i.test(p)), manifests: paths.filter(p => p.endsWith('AndroidManifest.xml')), configs: paths.filter(p => p.endsWith('config.json')) })),
    modules: asObject(asObject(manifest['app-android'] ?? {}, 'exported app-android').distribute ?? {}, 'exported distribute').modules ?? null, files };
}

export function verifyCompileLog(text: string): void {
  const log = plain(text);
  if (!log.trim()) throw new Error('NO_COMPILATION_STARTED');
  if (/导出\s+android\s+失败/i.test(log)) throw new Error('ANDROID_COMPILE_FAILED' + (/EPERM/i.test(log) ? ': UTS_FILE_OPERATION_FAILED' : ''));
  const success = /导出\s+android\s+成功/i.exec(log);
  if (!success) throw new Error('Missing Android export success marker');
  const androidLog = log.slice(0, success.index);
  const versions = [...androidLog.matchAll(/编译器版本[：:]\s*([^\s（(]+)/g)].map(match => match[1]);
  if (versions.length === 0 || versions.some(version => version !== compilerVersion)) throw new Error('Missing expected Android compiler version marker');
}

const runProcess: Runner = (cli, args, timeout) => spawnSync(cli, args, {
  cwd: dirname(cli), env: withoutSigningEnvironment(process.env), shell: false, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer',
});

function copyTree(root: string, destination: string, mode: ScanMode) {
  walk(root, (path, rel, directory) => {
    const target = join(destination, rel);
    if (directory) mkdirSync(target);
    else copyFileSync(path, target, constants.COPYFILE_EXCL);
  }, mode);
}

// Reuse the existing content inventories: timestamps alone miss same-size source edits.
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function exportKey(project: string, hx: string, version: string, files: ReturnType<typeof inventory>) {
  const tools = ['cli.exe', 'HBuilderX.exe', 'plugins/node/node.exe',
    ...['uniapp-cli-vite', 'uniapp-uts-v1', 'uniapp-extension'].flatMap(plugin =>
      ['package.json', 'index.js', 'yarn.lock'].map(name => 'plugins/' + plugin + '/' + name))];
  const revisions = tools.map(name => {
    const path = join(hx, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? [name, stat.size, stat.mtimeMs, name.endsWith('.exe') ? null : hash(path)] : null;
  });
  return digest(['android-export-v1', project, hx, version, revisions, files]);
}

type ExportCache = { key: string; status: 'miss' | 'changed' | 'invalid' | 'hit' | 'bypass'; session?: string };

function receipt(root: string, appId: string) {
  return join(root, '.uxbuilder-export-' + appId + '.json');
}

function restoreExport(root: string, cache: ExportCache, output: string,
  source: ReturnType<typeof inspectProject>) {
  const file = receipt(root, source.appId);
  let previous = root;
  let contents: string;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    cache.status = 'invalid';
    if (!stat.isFile() || stat.size > 4096) return;
    const entry = readObject(file);
    if (typeof entry.session !== 'string' || !/^p(?:9|10)-[\w-]{6}$/.test(entry.session) ||
        typeof entry.compile !== 'string' || !/^p3-[\w-]{6}$/.test(entry.compile)) return;
    if (entry.key !== cache.key) {
      cache.status = 'changed';
      return;
    }
    // The receipt never supplies an arbitrary path. Reject links at every level.
    for (const part of [entry.session, 'compile', entry.compile, 'project-' + entry.compile, 'unpackage', 'resources', 'app-android']) {
      previous = join(previous, part);
      if (!lstatSync(previous).isDirectory()) return;
    }
    contents = digest(inventory(previous));
    if (contents !== entry.contents) return;
    cache.session = entry.session;
  } catch {
    cache.status = 'invalid';
    return;
  }
  // Populate the private session directly: Windows can lock nonempty directories
  // against renames. Reject a concurrent change between validation and copying.
  mkdirSync(output, { recursive: true });
  copyTree(previous, output, 'all');
  const artifacts = inspectAndroidOutput(output, source, source.plugins);
  if (digest(artifacts.files) !== contents) throw new Error('Cached Android export changed during restore');
  cache.status = 'hit';
  return artifacts;
}

// Advance the pointer only when the pipeline accepted this build. Each writer
// stages in its own isolated session, so readers cannot observe partial JSON.
export function recordExport(workspace: string, compiled: ReturnType<typeof compileProject>) {
  if (!compiled.cache) return;
  const pending = join(workspace, 'export-index.json');
  const entry = { key: compiled.cache.key, contents: digest(compiled.artifacts.files),
    session: basename(workspace), compile: basename(compiled.workspace) };
  writeFileSync(pending, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
  renameSync(pending, receipt(dirname(workspace), compiled.artifacts.appId));
}

export function compileProject(options: { project: string; hbuilderx: string; workspace: string; cacheRoot?: string; rebuild?: boolean }, runner: Runner = runProcess) {
  // Windows is the only validated HBuilderX host in this adapter.
  if (runner === runProcess && process.platform !== 'win32') throw new Error('P3 supports Windows HBuilderX 4.87 only');
  if (![options.project, options.hbuilderx, options.workspace].every(isAbsolute)) throw new Error('Absolute project, HBuilderX and workspace paths required');
  const source = inspectProject(options.project);
  if (source.renderer === 'vapor') throw new Error('Vapor is not supported');
  if (!/^__UNI__[A-Za-z0-9]+$/.test(source.appId)) throw new Error('Unsupported AppID');
  const hx = realpathSync(options.hbuilderx);
  const cli = join(hx, 'cli.exe');
  if (within(source.root, hx) || !lstatSync(cli).isFile() || !lstatSync(join(hx, 'HBuilderX.exe')).isFile() || !lstatSync(join(hx, 'plugins')).isDirectory()) throw new Error('Invalid HBuilderX installation');
  const requested = resolve(options.workspace);
  // Require an existing parent to avoid creating directories through an unchecked ancestor.
  const parent = realpathSync(dirname(requested));
  const candidate = join(parent, relative(dirname(requested), requested));
  if (within(source.root, candidate) || within(hx, candidate)) throw new Error('Workspace must be outside project and HBuilderX');
  // Inspect existing targets (including dangling links) before any write.
  try {
    if (!lstatSync(candidate).isDirectory()) throw new Error('Unsafe workspace root');
    const actual = realpathSync(candidate);
    if (within(source.root, actual) || within(hx, actual)) throw new Error('Unsafe workspace root');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(candidate);
  }
  const workspaceRoot = realpathSync(candidate);
  if (within(source.root, workspaceRoot) || within(hx, workspaceRoot)) throw new Error('Unsafe workspace root');
  const workspace = mkdtempSync(join(workspaceRoot, 'p3-'));
  const copy = join(workspace, 'project-' + basename(workspace));
  const reports = join(workspace, 'reports');
  mkdirSync(copy);
  mkdirSync(reports);
  const before = inventory(source.root, 'source');
  const copyBefore = inventory(source.root, 'copy');
  function assertSourceUnchanged() {
    if (!lstatSync(source.root).isDirectory() || JSON.stringify(before) !== JSON.stringify(inventory(source.root, 'source'))) throw new Error('Original project files changed');
  }
  const commands: { name: string; exitCode: number | null; durationMs: number }[] = [];
  function invoke(name: string, args: string[], timeout: number) {
    const start = Date.now();
    const result = runner(cli, args, timeout);
    commands.push({ name, exitCode: result.status, durationMs: Date.now() - start });
    writeFileSync(join(reports, name + '.stdout.bin'), result.stdout ?? Buffer.alloc(0));
    writeFileSync(join(reports, name + '.stderr.bin'), result.stderr ?? Buffer.alloc(0));
    if (result.error) throw new Error(name + ': ' + result.error.message);
    const stdout = plain(decodeCli(result.stdout));
    const stderr = plain(decodeCli(result.stderr));
    writeFileSync(join(reports, name + '.stdout.log'), stdout);
    writeFileSync(join(reports, name + '.stderr.log'), stderr);
    if (result.status !== 0) throw new Error(name + ': CLI exit code ' + String(result.status));
    return { stdout, stderr };
  }
  try {
    invoke('open', ['open'], 60_000);
    const version = invoke('version', ['ver'], 60_000).stdout.trim();
    if (version !== expectedVersion) throw new Error('Unsupported HBuilderX version: ' + version);
    copyTree(source.root, copy, 'copy');
    if (JSON.stringify(copyBefore) !== JSON.stringify(inventory(copy))) throw new Error('Workspace copy mismatch');
    const output = join(copy, 'unpackage', 'resources', 'app-android');
    const cache: ExportCache | undefined = options.cacheRoot
      ? { key: exportKey(source.root, hx, version, copyBefore), status: options.rebuild ? 'bypass' : 'miss' } : undefined;
    function accept(artifacts: ReturnType<typeof inspectAndroidOutput>) {
      assertSourceUnchanged();
      const report = { passed: true, workspace, output, hbuilderxVersion: version, commands, artifacts, cache };
      writeFileSync(join(reports, 'acceptance-report.json'), JSON.stringify(report, null, 2));
      return report;
    }
    if (cache && options.cacheRoot && !options.rebuild) {
      const restored = restoreExport(options.cacheRoot, cache, output, source);
      if (restored) return accept(restored);
    }
    const imported = invoke('project-open', ['project', 'open', '--path', copy], 120_000);
    if (!imported.stdout.includes('项目导入成功') || /导入失败/.test(imported.stdout + imported.stderr)) throw new Error('Missing project import success marker');
    if (existsSync(join(copy, 'unpackage'))) throw new Error('Stale output before publish');
    const log = invoke('compile', ['publish', '--platform', 'APP', '--type', 'appResource', '--project', copy], 600_000);
    // stdout carries the ordered Android phase. stderr cannot establish that ordering.
    if (/导出\s+android\s+失败/i.test(log.stderr)) throw new Error('ANDROID_COMPILE_FAILED');
    verifyCompileLog(log.stdout);
    for (const path of [join(copy, 'unpackage'), join(copy, 'unpackage', 'resources'), output]) {
      if (!lstatSync(path).isDirectory()) throw new Error('Unsafe Android output directory');
    }
    return accept(inspectAndroidOutput(output, source, source.plugins));
  } catch (error) {
    let failure = error instanceof Error ? error.message : String(error);
    try { assertSourceUnchanged(); }
    catch (integrityError) { failure += '; source integrity check failed: ' + (integrityError instanceof Error ? integrityError.message : String(integrityError)); }
    writeFileSync(join(reports, 'acceptance-report.json'), JSON.stringify({ passed: false, workspace, commands, failure }, null, 2));
    throw new Error(failure + '; reports: ' + reports);
  }
}
