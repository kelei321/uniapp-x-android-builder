import { describe, expect, it } from 'vitest';
import { planSdkSelection } from '../packages/builder-core/dependencies.js';

const fingerprint = '01cd6152fca62d921e5bc059c9c942d2f9ee2c21f4eca7cf715593cd2b94ef3e';
const names = ['app-runtime-release.aar', 'uniad-native-release.aar', 'uni-push-release.aar', 'uni-cloud-client-release.aar', 'unknown.aar'];
describe('reviewed SDK dependency selection', () => {
  it('selects only advertising group members for the reviewed business feature set', () => {
    const result = planSdkSelection(names, fingerprint, ['uni-network'], [], [], '');
    expect(result.excluded).toEqual(['uniad-native-release.aar']);
    expect(result.blockers).toEqual([]);
    expect(result.removedMaven).toEqual([]);
  });
  it('retains all libraries for unknown inventory, feature, plugin or binary dependency', () => {
    expect(planSdkSelection(names, 'unknown', [], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, ['uni-ad'], [], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'unknown', dependencies: [], files: [] }], [], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [{ id: 'uni-installApk', dependencies: [], files: [{ target: 'libs/vendor.aar' }] }], [], '').excluded).toEqual([]);
  });
  it('retains advertising when generated code references optional features', () => {
    expect(planSdkSelection(names, fingerprint, [], [], ['import uts.sdk.modules.DCloudUniAd.IndexKt'], '').excluded).toEqual([]);
    expect(planSdkSelection(names, fingerprint, [], [], ['uniCloud.callFunction()'], '').excluded).toEqual([]);
  });
});
