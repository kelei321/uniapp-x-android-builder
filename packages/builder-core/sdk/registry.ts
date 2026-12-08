import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ZipArchive, ZIP_LIMITS, isMetadata } from './zip.js';
import { inspectSdkLayout, RUNTIME } from './adapter.js';

type FileRecord = { path: string; size: number; sha256: string };
type Layout = ReturnType<typeof inspectSdkLayout>;
type Registration = { schema: 1; archiveSha256: string; layout: Layout; files: FileRecord[] };
const REGISTRATION_LIMIT = 8 * 1024 ** 2;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function versionKey(version: string): string {
  if (!/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(version)) throw new Error('Invalid SDK version');
  return version;
}

function directory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe SDK directory: ' + path);
}

function boundedFile(path: string, limit: number): Buffer {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw new Error('Unsafe or oversized SDK file: ' + path);
  const result = readFileSync(path);
  if (result.length > limit) throw new Error('SDK file size limit: ' + path);
  return result;
}

function inventory(root: string): FileRecord[] {
  directory(root);
  const files: FileRecord[] = [];
  let total = 0;
  let seen = 0;
  function visit(folder: string, prefix: string, depth: number) {
    if (depth > 64) throw new Error('SDK inventory depth limit');
    directory(folder);
    for (const name of readdirSync(folder).sort()) {
      if (++seen > ZIP_LIMITS.paths) throw new Error('SDK inventory path count limit');
      const path = join(folder, name);
      const key = prefix + name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error('SDK symlink: ' + key);
      if (stat.isDirectory()) visit(path, key + '/', depth + 1);
      else {
        if (!stat.isFile() || files.length >= ZIP_LIMITS.count || stat.size > ZIP_LIMITS.entry) throw new Error('SDK inventory limit: ' + key);
        total += stat.size;
        if (total > ZIP_LIMITS.total) throw new Error('SDK inventory size limit');
        const bytes = boundedFile(path, ZIP_LIMITS.entry);
        files.push({ path: key, size: bytes.length, sha256: digest(bytes) });
      }
    }
  }
  visit(root, '', 0);
  return files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export class SdkRegistry {
  readonly root: string;
  constructor(root = process.env.UXBUILDER_SDK_HOME || join(homedir(), '.uxbuilder', 'sdks')) {
    this.root = resolve(root);
  }

  private ensureRoot(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    directory(this.root);
  }

  importArchive(file: string, expectedSha256?: string): Registration {
    const bytes = boundedFile(resolve(file), ZIP_LIMITS.archive);
    const archiveSha256 = digest(bytes);
    if (expectedSha256 !== undefined && (!/^[a-f0-9]{64}$/i.test(expectedSha256) || expectedSha256.toLowerCase() !== archiveSha256)) {
      throw new Error('SDK archive SHA256 mismatch');
    }
    const archive = new ZipArchive(bytes);
    const payload = archive.entries.filter(entry => !isMetadata(entry.name));
    const markers = payload.filter(entry => !entry.directory && (entry.name === RUNTIME || entry.name.endsWith('/' + RUNTIME)));
    if (markers.length !== 1) throw new Error('Expected exactly one SDK root');
    const prefix = markers[0]!.name.slice(0, -RUNTIME.length);
    if (prefix.split('/').filter(Boolean).length > 1 || payload.some(entry =>
      entry.name !== prefix.slice(0,-1) && !entry.name.startsWith(prefix))) throw new Error('Unexpected files outside SDK root');
    const paths = payload.filter(entry => !entry.directory).map(entry => entry.name.slice(prefix.length));
    const layout = inspectSdkLayout(name => archive.file(prefix + name), paths);
    const version = versionKey(layout.version);
    this.ensureRoot();
    const root = realpathSync(this.root);
    const target = join(root, version);
    const lock = join(root, '.' + version + '.lock');
    // Exclusive lock and same-filesystem staging; a failed import never replaces an installation.
    const lockFd = openSync(lock, 'wx', 0o600);
    let staging: string | undefined;
    try {
      if (existsSync(target)) throw new Error('SDK version already registered: ' + version);
      staging = mkdtempSync(join(root, '.import-'));
      const destination = join(staging, 'payload');
      mkdirSync(destination, { mode: 0o700 });
      for (const entry of archive.entries) {
        const value = archive.read(entry); // validate CRC even for skipped metadata
        if (isMetadata(entry.name) || entry.name === prefix.slice(0,-1)) continue;
        const name = entry.name.slice(prefix.length);
        const path = join(destination, ...name.split('/'));
        if (entry.directory) mkdirSync(path, { recursive: true, mode: 0o700 });
        else {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
        }
      }
      const files = inventory(destination);
      const registration: Registration = { schema: 1, archiveSha256, layout, files };
      const metadata = Buffer.from(JSON.stringify(registration, null, 2) + '\n');
      if (metadata.length > REGISTRATION_LIMIT) throw new Error('SDK registration size limit');
      writeFileSync(join(staging, 'registration.json'), metadata, { flag: 'wx', mode: 0o600 });
      renameSync(staging, target);
      staging = undefined;
      return registration;
    } finally {
      if (staging) rmSync(staging, { recursive: true, force: true });
      closeSync(lockFd);
      rmSync(lock);
    }
  }

  private registered(version: string): { payload: string; record: Registration } {
    directory(this.root);
    const target = join(this.root, versionKey(version));
    directory(target);
    const payload = join(target, 'payload');
    directory(payload);
    const record = JSON.parse(boundedFile(join(target, 'registration.json'), REGISTRATION_LIMIT).toString('utf8')) as Registration;
    if (!record || record.schema !== 1 || record.layout?.version !== version || typeof record.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.archiveSha256) ||
      !Array.isArray(record.files) || record.files.length > ZIP_LIMITS.count) throw new Error('Invalid SDK registration');
    return { payload, record };
  }

  list() {
    if (!existsSync(this.root)) return [];
    directory(this.root);
    return readdirSync(this.root).filter(name => /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(name)).sort()
      .map(version => this.inspect(version));
  }

  inspect(version: string) {
    const { payload, record } = this.registered(version);
    const { buildCode, adapter, toolchain, aarCount, jarCount, compilerPluginCount } = record.layout;
    return { root: payload, archiveSha256: record.archiveSha256, version, buildCode, adapter, toolchain, aarCount, jarCount, compilerPluginCount, fileCount: record.files.length };
  }

  verify(version: string) {
    const { payload, record } = this.registered(version);
    const files = inventory(payload);
    if (JSON.stringify(files) !== JSON.stringify(record.files)) throw new Error('SDK file inventory or SHA256 mismatch');
    const layout = inspectSdkLayout(name => boundedFile(join(payload, ...name.split('/')), ZIP_LIMITS.entry), files.map(file => file.path));
    if (JSON.stringify(layout) !== JSON.stringify(record.layout)) throw new Error('SDK layout metadata mismatch');
    return { ...this.inspect(version), verified: true };
  }
}
