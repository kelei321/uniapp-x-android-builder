import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findAndroidTools } from './apk-validation.js';
import type { BuildConfig } from './build.js';
import { readSession } from './history.js';
import { asObject, readObject } from './jsonc.js';
import { inspectProject } from './project.js';
import { SdkRegistry } from './sdk/registry.js';
import { ZipArchive, ZIP_LIMITS } from './sdk/zip.js';
import { withoutSigningEnvironment } from './signing.js';

const apiPermissions = new Map([
  ['request', 'INTERNET'], ['downloadFile', 'INTERNET'], ['uploadFile', 'INTERNET'], ['connectSocket', 'INTERNET'],
  ['getNetworkType', 'ACCESS_NETWORK_STATE'], ['onNetworkStatusChange', 'ACCESS_NETWORK_STATE'],
  ['scanCode', 'CAMERA'], ['createCameraContext', 'CAMERA'], ['getRecorderManager', 'RECORD_AUDIO'],
  ['vibrateLong', 'VIBRATE'], ['vibrateShort', 'VIBRATE'], ['installApk', 'REQUEST_INSTALL_PACKAGES'],
]);
const sensitive = /^android\.permission\.(?:CAMERA|RECORD_AUDIO|ACCESS_(?:FINE|COARSE|BACKGROUND)_LOCATION|READ_.*|WRITE_.*|.*SMS|CALL_PHONE|GET_ACCOUNTS|BODY_SENSORS|BLUETOOTH_.*|POST_NOTIFICATIONS|SYSTEM_ALERT_WINDOW|MANAGE_EXTERNAL_STORAGE|REQUEST_INSTALL_PACKAGES|INSTALL_PACKAGES|QUERY_ALL_PACKAGES)$/;

export function xmlPermissions(xml: string) {
  const tags = xml.replace(/<!--[\s\S]*?-->/g, '').match(/<uses-permission(?:-sdk-\d+)?(?=\s)[^>]*>/g) ?? [];
  return tags.flatMap(tag => {
    if (/\btools:node\s*=\s*['"]remove(?:All)?['"]/.test(tag)) return [];
    const name = /\bandroid:name\s*=\s*['"]([\w.$\{\}-]+)['"]/.exec(tag)?.[1];
    return name ? [name] : [];
  });
}

export function apkPermissions(output: string, applicationId: string) {
  if (/^package:\s*([^\s]+)/m.exec(output)?.[1] !== applicationId) throw new Error('APK 包名与配置不符');
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    if (!/^\s*uses-permission\b/.test(line)) continue;
    const name = /\bname='([^']+)'/.exec(line)?.[1];
    if (!name) throw new Error('无法解析 aapt2 权限输出');
    names.add(name);
  }
  return names;
}

function inspectApk(config: BuildConfig, id: string) {
  const entry = readSession(config, id);
  if (!entry.apkPath || !entry.checksum) throw new Error('此记录没有可核对的 APK');
  const { aapt2 } = findAndroidTools(config.androidSdk);
  if (!aapt2) throw new Error('Android SDK 缺少 aapt2');
  if (createHash('sha256').update(readFileSync(entry.apkPath)).digest('hex') !== entry.checksum) {
    throw new Error('APK 与构建报告不符，请重新构建');
  }
  const output = execFileSync(aapt2, ['dump', 'permissions', entry.apkPath], {
    windowsHide: true, env: withoutSigningEnvironment(process.env), encoding: 'utf8', timeout: 30000,
  });
  return { entry, names: apkPermissions(output, config.applicationId) };
}

function scanCalls(root: string, record: (name: string, evidence: string) => void, dir = '') {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (item.isSymbolicLink() || ['.git', 'unpackage', 'node_modules', '.hbuilderx', '.idea'].includes(item.name)) continue;
    const rel = dir ? dir + '/' + item.name : item.name;
    if (item.isDirectory()) {
      if (!/\/utssdk\/(?:app-ios|app-harmony|web|mp-.*)$/.test(rel)) scanCalls(root, record, rel);
    } else if (item.isFile() && /\.(uvue|vue|uts|ts|js)$/i.test(item.name)) {
      const source = readFileSync(join(root, rel), 'utf8');
      // Skip comments and string literals. Only direct calls are evidence, not runtime guarantees.
      const code = source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g,
        token => token.replace(/[^\r\n]/g, ' '));
      const seen = new Set<string>();
      for (const match of code.matchAll(/\buni\s*\.\s*(\w+)\s*\(/g)) {
        const api = match[1]!;
        const permission = apiPermissions.get(api);
        if (!permission || seen.has(api)) continue;
        seen.add(api);
        record('android.permission.' + permission, rel + ':' + code.slice(0, match.index).split('\n').length + ' · uni.' + api);
      }
    }
  }
}

