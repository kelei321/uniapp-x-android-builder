import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assembleBusinessResources } from '../packages/builder-core/assembly.js';

const roots: string[] = [];
const id = '__UNI__TEST123';
function put(root: string, path: string, content: string | Buffer) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'uxassembly-'));
  roots.push(root);
  const output = join(root, 'app-android');
  const workspace = join(root, 'workspaces');
  const manifest = { id, version: { name: '1.2.3', code: '123' }, 'uni-app-x': { compilerVersion: '4.87' } };
  put(output, id + '/www/manifest.json', JSON.stringify(manifest));
  put(output, id + '/www/static/icon.png', Buffer.from([0, 255, 12, 42]));
  put(output, 'uniappx/app-android/src/index.kt', 'package uni.UNITEST123\nfun main() {}');
  put(output, 'uniappx/app-android/src/pages/home.kt', 'package uni.UNITEST123\nclass Home');
  put(output, 'uni_modules/demo-plugin/utssdk/app-android/src/index.kt', 'package uts.sdk.modules.demoPlugin');
  return { root, output, workspace, manifest };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('4.87 business resource assembly', () => {
  it('stages only application files at native project-relative paths with original hashes', () => {
    const f = fixture();
    const result = assembleBusinessResources(f);
    expect(result).toMatchObject({ passed: true, buildReady: false, appId: id, versionName: '1.2.3', versionCode: 123,
      compilerVersion: '4.87', packageName: 'uni.UNITEST123', resourceCount: 2, kotlinCount: 2, pendingPlugins: ['demo-plugin'] });
    expect(readFileSync(join(result.overlay, 'uniappx/src/main/assets/apps', id, 'www/static/icon.png'))).toEqual(Buffer.from([0, 255, 12, 42]));
    expect(readFileSync(join(result.overlay, 'uniappx/src/main/java/pages/home.kt'), 'utf8')).toBe('package uni.UNITEST123\nclass Home');
    expect(existsSync(join(result.overlay, 'uni_modules'))).toBe(false);
    expect(existsSync(join(result.overlay, 'uniappx/src/main/assets/apps/__UNI__HelloUniAppX'))).toBe(false);
    expect(result.files.every(file => /^[a-f0-9]{64}$/.test(file.sha256))).toBe(true);
    expect(JSON.parse(readFileSync(join(result.workspace, 'assembly-report.json'), 'utf8'))).toEqual(result);
    expect(readFileSync(join(f.output, id, 'www/static/icon.png'))).toEqual(Buffer.from([0, 255, 12, 42]));
    const repeat = assembleBusinessResources(f);
    expect(repeat.workspace).not.toBe(result.workspace);
    expect(repeat.files).toEqual(result.files);
  });
  it('rejects mismatched compiler and identity', () => {
    const f = fixture();
    put(f.output, id + '/www/manifest.json', JSON.stringify({ ...f.manifest, 'uni-app-x': { compilerVersion: '4.81' } }));
    expect(() => assembleBusinessResources(f)).toThrow('compiler version mismatch');
    put(f.output, id + '/www/manifest.json', JSON.stringify({ ...f.manifest, id: '__UNI__OTHER' }));
    expect(() => assembleBusinessResources(f)).toThrow('identity mismatch');
    expect(existsSync(f.workspace)).toBe(false);
  });
  it('rejects invalid version, multiple AppIDs and missing entry', () => {
    const f = fixture();
    put(f.output, id + '/www/manifest.json', JSON.stringify({ ...f.manifest, version: { name: '1', code: '-1' } }));
    expect(() => assembleBusinessResources(f)).toThrow('Invalid exported application version');
    put(f.output, id + '/www/manifest.json', JSON.stringify(f.manifest));
    mkdirSync(join(f.output, '__UNI__OTHER'));
    expect(() => assembleBusinessResources(f)).toThrow('exactly one');
    rmSync(join(f.output, '__UNI__OTHER'), { recursive: true });
    rmSync(join(f.output, 'uniappx/app-android/src/index.kt'));
    expect(() => assembleBusinessResources(f)).toThrow('Missing Kotlin entry');
  });
  it('rejects a mismatched entry package and unsupported source file', () => {
    const f = fixture();
    put(f.output, 'uniappx/app-android/src/index.kt', 'package uni.UNIOTHER\n');
    expect(() => assembleBusinessResources(f)).toThrow('entry package');
    put(f.output, 'uniappx/app-android/src/index.kt', 'package uni.UNITEST123\n');
    put(f.output, 'uniappx/app-android/src/unknown.java', 'class Unknown {}');
    expect(() => assembleBusinessResources(f)).toThrow('Unsupported application source artifact');
  });
  it('rejects workspaces overlapping the input', () => {
    const f = fixture();
    expect(() => assembleBusinessResources({ ...f, workspace: join(f.output, 'nested') })).toThrow('separate');
    expect(() => assembleBusinessResources({ ...f, workspace: f.root })).toThrow('separate');
  });
});
