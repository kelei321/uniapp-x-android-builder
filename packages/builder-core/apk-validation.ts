import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { signingRedactor, withoutSigningEnvironment } from './signing.js';
import { verifyDebugManifest } from './debug-base.js';
import { ZipArchive, ZIP_LIMITS } from './sdk/zip.js';

export type ApkToolRunner = (name: string, executable: string, args: string[]) => string;
export type ApkIdentity = { applicationId: string; versionCode: number; versionName: string };
export type AndroidTools = { aapt2?: string; zipalign?: string; apksignerJar?: string };
export type ApkValidation = {
  apkPath: string; apkSize?: number; apkSha256?: string;
  signingVerified: boolean; signingCertificateSha256?: string;
  zipalignVerified: boolean; zipIntegrityVerified: boolean;
  packagedAbis: string[];
  nativeLibraries: { path: string; abi: string; size: number; compressedSize: number }[];
  dexFiles: string[]; manifestVerified: boolean; manifest?: ApkIdentity & { debuggable: boolean; minSdkVersion?: number; targetSdkVersion?: number };
  validationPassed: boolean; pendingValidations: string[]; failures: string[];
};

export function emptyApkValidation(apkPath = ''): ApkValidation {
  return { apkPath, signingVerified: false, zipalignVerified: false, zipIntegrityVerified: false, packagedAbis: [],
    nativeLibraries: [], dexFiles: [], manifestVerified: false, validationPassed: false,
    pendingValidations: ['ZIP integrity', 'APK contents', 'signature', 'zipalign', 'manifest'], failures: [] };
}

/** Use installed tools only. apksigner's JAR avoids cmd.exe argument expansion on Windows. */
export function findAndroidTools(androidSdk: string, platform: NodeJS.Platform = process.platform): AndroidTools {
  const tools: AndroidTools = {};
  const root = join(androidSdk, 'build-tools');
  if (!isAbsolute(androidSdk) || !existsSync(root)) return tools;
  for (const version of readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    const directory = join(root, version);
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) continue;
    for (const [key, file] of Object.entries({ aapt2: platform === 'win32' ? 'aapt2.exe' : 'aapt2',
      zipalign: platform === 'win32' ? 'zipalign.exe' : 'zipalign', apksignerJar: 'lib/apksigner.jar' }) as [keyof AndroidTools, string][]) {
      const path = join(directory, file);
      if (!tools[key] && existsSync(path)) {
        const stat = lstatSync(path);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) tools[key] = path;
      }
    }
  }
  return tools;
}

