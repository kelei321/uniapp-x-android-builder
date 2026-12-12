import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProfileRegistry } from '../packages/builder-core/profiles.js';
import { editProfile } from '../packages/builder-core/profile-editor.js';
import { readBuildConfig } from '../packages/builder-core/build.js';
import { readOptimizationConfig } from '../packages/builder-core/optimization.js';
import { manage } from '../packages/hbuilderx/profile-worker.js';
import { perform } from '../packages/hbuilderx/worker.js';
import { PNG } from 'pngjs';

let root: string;
let registry: ProfileRegistry;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ux-editor-'));
  vi.stubEnv('UXBUILDER_PROFILE_HOME', join(root, 'profiles'));
  registry = new ProfileRegistry();
  for (const dir of ['project', 'sdk', 'java', 'hx']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'project/manifest.json'), JSON.stringify({
    name: 'Demo', appid: '__UNI__TEST', versionName: '1.2', versionCode: 12, 'uni-app-x': {},
  }));
  for (const name of ['App.uvue', 'main.uts', 'pages.json']) writeFileSync(join(root, 'project', name), '{}');
  writeFileSync(join(root, 'test.jks'), 'synthetic');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function config() {
  return { project: join(root, 'project'), androidSdk: join(root, 'sdk'), javaHome: join(root, 'java'),
    hbuilderx: join(root, 'hx'), workspace: join(root, 'runs'), applicationId: 'example.demo',
    sdkVersion: '4.87', buildType: 'release', signing: { keystore: join(root, 'test.jks'), keyAlias: 'private-alias' } };
}

it('saves, reopens and clears an optional delivery directory', () => {
  const outputDir = join(root, '交付');
  registry.save('demo', { config: { ...config(), outputDir } });
  const saved = editProfile(registry.config('demo'));
  expect(saved.config.outputDir).toBe(outputDir);
  expect(manage({ action: 'list' })).toMatchObject({ profiles: [{ workspace: config().workspace, outputDir }] });
  expect(perform({ action: 'describe', name: 'demo' }, vi.fn())).toMatchObject({ outputDir });
  registry.save('demo', { config: config() }, saved.revision);
  expect(readBuildConfig(registry.config('demo')).outputDir).toBeUndefined();
});

it('previews, saves and resets independent launcher and splash overrides', () => {
  const icon = join(root, 'icon.png'), logo = join(root, 'logo.png');
  const image = new PNG({ width: 192, height: 192, fill: true });
  writeFileSync(icon, PNG.sync.write(image));
  image.data.fill(255);
  writeFileSync(logo, PNG.sync.write(image));
  const launch = { icon, splash: { logo, background: '#FAFAFA' } };
  const preview = manage({ action: 'launch', project: config().project, draft: launch });
  expect(preview).toMatchObject({ sizes: ['72×72', '96×96', '144×144', '192×192'] });
  if (!('icon' in preview) || preview.icon === preview.logo) throw new Error('Expected separate artwork');
  registry.save('demo', { config: { ...config(), launch } });
  const saved = editProfile(registry.config('demo'));
  expect(saved.config.launch).toEqual(launch);
  registry.save('demo', { config: config() }, saved.revision);
  expect(readBuildConfig(registry.config('demo')).launch).toBeUndefined();
});

it('shares a profile with the existing build panel and does not change the default until requested', () => {
  const name = '应用';
  const draft = { config: config(), abiFilters: ['arm64-v8a', 'armeabi-v7a'] };
  expect(manage({ action: 'save', name, draft })).toEqual({ saved: name });
  expect(registry.list().current).toBeNull();
  expect(() => manage({ action: 'save', name, draft })).toThrow('同名');
  const file = registry.config(name);
  const { revision } = editProfile(file);
  expect(perform({ action: 'describe', name }, vi.fn())).toMatchObject({ abi: 'arm64-v8a, armeabi-v7a', minify: true });
  expect(JSON.stringify(manage({ action: 'list' }))).not.toContain('private-alias');
  expect(manage({ action: 'certificate', name, revision })).toEqual({ signing: draft.config.signing });
  expect(manage({ action: 'use', name, revision })).toEqual({ current: name });
  expect(registry.config()).toBe(file);
  manage({ action: 'remove', name, revision });
  expect(registry.list()).toEqual({ profiles: [], current: null });
  expect(existsSync(file)).toBe(true);
  expect(existsSync(draft.config.signing.keystore)).toBe(true);
});

it('preserves shared JSONC, dependency rules and relative paths and rejects stale edits', () => {
  const file = join(root, 'original.jsonc');
  const opt = join(root, 'shared.json');
  const original = '// do not overwrite\n' + JSON.stringify({ ...config(), project: './project', optimizationConfig: './shared.json' });
  const rules = { sdkLibraries: ['lib.aar'], excludeMaven: ['a:b:1'], keepClasses: ['demo.**'], minify: true };
  writeFileSync(file, original);
  writeFileSync(opt, JSON.stringify(rules));
  registry.add('a', file);
  registry.add('b', file);
  registry.use('a');
  const { config: values, revision } = editProfile(file);
  const draft = { config: values, abiFilters: ['x86_64'], minify: true };
  expect(() => registry.save('a', { ...draft, minify: false }, revision)).toThrow('R8');
  registry.save('a', draft, revision);
  const saved = readBuildConfig(registry.config());
  expect(saved.project).toBe(join(root, 'project'));
  expect(readOptimizationConfig(saved.optimizationConfig!)).toEqual({ ...rules, abiFilters: ['x86_64'] });
  expect(registry.config('b')).toBe(file);
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(readFileSync(opt, 'utf8')).toBe(JSON.stringify(rules));
  expect(() => registry.save('a', draft, revision)).toThrow('已变化');
  expect(() => registry.remove('a', revision)).toThrow('已变化');
  writeFileSync(opt, '{}');
  expect(() => registry.save('b', draft, revision)).toThrow('已变化');
});

it('rejects passwords, missing certificates, overlapping output and invalid ABIs before publishing', () => {
  const base = config();
  for (const draft of [
    { config: { ...base, signing: { ...base.signing, password: 'not-for-storage' } } },
    { config: { ...base, signing: { ...base.signing, keystore: join(root, 'missing.jks') } } },
    { config: { ...base, workspace: base.project } },
    { config: { ...base, workspace: root } },
    { config: base, abiFilters: [] }, { config: base, abiFilters: ['mips'] },
    { config: base, abiFilters: ['x86', 'x86'] },
  ]) expect(() => registry.save('bad', draft)).toThrow();
  expect(registry.list().profiles).toEqual([]);
});
