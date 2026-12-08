import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      expect(result.androidSdk).toMatchObject({ platforms: true, buildTools: true });
      expect(result.hbuilderx.cli).toBe(join(root,'cli'));
      expect(result.hbuilderx.version).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