export function validateApk(options: { apkPath: string; androidSdk: string; javaHome: string; platform?: NodeJS.Platform;
  expected: ApkIdentity & { debugBase?: boolean; buildType: 'debug' | 'release'; abiFilters?: readonly string[] } }, runner?: ApkToolRunner): ApkValidation {
  const report = emptyApkValidation(options.apkPath);
  const redact = signingRedactor();
  const platform = options.platform ?? process.platform;
  const java = join(options.javaHome, 'bin', platform === 'win32' ? 'java.exe' : 'java');
  const invoke: ApkToolRunner = runner ?? ((name, executable, args) => {
    const result = spawnSync(executable, args, { cwd: dirname(options.apkPath), env: { ...withoutSigningEnvironment(process.env), JAVA_HOME: options.javaHome },
      shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(name + ': ' + (result.error?.message ?? 'process exited with code ' + String(result.status)));
    return result.stdout.toString('utf8');
  });
  function checked(label: string, check: () => void) {
    report.pendingValidations = report.pendingValidations.filter(item => item !== label);
    try { check(); } catch (error) { report.failures.push(redact(label + ': ' + (error instanceof Error ? error.message : String(error)))); }
  }
  let archive: ZipArchive | undefined;
  checked('ZIP integrity', () => {
    if (!isAbsolute(options.apkPath)) throw new Error('APK path must be absolute');
    const stat = lstatSync(options.apkPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !stat.size || stat.size > ZIP_LIMITS.archive) throw new Error('Invalid APK file');
    const bytes = readFileSync(options.apkPath);
    report.apkSize = bytes.length;
    report.apkSha256 = createHash('sha256').update(bytes).digest('hex');
    // APK paths are case-sensitive and are never extracted onto the host filesystem.
    archive = new ZipArchive(bytes, { caseSensitivePaths: true });
    for (const entry of archive.entries) archive.read(entry);
    report.zipIntegrityVerified = true;
  });
  if (!report.zipIntegrityVerified || !archive) return report;
  const zip = archive;
  checked('APK contents', () => {
    zip.file('AndroidManifest.xml');
    const files = zip.entries.filter(entry => !entry.directory);
    const native = files.filter(entry => entry.name.startsWith('lib/'));
    const architectures: Record<string, [number, number]> = { 'arm64-v8a': [2, 183], 'armeabi-v7a': [1, 40], armeabi: [1, 40], x86: [1, 3], x86_64: [2, 62] };
    for (const entry of native) {
      const match = /^lib\/([^/]+)\/([^/]+\.so)$/.exec(entry.name);
      const abi = match?.[1] ?? '';
      const arch = architectures[abi];
      const bytes = zip.read(entry);
      if (!match || !arch || bytes.length < 20 || !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70])) ||
          bytes[4] !== arch[0] || bytes[5] !== 1 || bytes.readUInt16LE(16) !== 3 || bytes.readUInt16LE(18) !== arch[1]) {
        throw new Error('Invalid native library or ABI: ' + entry.name);
      }
      report.nativeLibraries.push({ path: entry.name, abi, size: entry.size, compressedSize: entry.compressedSize });
    }
    report.packagedAbis = [...new Set(report.nativeLibraries.map(file => file.abi))].sort();
    if (options.expected.abiFilters && JSON.stringify([...options.expected.abiFilters].sort()) !== JSON.stringify(report.packagedAbis)) throw new Error('Packaged ABI mismatch');
    report.dexFiles = files.filter(entry => /^classes(?:[2-9]|[1-9]\d+)?\.dex$/.test(entry.name)).map(entry => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (files.some(entry => /^[^/]+\.dex$/.test(entry.name) && !report.dexFiles.includes(entry.name))) throw new Error('Unsupported root DEX filename');
    if (!report.dexFiles.includes('classes.dex')) throw new Error('Missing classes.dex');
    for (const [index, name] of report.dexFiles.entries()) {
      if (name !== (index === 0 ? 'classes.dex' : 'classes' + (index + 1) + '.dex')) throw new Error('Non-contiguous DEX files');
      const bytes = zip.file(name);
      if (bytes.length < 112 || !/^dex\n(?:035|037|038|039|040|041)\0/.test(bytes.subarray(0, 8).toString('latin1')) || bytes.readUInt32LE(32) !== bytes.length) throw new Error('Invalid DEX: ' + name);
    }
  });
  const tools = findAndroidTools(options.androidSdk, platform);
  if (tools.zipalign) checked('zipalign', () => {
    invoke('apk-zipalign-verify', tools.zipalign!, ['-c', '-P', '16', '-v', '4', options.apkPath]);
    report.zipalignVerified = true;
  });
  if (tools.apksignerJar && existsSync(java)) checked('signature', () => {
    const output = invoke('apk-signature-verify', java, ['-jar', tools.apksignerJar!, 'verify', '--verbose', '--print-certs', options.apkPath]);
    const certificates = [...new Set([...output.matchAll(/^(?:Signer #\d+|V\d+(?:\.\d+)? Signer):? certificate SHA-256 digest:[ \t]*([a-f0-9:]+)[ \t]*$/gmi)]
      .map(match => match[1]!.replace(/:/g, '').toLowerCase()))];
    const signerCount = /^Number of signers:\s*(\d+)/m.exec(output)?.[1];
    if ((signerCount !== undefined && signerCount !== '1') || certificates.length !== 1 || !/^[a-f0-9]{64}$/.test(certificates[0]!)) throw new Error('Expected one signer certificate SHA256');
    if (options.expected.buildType === 'release' && /certificate DN:.*\bCN=Android Debug\b/i.test(output)) throw new Error('Release APK uses an Android debug certificate');
    report.signingCertificateSha256 = certificates[0];
    report.signingVerified = true;
  });
  if (!tools.zipalign) report.pendingValidations = report.pendingValidations.map(item => item === 'zipalign' ? 'zipalign: installed tool missing' : item);
  if (!tools.apksignerJar || !existsSync(java)) report.pendingValidations = report.pendingValidations.map(item => item === 'signature' ? 'signature: installed apksigner.jar or Java missing' : item);
  if (!tools.aapt2) report.pendingValidations = report.pendingValidations.map(item => item === 'manifest' ? 'manifest: installed aapt2 missing' : item);
  if (tools.aapt2) checked('manifest', () => {
    const badging = invoke('apk-badging', tools.aapt2!, ['dump', 'badging', options.apkPath]);
    const xml = invoke('apk-manifest', tools.aapt2!, ['dump', 'xmltree', options.apkPath, '--file', 'AndroidManifest.xml']);
    const identity = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/m.exec(badging);
    if (!identity || !/^\s*E: application\b/m.test(xml)) throw new Error('Unable to read final Android Manifest');
    const manifest = { applicationId: identity[1]!, versionCode: Number(identity[2]), versionName: identity[3]!,
      debuggable: /^application-debuggable\s*$/m.test(badging),
      minSdkVersion: Number(/^minSdkVersion:'(\d+)'/m.exec(badging)?.[1]) || undefined,
      targetSdkVersion: Number(/^targetSdkVersion:'(\d+)'/m.exec(badging)?.[1]) || undefined };
    report.manifest = manifest;
    for (const key of ['applicationId', 'versionCode', 'versionName'] as const) {
      if (manifest[key] !== options.expected[key]) throw new Error('Manifest ' + key + ' mismatch');
    }
    if (options.expected.buildType === 'release' && manifest.debuggable) throw new Error('Release APK is debuggable');
    if (options.expected.debugBase) {
      if (!manifest.debuggable || manifest.targetSdkVersion !== 33) throw new Error('Expected debuggable 4.87 host targeting SDK 33');
      verifyDebugManifest(xml);
    }
    report.manifestVerified = true;
  });
  report.validationPassed = report.failures.length === 0 && report.pendingValidations.length === 0;
  return report;
}
