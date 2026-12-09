import { describe, expect, it } from 'vitest';
import { ADVERTISING_AAR_GROUP, planSdkSelection } from '../packages/builder-core/dependencies.js';

const fingerprint = '16798d4e74f92dbc4068f550632a0231b7becbf8a4c7d98863c6a93adeddd320';
const names = [...ADVERTISING_AAR_GROUP, 'app-runtime-release.aar', 'uni-push-release.aar', 'uni-cloud-client-release.aar'];
describe('reviewed SDK dependency selection', () => {
  it('selects only advertising group members for the reviewed business feature set', () => {
    const result = planSdkSelection(names, fingerprint, ['uni-network'], [], [], '');
    expect(result.excluded).toEqual([...ADVERTISING_AAR_GROUP]);
    expect(result.excluded).toHaveLength(24);
    expect(result.blockers).toEqual([]);
    expect(result.removedMaven).toEqual([]);
    expect(result.retainedMaven).toEqual([]);
  });
  it('retains all libraries for unknown inventory, feature, plugin or binary dependency', () => {
    expect(planSdkSelection(names, 'unknown', [], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, ['uni-ad'], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'unknown', dependencies: [], files: [] }], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'uni-installApk', dependencies: [], files: [{ target: 'libs/vendor.aar' }] }], [], '').excluded).toEqual([]);
  });
  it('removes only one exact ads-lite declaration and preserves ambiguous declarations', () => {
    const line = '    implementation "com.huawei.hms:ads-lite:13.4.66.300"\\n';
    const single = planSdkSelection(names, fingerprint, ['uni-network'], [], [], line);
    expect(single.removedMaven).toEqual(['com.huawei.hms:ads-lite:13.4.66.300']);
    expect(single.appGradle).toBe('');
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
});
