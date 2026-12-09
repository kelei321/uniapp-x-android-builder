import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// Exact 4.87 build 14196 inventory reviewed for inter-library references.
// Retain the entire inventory on any mismatch, including additional vendor binaries.
const reviewedInventories = new Set([
  // SHA256 of all 109 AAR + 1 JAR names and contents in the supplied 4.87 build 14196 SDK archive.
  '16798d4e74f92dbc4068f550632a0231b7becbf8a4c7d98863c6a93adeddd320',
]);
export const ADVERTISING_AAR_GROUP = [
  'Baidu_MobAds_SDK.aar', 'Funlink_2.8.8_76006310_release.aar',
  'Funlink_adapter_uniad_2.8.4_74659082_release.aar', 'GDTSDK.unionNormal.aar',
  'YmDCloudymSdk20240617.aar', 'adalliance_adn_sdk.3.14.9.aar',
  'beizi_fusion_sdk_5.2.2.0.aar', 'ks_adsdk-ad.aar', 'octopus_ad_sdk_2.5.10.5.aar',
  'open_ad_sdk.aar', 'uni-ad-release.aar', 'uni-ad-splash-release.aar',
  'uniad-bd-release.aar', 'uniad-custom-yt-release.aar', 'uniad-gdt-release.aar',
  'uniad-gromore-release.aar', 'uniad-hw-release.aar', 'uniad-ks-release.aar',
  'uniad-native-release.aar', 'uniad-sgm-release.aar', 'uniad-zy-release.aar',
  'uniad_bz_adapter_5.2.2.0.aar', 'wind-common.aar', 'windAd.aar',
] as const;
const knownModules = new Set([
  'uni-getSystemInfo', 'uni-network', 'uni-getAppBaseInfo', 'uni-event', 'uni-exit',
  'uni-getDeviceInfo', 'uni-prompt', 'uni-storage', 'uni-dialogPage', 'uni-modal',
  'uni-getElementById',
]);
const knownPlugins = new Set(['uni-installApk', 'uts-openSchema', 'kux-mlkit-scancode']);
const knownDependencies = new Set([
  'androidx.camera:camera-camera2:1.2.1', 'androidx.camera:camera-core:1.2.1',
  'androidx.camera:camera-lifecycle:1.2.1', 'androidx.camera:camera-view:1.2.1',
  'com.google.mlkit:barcode-scanning:17.2.0', 'androidx.constraintlayout:constraintlayout:1.1.0',
  'androidx.databinding:databinding-runtime:7.4.0', 'androidx.recyclerview:recyclerview:1.0.0',
  'androidx.activity:activity:1.2.0', 'androidx.appcompat:appcompat:1.1.0',
]);

export function planSdkSelection(names: readonly string[], fingerprint: string, modules: readonly string[],
  plugins: readonly { id: string; dependencies: readonly string[]; files: readonly { target: string }[] }[],
  sourceTexts: readonly string[], appGradle: string) {
  const blockers: string[] = [];
  if (!reviewedInventories.has(fingerprint)) blockers.push('Unreviewed SDK binary inventory');
  if (modules.some(name => !knownModules.has(name))) blockers.push('Unreviewed business module');
  if (plugins.some(plugin => !knownPlugins.has(plugin.id) || plugin.dependencies.some(dep => !knownDependencies.has(dep)) ||
      plugin.files.some(file => file.target.startsWith('libs/')))) blockers.push('Unreviewed UTS plugin or binary dependency');
  if (sourceTexts.some(source => /DCloudUniAd|DCloudUniPush|DCloudUniCloud|io[./]dcloud[./](?:openapi|uniapp[./]splash)|com[./](?:getui|igexin)|\b(?:uniCloud|createRewardedVideoAd|createInterstitialAd|getPushClientId|onPushMessage)\b/i.test(source))) {
    blockers.push('Business source references optional advertising, push or cloud functionality');
  }
  // Keep uni-cloud-client and uni-push together: cloud has a reflective dependency on push.
  // Keep shared Getui/verification libraries until their Maven closure is reviewed.
  const missingAdvertisingLibraries = ADVERTISING_AAR_GROUP.filter(name => !names.includes(name));
  if (missingAdvertisingLibraries.length) blockers.push('Incomplete reviewed advertising dependency group');
  const excluded = blockers.length ? [] : [...ADVERTISING_AAR_GROUP];
  const coordinate = 'com.huawei.hms:ads-lite:13.4.66.300';
  const line = /^[ \t]*implementation "com\.huawei\.hms:ads-lite:13\.4\.66\.300"[ \t]*\r?\n/gm;
  const matches = [...appGradle.matchAll(line)].length;
  const removedMaven = excluded.length === ADVERTISING_AAR_GROUP.length && matches === 1 ? [coordinate] : [];
  const retainedMaven = matches > 0 && removedMaven.length === 0 ? [coordinate] : [];
  return { excluded, blockers, removedMaven, retainedMaven, appGradle: removedMaven.length ? appGradle.replace(line, '') : appGradle };
}

export function selectSdkLibraries(libRoot: string, modules: readonly string[],
  plugins: Parameters<typeof planSdkSelection>[3], sourceTexts: readonly string[], appGradle: string) {
  const names = readdirSync(libRoot).filter(name => /\.(aar|jar)$/i.test(name)).sort();
  const hashes = new Map(names.map(name => [name, createHash('sha256').update(readFileSync(join(libRoot, name))).digest('hex')]));
  const fingerprint = createHash('sha256').update(names.map(name => name + '\0' + hashes.get(name) + '\n').join('')).digest('hex');
  const plan = planSdkSelection(names, fingerprint, modules, plugins, sourceTexts, appGradle);
  const excluded = plan.excluded.map(name => ({ path: 'SDK/libs/' + name, sha256: hashes.get(name)!, reason: 'Exact reviewed SDK inventory; business has no declared or source-level ad feature; app-runtime AOLFeature reflection is guarded by Exception handling' }));
  const excludedNames = new Set<string>(plan.excluded);
  for (const name of plan.excluded) rmSync(join(libRoot, name));
  return { ...plan, excluded, fingerprint, retainedSdkLibraries: names.filter(name => !excludedNames.has(name)),
    retainedReason: 'Core, business and unreviewed dependencies retained; cloud/push and shared Getui verification dependencies retained pending closure review' };
}
