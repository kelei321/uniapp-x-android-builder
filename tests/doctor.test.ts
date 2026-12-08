import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diagnoseEnvironment } from '../packages/builder-core/doctor.js';

describe('environment diagnosis', () => {
  it('reports missing tools without throwing or downloading', () => {
    const result = diagnoseEnvironment({ env: {}, nodeVersion: '22.16.0' });
    expect(result.ready).toBe(false);
    expect(result.checks.map(check => [check.name, check.ok])).toEqual([['node',true],['java',false],['android-sdk',false],['hbuilderx',false]]);
  });
  it('rejects unsupported Node versions and conflicting SDK variables', () => {
    const result = diagnoseEnvironment({ env: { ANDROID_HOME: '/one', ANDROID_SDK_ROOT: '/two' }, nodeVersion: '20.0.0' });
    expect(result.checks[0]?.ok).toBe(false);
    expect(result.checks[2]?.detail).toContain('disagree');
  });
  it.skipIf(process.platform === 'win32')('detects explicit SDK and HBuilderX paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'uxdoctor-'));
    try {
      mkdirSync(join(root,'platforms'));
      mkdirSync(join(root,'build-tools'));
      writeFileSync(join(root,'cli'), '', { mode: 0o755 });
      const result = diagnoseEnvironment({ env: { ANDROID_HOME: root }, hbuilderx: root });
      expect(result.androidSdk).toMatchObject({ platforms: false, buildTools: false });
      expect(result.checks[2]?.ok).toBe(false);
      expect(result.checks[3]?.ok).toBe(false);
      expect(result.hbuilderx.cli).toBe(join(root,'cli'));
      expect(result.hbuilderx.version).toBeNull();
      expect(result.hbuilderx.installationLayoutFound).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === 'win32')('recognizes complete SDK and HBuilderX installation layout', () => {
    const root = mkdtempSync(join(tmpdir(), 'uxdoctor-'));
    try {
      mkdirSync(join(root, 'platforms', 'android-35'), { recursive: true });
      mkdirSync(join(root, 'build-tools', '35.0.0'), { recursive: true });
      mkdirSync(join(root, 'plugins'));
      writeFileSync(join(root, 'platforms', 'android-35', 'android.jar'), 'fixture');
      writeFileSync(join(root, 'build-tools', '35.0.0', 'aapt2'), 'fixture', { mode: 0o755 });
      writeFileSync(join(root, 'build-tools', '35.0.0', 'apksigner'), 'fixture', { mode: 0o755 });
      writeFileSync(join(root, 'cli'), 'fixture', { mode: 0o755 });
      writeFileSync(join(root, 'HBuilderX'), 'fixture', { mode: 0o755 });
      const result = diagnoseEnvironment({ env: { ANDROID_HOME: root }, hbuilderx: root });
      expect(result.checks[2]?.ok).toBe(true);
      expect(result.checks[3]?.ok).toBe(true);
      expect(result.hbuilderx.version).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === 'win32')('rejects relative PATH and JAVA_HOME without executing discovered programs', () => {
    const root = mkdtempSync(join(tmpdir(), 'uxdoctor-'));
    try {
      mkdirSync(join(root, 'bin'));
      for (const name of ['java', 'javac']) writeFileSync(join(root, 'bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const relativeRoot = relative(process.cwd(), root);
      const fromPath = diagnoseEnvironment({ env: { PATH: join(relativeRoot, 'bin') } });
      const fromHome = diagnoseEnvironment({ env: { JAVA_HOME: relativeRoot } });
      expect(fromPath.java.path).toBeNull();
      expect(fromHome.java.path).toBeNull();
      expect(fromPath.checks[1]?.ok).toBe(false);
      expect(fromHome.checks[1]?.ok).toBe(false);
      const absolute = diagnoseEnvironment({ env: { JAVA_HOME: root } });
      expect(absolute.java.version).toBeNull();
      expect(absolute.checks[1]?.ok).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
