import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { crc32 } from 'node:zlib';

const densities = ['hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'] as const;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function validatePng(bytes: Buffer): void {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(signature)) throw new Error('Invalid PNG icon');
  let offset = 8;
  let data = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw new Error('Invalid PNG chunk');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) throw new Error('Invalid PNG icon dimensions');
      const width = bytes.readUInt32BE(offset + 8);
      const height = bytes.readUInt32BE(offset + 12);
      // PNG dimensions are positive 31-bit integers; density does not prescribe pixel size.
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) throw new Error('Invalid PNG icon dimensions');
    }
    if (type === 'IDAT' && length > 0) data = true;
    if (type === 'IEND' && length === 0 && data && end === bytes.length) return;
    offset = end;
  }
  throw new Error('Incomplete PNG icon');
}

/** Stage declared launcher PNGs from a trusted local project root, not the SDK demo. */
export function configureIcons(project: string, iconRoot: string, declarations: Record<string, unknown>) {
  if (!isAbsolute(iconRoot) || !lstatSync(iconRoot).isDirectory()) throw new Error('Absolute icon root directory required');
  const root = realpathSync(iconRoot);
  const rel = relative(realpathSync(project), root);
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) throw new Error('Icon root must be outside the isolated project');
  if (Object.keys(declarations).some(key => !densities.some(density => density === key))) throw new Error('Unsupported icon density');
  const manifestPath = join(project, 'app/src/main/AndroidManifest.xml');
  const xml = readFileSync(manifestPath, 'utf8');
  const icon = /android:icon="@mipmap\/ic_launcher"/g;
  const round = /android:roundIcon="@mipmap\/ic_launcher_round"/g;
  if ([...xml.matchAll(icon)].length !== 1 || [...xml.matchAll(round)].length !== 1) throw new Error('Unexpected SDK icon references');
  const planned = densities.map(density => {
    const declared = declarations[density];
    if (typeof declared !== 'string' || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.png$/i.test(declared)) throw new Error('Invalid or missing icon path: ' + density);
    let source = root;
    const parts = declared.split('/');
    for (const [index, part] of parts.entries()) {
      source = join(source, part);
      const stat = lstatSync(source);
      if (index === parts.length - 1 ? !stat.isFile() || stat.size > 8 * 1024 * 1024 : !stat.isDirectory()) throw new Error('Unsafe icon path: ' + declared);
    }
    const bytes = readFileSync(source);
    validatePng(bytes);
    const target = 'app/src/main/res/mipmap-' + density + '/uxbuilder_launcher.png';
    if (existsSync(join(project, target))) throw new Error('Business icon target already exists');
    return { density, target, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  for (const { target, bytes } of planned) {
    const directory = join(project, target, '..');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(project, target), bytes, { flag: 'wx' });
  }
  writeFileSync(manifestPath, xml.replace(icon, 'android:icon="@mipmap/uxbuilder_launcher"').replace(round, 'android:roundIcon="@mipmap/uxbuilder_launcher"'));
  return planned.map(({ density, target, sha256 }) => ({ density, target, sha256 }));
}
