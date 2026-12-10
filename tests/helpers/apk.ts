import { crc32 } from 'node:zlib';

export function zipFixture(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [path, bytes] of Object.entries(files)) {
    const name = Buffer.from(path), local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(bytes), 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(name.length, 26);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc32(bytes), 16); entry.writeUInt32LE(bytes.length, 20); entry.writeUInt32LE(bytes.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    locals.push(Buffer.concat([local, name, bytes])); central.push(Buffer.concat([entry, name]));
    offset += local.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function apkFixtureFiles(): Record<string, Buffer> {
  const dex = Buffer.alloc(112);
  dex.write('dex\n035\0', 'latin1'); dex.writeUInt32LE(dex.length, 32); dex.writeUInt32LE(112, 36);
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 69, 76, 70, 2, 1]); elf.writeUInt16LE(3, 16); elf.writeUInt16LE(183, 18);
  return { 'AndroidManifest.xml': Buffer.from('synthetic binary manifest; aapt2 is mocked'), 'classes.dex': dex, 'lib/arm64-v8a/libfixture.so': elf };
}

export const certificate = 'ab'.repeat(32);
export const signatureOutput = 'Number of signers: 1\nSigner #1 certificate DN: CN=Release Test\nSigner #1 certificate SHA-256 digest: ' + certificate + '\n';
export function badging(applicationId = 'example.release', versionCode = 123, versionName = '1.2.3') {
  return `package: name='${applicationId}' versionCode='${versionCode}' versionName='${versionName}'\nminSdkVersion:'24'\ntargetSdkVersion:'34'\n`;
}
