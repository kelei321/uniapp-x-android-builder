import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateApk } from '../packages/builder-core/apk-validation.js';
import type { ApkToolRunner } from '../packages/builder-core/apk-validation.js';
import { apkFixtureFiles, badging, certificate, signatureOutput, zipFixture } from './helpers/apk.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uxapk-'));
  roots.push(root);
  const androidSdk = join(root, 'android'), javaHome = join(root, 'java'), apkPath = join(root, 'release.apk');
  for (const path of ['build-tools/35.0.0/aapt2.exe', 'build-tools/35.0.0/zipalign.exe', 'build-tools/35.0.0/lib/apksigner.jar']) {
    mkdirSync(join(androidSdk, path, '..'), { recursive: true }); writeFileSync(join(androidSdk, path), 'synthetic tool');
  }
  mkdirSync(join(javaHome, 'bin'), { recursive: true }); writeFileSync(join(javaHome, 'bin/java.exe'), 'synthetic java');
  writeFileSync(apkPath, zipFixture(apkFixtureFiles()));
  return { root, apkPath, androidSdk, javaHome, platform: 'win32' as const,
    expected: { applicationId: 'example.release', versionCode: 123, versionName: '1.2.3', buildType: 'release' as const, abiFilters: ['arm64-v8a'] } };
}
function runner(overrides: Record<string, string | Error> = {}, seen: string[] = []): ApkToolRunner {
  return (name, executable, args) => {
    seen.push(name + ': ' + executable + ' ' + args.join(' '));
    const value = overrides[name];
    if (value instanceof Error) throw value;
    if (value !== undefined) return value;
    if (name === 'apk-signature-verify') return signatureOutput;
    if (name === 'apk-badging') return badging();
    if (name === 'apk-manifest') return 'E: manifest\n  E: application\n';
    return 'Verification successful';
  };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

describe('APK deep validation', () => {
  it('requires actual DCloud components and enabled metadata, not just a debuggable APK', () => {
    const f = fixture();
    const options = { ...f, expected: { ...f.expected, buildType: 'debug' as const, debugBase: true } };
    const xml = [
      'E: manifest', '  E: uses-permission (line=1)', '    A: android:name(0x01010003)="android.permission.INTERNET"',
      '  E: uses-permission (line=2)', '    A: android:name(0x01010003)="android.permission.ACCESS_NETWORK_STATE"',
      '  E: application (line=3)', '    E: meta-data (line=4)', '      A: android:name(0x01010003)="DCLOUD_DEBUG"',
      '      A: android:value(0x01010024)=true', '    E: service (line=5)', '      A: android:name(0x01010003)="io.dcloud.debug.WebSocketService"',
      '      A: android:exported(0x01010010)=true', '    E: activity (line=6)', '      A: android:name(0x01010003)="io.dcloud.debug.PullDebugActivity"',
      '      A: android:exported(0x01010010)=true',
    ].join('\n');
    const check = (manifest: string, target = '33') => validateApk(options, runner({
      'apk-manifest': manifest, 'apk-badging': badging().replace('34', target) + 'application-debuggable\n',
    })).validationPassed;
    expect(check(xml)).toBe(true);
    expect(check(xml, '34')).toBe(false);
    for (const marker of ['DCLOUD_DEBUG', 'WebSocketService', 'PullDebugActivity', 'ACCESS_NETWORK_STATE', '=true']) {
      expect(check(xml.replace(marker, 'missing'))).toBe(false);
    }
  });
  it('accepts case-distinct obfuscated Android resource names without extracting them', () => {
    const f = fixture(), files = apkFixtureFiles();
    files['res/9N.9.png'] = Buffer.from('upper-case resource');
    files['res/9n.9.png'] = Buffer.from('lower-case resource');
    writeFileSync(f.apkPath, zipFixture(files));
    expect(validateApk(f, runner())).toMatchObject({ validationPassed: true, zipIntegrityVerified: true, failures: [], pendingValidations: [] });
  });
  it('checks all ZIP entries, native ELF/ABI, DEX, final Manifest, signature and alignment', () => {
    const f = fixture(), seen: string[] = [];
    const report = validateApk(f, runner({}, seen));
    expect(report).toMatchObject({ validationPassed: true, zipIntegrityVerified: true, signingVerified: true, signingCertificateSha256: certificate,
      zipalignVerified: true, manifestVerified: true, packagedAbis: ['arm64-v8a'], dexFiles: ['classes.dex'], pendingValidations: [], failures: [] });
    expect(report.nativeLibraries).toHaveLength(1);
    expect(report.apkSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.apkSize).toBe(readFileSync(f.apkPath).length);
    expect(seen.some(line => line.includes('-c -P 16 -v 4'))).toBe(true);
    expect(seen.some(line => line.includes('java.exe -jar') && line.includes('verify --verbose --print-certs'))).toBe(true);
  });
  it('supports new apksigner scheme-labelled certificate output without conflating public key digests', () => {
    const output = `Number of signers: 1\nV2 Signer: certificate SHA-256 digest: ${certificate}\nV3 Signer: certificate SHA-256 digest: ${certificate}\nV2 Signer: public key SHA-256 digest: ${'cd'.repeat(32)}\n`;
    expect(validateApk(fixture(), runner({ 'apk-signature-verify': output })).signingCertificateSha256).toBe(certificate);
  });
  it.each(['apk-signature-verify', 'apk-zipalign-verify', 'apk-manifest'])('does not mark a failed %s as verified', name => {
    const r = validateApk(fixture(), runner({ [name]: new Error('tool failed') }));
    expect(r.validationPassed).toBe(false);
    expect(r.failures).toContainEqual(expect.stringContaining('tool failed'));
    expect(name === 'apk-signature-verify' ? r.signingVerified : name === 'apk-zipalign-verify' ? r.zipalignVerified : r.manifestVerified).toBe(false);
  });
  it.each(['Verifies', 'Signer #1 certificate SHA-256 digest: broken', signatureOutput.replace('signers: 1', 'signers: 2'),
    signatureOutput.replace('CN=Release Test', 'CN=Android Debug')])('rejects missing, invalid, multiple or debug signer evidence: %s', output => {
    const r = validateApk(fixture(), runner({ 'apk-signature-verify': output }));
    expect(r.validationPassed).toBe(false); expect(r.signingVerified).toBe(false);
  });
  it.each([badging('wrong.package'), badging('example.release', 124), badging('example.release', 123, '2.0'), badging() + 'application-debuggable\n'])('rejects mismatched or debuggable Release Manifest', output => {
    const r = validateApk(fixture(), runner({ 'apk-badging': output }));
    expect(r.validationPassed).toBe(false); expect(r.manifestVerified).toBe(false);
  });
  it('reports missing tools as pending, without inventing successful results', () => {
    const f = fixture(); rmSync(join(f.androidSdk, 'build-tools'), { recursive: true });
    const r = validateApk(f, runner());
    expect(r.zipIntegrityVerified).toBe(true); expect(r.validationPassed).toBe(false);
    expect(r.signingVerified).toBe(false); expect(r.zipalignVerified).toBe(false); expect(r.manifestVerified).toBe(false);
    expect(r.pendingValidations).toEqual(expect.arrayContaining([expect.stringContaining('apksigner'), expect.stringContaining('zipalign'), expect.stringContaining('aapt2')]));
  });
  it('rejects corrupt ZIP payload CRC without executing any Android tool', () => {
    const f = fixture(), bytes = readFileSync(f.apkPath), seen: string[] = [];
    bytes[30 + Buffer.byteLength('AndroidManifest.xml')]! ^= 1; writeFileSync(f.apkPath, bytes);
    const r = validateApk(f, runner({}, seen));
    expect(r.zipIntegrityVerified).toBe(false); expect(r.validationPassed).toBe(false); expect(seen).toEqual([]);
  });
  it.each(['empty', 'missing', 'not-zip'])('rejects %s APK files', kind => {
    const f = fixture();
    if (kind === 'missing') rmSync(f.apkPath); else writeFileSync(f.apkPath, kind === 'empty' ? '' : 'not zip');
    expect(validateApk(f, runner()).zipIntegrityVerified).toBe(false);
  });
  it('rejects ABI mismatch and invalid native ELF headers', () => {
    const f = fixture();
    expect(validateApk({ ...f, expected: { ...f.expected, abiFilters: ['x86_64'] } }, runner()).validationPassed).toBe(false);
    const files = apkFixtureFiles(); files['lib/arm64-v8a/libfixture.so']![18] = 3;
    writeFileSync(f.apkPath, zipFixture(files));
    expect(validateApk(f, runner()).failures).toContainEqual(expect.stringContaining('Invalid native'));
  });
  it.each(['missing', 'header', 'gap'])('rejects %s DEX evidence', kind => {
    const f = fixture(), files = apkFixtureFiles();
    if (kind === 'missing') delete files['classes.dex'];
    if (kind === 'header') files['classes.dex']![0] = 0;
    if (kind === 'gap') files['classes3.dex'] = files['classes.dex']!;
    writeFileSync(f.apkPath, zipFixture(files));
    const r = validateApk(f, runner()); expect(r.zipIntegrityVerified).toBe(true); expect(r.validationPassed).toBe(false);
  });
});
