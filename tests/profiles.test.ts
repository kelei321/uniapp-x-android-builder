import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../packages/cli/commands.js';

let root: string;
let registry: string;

function profile(name: string, applicationId: string) {
  const folder = join(root, name);
  mkdirSync(folder);
  const path = join(folder, 'build.jsonc');
  writeFileSync(path, '// local\n' + JSON.stringify({
    project: './src', workspace: './runs', androidSdk: './android', javaHome: './jdk',
    hbuilderx: './hx', applicationId, sdkVersion: '4.87', buildType: 'release',
    signing: { keystore: './private.keystore', keyAlias: 'private-alias' },
  }));
  return path;
}

function ok(...args: string[]) {
  const result = runCli(args, 'test');
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).not.toMatch(/private-alias|private\.keystore/);
  return JSON.parse(result.stdout);
}

function error(...args: string[]) {
  const result = runCli(args, 'test');
  expect(result.exitCode).toBe(1);
  return result.stderr;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uxprofiles-'));
  registry = join(root, 'profiles.json');
  vi.stubEnv('UXBUILDER_PROFILE_HOME', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('local build profiles', () => {
  it('switches across invocations, keeps relative paths scoped and never implicitly selects another project', () => {
    expect(ok('profile', 'list')).toEqual({ current: null, profiles: [] });
    const a = profile('A', 'example.one');
    const b = profile('B', 'example.two');
    ok('profile', 'add', '仓储', '--config', relative(process.cwd(), a));
    ok('profile', 'add', 'shop', '--config', b);
    expect(error('build', '--current')).toContain('No current profile');
    expect(ok('profile', 'use', '仓储')).toMatchObject({ project: join(root, 'A/src'), workspace: join(root, 'A/runs') });
    expect(error('build', '--current')).toContain(join('A', 'src'));
    expect(error('base', 'build', '--profile', 'shop')).toContain(join('B', 'src'));
    expect(error('base', 'install', '--current', '--device', 'serial')).toContain(join('A', 'src'));
    expect(error('build', '--config', b)).toContain(join('B', 'src'));
    expect(ok('profile', 'list').current).toBe('仓储');
    expect(ok('profile', 'use', 'shop').applicationId).toBe('example.two');
    expect(error('build', '--current')).toContain(join('B', 'src'));
    expect(readFileSync(registry, 'utf8')).not.toMatch(/private|signing|example\.two/);
    expect(ok('profile', 'remove', 'shop').current).toBeNull();
    expect(error('base', 'build', '--current')).toContain('No current profile');
    expect(readFileSync(b, 'utf8')).toContain('example.two');
  });

  it('keeps the current selection on failed changes and reads edited or missing configs live', () => {
    const file = profile('A', 'example.one');
    const other = profile('B', 'example.two');
    ok('profile', 'add', 'a', '--config', file);
    ok('profile', 'add', 'b', '--config', other);
    ok('profile', 'use', 'a');
    expect(error('profile', 'add', 'a', '--config', other)).toContain('already exists');
    expect(error('profile', 'use', 'unknown')).toContain('Unknown profile');
    writeFileSync(file, readFileSync(file, 'utf8').replace('example.one', 'example.new'));
    rmSync(other);
    expect(error('profile', 'use', 'b')).toContain('ENOENT');
    expect(ok('profile', 'list')).toMatchObject({ current: 'a', profiles: [
      { name: 'a', applicationId: 'example.new', available: true }, { name: 'b', available: false },
    ] });
    expect(ok('profile', 'remove', 'b').current).toBe('a');
  });

  it('rejects mixed selectors, secrets and corrupt state while keeping direct config builds independent', () => {
    const file = profile('A', 'example.one');
    expect(error('build', '--current', '--config', file)).toContain('Usage');
    expect(error('base', 'install', '--config', file, '--profile', 'a')).toContain('Usage');
    expect(error('profile', 'add', '../a', '--config', file)).toContain('Invalid profile name');
    expect(error('profile', 'add', 'a', '--config', file, '--password', 'secret')).not.toContain('secret');
    writeFileSync(registry, '{broken');
    expect(error('profile', 'add', 'a', '--config', file)).toContain('Invalid profile registry');
    expect(readFileSync(registry, 'utf8')).toBe('{broken');
    expect(error('build', '--config', file)).toContain(join('A', 'src'));
  });
});