export function auditPermissions(config: BuildConfig, id?: string, registry = new SdkRegistry()) {
  const project = inspectProject(config.project);
  const apk = id ? inspectApk(config, id) : undefined;
  const warnings: string[] = [];
  const rows = new Map<string, { declared: boolean; legacy: boolean; calls: string[]; libraries: string[] }>();
  function row(name: string) {
    if (!rows.has(name)) rows.set(name, { declared: false, legacy: false, calls: [], libraries: [] });
    return rows.get(name)!;
  }
  for (const [field, source] of [['declared', project.android.distribute], ['legacy', project.android.legacyAndroid]] as const) {
    if (source.permissions === undefined) continue;
    if (!Array.isArray(source.permissions)) throw new Error('permissions 必须是数组');
    for (const value of source.permissions) {
      const names = typeof value === 'string' ? xmlPermissions(value) : [];
      if (!names.length) warnings.push('有无法识别的权限声明，请检查 manifest.json');
      for (const name of names) row(name)[field] = true;
    }
  }
  scanCalls(project.root, (name, call) => row(name).calls.push(call));
  function library(path: string, label: string) {
    try {
      const file = lstatSync(path);
      if (!file.isFile() || file.size > ZIP_LIMITS.archive) throw new Error();
      const xml = path.endsWith('.xml') ? readFileSync(path, 'utf8')
        : new ZipArchive(readFileSync(path)).file('AndroidManifest.xml').toString('utf8');
      if (!/<manifest\b/.test(xml)) throw new Error();
      for (const permission of new Set(xmlPermissions(xml))) {
        row(permission.replaceAll('$' + '{applicationId}', config.applicationId)).libraries.push(label);
      }
    } catch {
      warnings.push('无法读取权限：' + label);
    }
  }
  for (const p of project.plugins) {
    if (!p.android) continue;
    for (const rel of [...p.android.manifests, ...p.android.libraries.filter(f => f.endsWith('.aar'))]) {
      library(join(project.root, rel), rel);
    }
  }
  try {
    const sdk = registry.inspect(config.sdkVersion);
    const dir = join(sdk.root, 'SDK/libs');
    let retained: Set<unknown> | undefined;
    if (apk) {
      const file = join(apk.entry.workspace, 'artifacts/business-report.json');
      if (!lstatSync(file).isFile()) throw new Error();
      const report = readObject(file);
      const libs = asObject(report.dependencySelection, 'dependencySelection').retainedSdkLibraries;
      if (!Array.isArray(libs) || report.sdkArchiveSha256 !== sdk.archiveSha256) throw new Error();
      retained = new Set(libs);
    }
    if (!lstatSync(join(sdk.root, 'SDK')).isDirectory() || !lstatSync(dir).isDirectory()) throw new Error();
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.aar') && (!retained || retained.has(name))) library(join(dir, name), 'SDK/' + name);
    }
  } catch {
    warnings.push('SDK 或对应依赖报告不可用，未分析 SDK 权限来源');
  }
  for (const name of apk?.names ?? []) row(name);
  const permissions = [...rows].map(([name, evidence]) => {
    const packaged = apk?.names.has(name);
    const referenced = evidence.calls.length > 0;
    const plugin = evidence.libraries.some(path => !path.startsWith('SDK/'));
    const missing = referenced && (packaged === false || (!apk && !evidence.declared && !plugin));
    const review = evidence.declared && !referenced && !evidence.libraries.length;
    const change: 'add' | 'remove' | undefined = missing && !evidence.declared ? 'add' : review && !evidence.legacy ? 'remove' : undefined;
    return { name, ...evidence, sensitive: sensitive.test(name), packaged, missing, review, change };
  }).sort((a, b) => Number(b.missing) - Number(a.missing) || Number(b.sensitive) - Number(a.sensitive) || a.name.localeCompare(b.name));
  return { applicationId: config.applicationId, version: project.versionName, warnings, permissions,
    apk: apk && { id, version: apk.entry.version, count: apk.names.size } };
}
