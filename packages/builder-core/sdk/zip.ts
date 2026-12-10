import { crc32, inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';

export const ZIP_LIMITS = { archive: 512 * 1024 ** 2, entry: 128 * 1024 ** 2, total: 1024 ** 3, count: 10000, paths: 20000 };
export interface ZipEntry {
  name: string;
  directory: boolean;
  size: number;
  compressedSize: number;
  method: number;
  crc: number;
  offset: number;
  end: number;
}

function requireZip(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('Invalid ZIP: ' + message);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeName(bytes: Buffer): string {
  // The 4.87 distribution uses UTF-8 names even without bit 11.
  // Reject ambiguous legacy encodings instead of guessing a code page.
  try { return utf8.decode(bytes).normalize('NFC'); }
  catch { throw new Error('Invalid ZIP: unsupported filename encoding'); }
}

function safeName(name: string): string {
  const path = name.endsWith('/') ? name.slice(0, -1) : name;
  const parts = path.split('/');
  requireZip(path.length > 0 && path.length <= 1024 && parts.length <= 64 &&
    parts.every(part => part.length > 0 && Buffer.byteLength(part, 'utf8') <= 255 && part !== '.' && part !== '..' &&
      !/[<>:"\\|?*\x00-\x1f\x7f]/.test(part) && !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.| *$)/i.test(part)), 'unsafe path: ' + name);
  return path;
}

export function isMetadata(name: string): boolean {
  const parts = name.split('/');
  return parts[0] === '__MACOSX' || parts.some(part => part === '.DS_Store' || part.startsWith('._'));
}

export class ZipArchive {
  readonly entries: readonly ZipEntry[];
  constructor(private readonly bytes: Buffer, options: { caseSensitivePaths?: boolean } = {}) {
    const n = bytes.length;
    requireZip(n >= 22 && n <= ZIP_LIMITS.archive, 'archive size limit');
    let eocd = -1;
    for (let i = n - 22; i >= Math.max(0, n - 65557); i--) {
      if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === n) { eocd = i; break; }
    }
    requireZip(eocd >= 0, 'end record missing');
    const count = bytes.readUInt16LE(eocd + 10);
    const centralSize = bytes.readUInt32LE(eocd + 12);
    const centralOffset = bytes.readUInt32LE(eocd + 16);
    requireZip(bytes.readUInt16LE(eocd + 4) === 0 && bytes.readUInt16LE(eocd + 6) === 0 &&
      bytes.readUInt16LE(eocd + 8) === count && count > 0 && count <= ZIP_LIMITS.count &&
      centralOffset + centralSize === eocd, 'unsupported split/ZIP64 archive or central directory');
    let cursor = centralOffset;
    let total = 0;
    const entries: ZipEntry[] = [];
    const names = new Map<string, { name: string; directory: boolean; explicit: boolean }>();
    const ranges: { start: number; end: number }[] = [];
    let rootDirectorySeen = false;
    for (let i = 0; i < count; i++) {
      requireZip(cursor + 46 <= eocd && bytes.readUInt32LE(cursor) === 0x02014b50, 'central entry');
      const flags = bytes.readUInt16LE(cursor + 8);
      const method = bytes.readUInt16LE(cursor + 10);
      const crc = bytes.readUInt32LE(cursor + 16);
      const compressedSize = bytes.readUInt32LE(cursor + 20);
      const size = bytes.readUInt32LE(cursor + 24);
      const nameLength = bytes.readUInt16LE(cursor + 28);
      const extraLength = bytes.readUInt16LE(cursor + 30);
      const commentLength = bytes.readUInt16LE(cursor + 32);
      const local = bytes.readUInt32LE(cursor + 42);
      const next = cursor + 46 + nameLength + extraLength + commentLength;
      requireZip(next <= eocd && nameLength > 0 && bytes.readUInt16LE(cursor + 34) === 0, 'entry bounds/disk');
      requireZip((flags & ~0x080e) === 0 && (method === 0 || method === 8) &&
        (method !== 0 || (flags & 6) === 0), 'unsupported compression or flags');
      total += size;
      requireZip(size <= ZIP_LIMITS.entry && total <= ZIP_LIMITS.total && compressedSize <= ZIP_LIMITS.entry, 'expanded size limit');
      const raw = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
      const decoded = decodeName(raw);
      const directory = decoded.endsWith('/');
      // Some AARs contain a single, empty ZIP root-directory marker. It is metadata,
      // not an extractable path; ignore only this exact entry while keeping all other
      // absolute paths and traversal forms subject to the normal safety checks.
      const rootDirectory = decoded === '/';
      const name = rootDirectory ? '' : safeName(decoded);
      const mode = (bytes.readUInt32LE(cursor + 38) >>> 16) & 0xf000;
      requireZip(mode === 0 || mode === (directory ? 0x4000 : 0x8000), 'symbolic link or special entry: ' + decoded);
      requireZip(!directory || (size === 0 && crc === 0),
        rootDirectory ? 'root directory payload' : 'directory payload');
      if (rootDirectory) {
        requireZip(!rootDirectorySeen, 'duplicate root directory entry');
        rootDirectorySeen = true;
      } else {
        const parts = name.split('/');
        for (let j = 1; j <= parts.length; j++) {
          const current = parts.slice(0, j).join('/');
          const key = options.caseSensitivePaths ? current : current.toLowerCase();
          const final = j === parts.length;
          const wantedDirectory = !final || directory;
          const prior = names.get(key);
          requireZip(!prior || (prior.name === current && prior.directory && wantedDirectory && !(final && prior.explicit)), 'duplicate or conflicting path: ' + current);
          names.set(key, { name: current, directory: wantedDirectory, explicit: final || Boolean(prior?.explicit) });
          requireZip(names.size <= ZIP_LIMITS.paths, 'expanded path count limit');
        }
      }
      requireZip(local + 30 <= centralOffset && bytes.readUInt32LE(local) === 0x04034b50 &&
        bytes.readUInt16LE(local + 6) === flags && bytes.readUInt16LE(local + 8) === method, 'local header');
      const localNameLength = bytes.readUInt16LE(local + 26);
      const offset = local + 30 + localNameLength + bytes.readUInt16LE(local + 28);
      let end = offset + compressedSize;
      requireZip(end <= centralOffset && localNameLength === nameLength &&
        bytes.subarray(local + 30, local + 30 + localNameLength).equals(raw), 'local name or data bounds');
      if (flags & 8) {
        const signed = end + 4 <= centralOffset && bytes.readUInt32LE(end) === 0x08074b50;
        const descriptor = end + (signed ? 4 : 0);
        requireZip(descriptor + 12 <= centralOffset && bytes.readUInt32LE(descriptor) === crc &&
          bytes.readUInt32LE(descriptor + 4) === compressedSize && bytes.readUInt32LE(descriptor + 8) === size, 'data descriptor');
        end = descriptor + 12;
      } else {
        requireZip(bytes.readUInt32LE(local + 14) === crc && bytes.readUInt32LE(local + 18) === compressedSize &&
          bytes.readUInt32LE(local + 22) === size, 'local sizes/CRC');
      }
      ranges.push({ start: local, end });
      const entry = { name, directory, size, compressedSize, method, crc, offset, end };
      if (rootDirectory) this.read(entry);
      else entries.push(entry);
      cursor = next;
    }
    requireZip(cursor === eocd, 'central directory length');
    ranges.sort((a,b) => a.start - b.start);
    let end = 0;
    for (const range of ranges) { requireZip(range.start >= end, 'overlapping entries'); end = range.end; }
    this.entries = entries;
  }

  read(entry: ZipEntry): Buffer {
    const compressed = this.bytes.subarray(entry.offset, entry.offset + entry.compressedSize);
    const value = entry.method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) });
    requireZip(value.length === entry.size && crc32(value) === entry.crc, 'CRC or size mismatch: ' + entry.name);
    return value;
  }

  file(name: string): Buffer {
    const entry = this.entries.find(item => item.name === name && !item.directory);
    requireZip(entry, 'missing file: ' + name);
    return this.read(entry);
  }
}
