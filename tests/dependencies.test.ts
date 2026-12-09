import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADVERTISING_AAR_GROUP, planSdkSelection, selectSdkLibraries } from '../packages/builder-core/dependencies.js';

const fingerprint = '16798d4e74f92dbc4068f550632a0231b7becbf8a4c7d98863c6a93adeddd320';
const names = [...ADVERTISING_AAR_GROUP, 'app-runtime-release.aar', 'uni-push-release.aar', 'uni-cloud-client-release.aar'];
describe('SDK dependency retention', () => {
  it('defers advertising pruning even for a matching inventory and known declarations', () => {
    const result = planSdkSelection(names, fingerprint, ['uni-network'], [], [], '');
    expect(result.excluded).toEqual([]);
    expect(result.blockers).toEqual([expect.stringContaining('Advertising dependency pruning deferred')]);
    expect(result.removedMaven).toEqual([]);
    expect(result.retainedMaven).toEqual([]);
  });
  it('retains all libraries for unknown inventory, feature, plugin or binary dependency', () => {
    expect(planSdkSelection(names, 'unknown', [], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, ['uni-ad'], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'unknown', dependencies: [], files: [] }], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'uni-installApk', dependencies: [], files: [{ target: 'libs/vendor.aar' }] }], [], '').excluded).toEqual([]);
  });
  it('preserves both exact and repeated ads-lite declarations', () => {
    const line = '    implementation "com.huawei.hms:ads-lite:13.4.66.300"\n';
    const single = planSdkSelection(names, fingerprint, ['uni-network'], [], [], line);
    expect(single.removedMaven).toEqual([]);
    expect(single.retainedMaven).toEqual(['com.huawei.hms:ads-lite:13.4.66.300']);
    expect(single.appGradle).toBe(line);
    const duplicate = planSdkSelection(names, fingerprint, ['uni-network'], [], [], line + line);
    expect(duplicate.removedMaven).toEqual([]);
    expect(duplicate.retainedMaven).toEqual(['com.huawei.hms:ads-lite:13.4.66.300']);
    expect(duplicate.appGradle).toBe(line + line);
  });
  it('requires the complete reviewed advertising AAR group', () => {
    expect(planSdkSelection(names.filter(name => name !== ADVERTISING_AAR_GROUP[0]), fingerprint, ['uni-network'], [], [], '').excluded).toEqual([]);
  });
  it('retains advertising when generated code references optional features', () => {
    expect(planSdkSelection(names, fingerprint, [], [], ['import uts.sdk.modules.DCloudUniAd.IndexKt'], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [], ['uniCloud.callFunction()'], '').excluded).toEqual([]);
  });
  it.each([
    'import com.bytedance.sdk.openadsdk.TTAdSdk',
    'fun initAd() = Class.forName("com.bytedance.sdk.openadsdk.TTAdSdk")',
    'fun initAd() = Class.forName("com.bytedance." + "sdk.openadsdk.TTAdSdk")',
  ])('retains native dependencies used by a same-name plugin: %s', source => {
    const gradle = '    implementation "com.huawei.hms:ads-lite:13.4.66.300"\n';
    const result = planSdkSelection(names, fingerprint, ['uni-network'],
      [{ id: 'uts-openSchema', dependencies: [], files: [] }], [source], gradle);
    expect(result.excluded).toEqual([]);
    expect(result.removedMaven).toEqual([]);
    expect(result.appGradle).toBe(gradle);
    expect(result.blockers).toEqual([expect.stringContaining('Advertising dependency pruning deferred')]);
  });
  it('reports all SDK libraries as retained without removing or changing files', () => {
    const root = mkdtempSync(join(tmpdir(), 'uxdeps-'));
    try {
      for (const name of names) writeFileSync(join(root, name), 'fixture: ' + name);
      const gradle = '    implementation "com.huawei.hms:ads-lite:13.4.66.300"\n';
      const result = selectSdkLibraries(root, [], [], [], gradle);
      expect(result.excluded).toEqual([]);
      expect(result.retainedSdkLibraries).toEqual([...names].sort());
      expect(result.retainedReason).toContain('advertising dependency pruning deferred');
      expect(result.removedMaven).toEqual([]);
      expect(result.appGradle).toBe(gradle);
      expect(readdirSync(root).sort()).toEqual([...names].sort());
      for (const name of names) expect(readFileSync(join(root, name), 'utf8')).toBe('fixture: ' + name);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
  it('records an explicit P6 runtime selection while retaining compileOnly files', () => {
    const root = mkdtempSync(join(tmpdir(), 'uxdeps-'));
    try {
      for (const name of names) writeFileSync(join(root, name), 'fixture: ' + name);
      const result = selectSdkLibraries(root, [], [], [], '', ['app-runtime-release.aar']);
      expect(result.retainedSdkLibraries).toEqual(['app-runtime-release.aar']);
      expect(result.excluded.map(item => item.path).sort()).toEqual(names.filter(name => name !== 'app-runtime-release.aar').sort());
      expect(result.excluded.every(item => /^[a-f0-9]{64}$/.test(item.sha256))).toBe(true);
      expect(readdirSync(root).sort()).toEqual([...names].sort());
      expect(result.blockers).toEqual([expect.stringContaining('runtime acceptance')]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});
