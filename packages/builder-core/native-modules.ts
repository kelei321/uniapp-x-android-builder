import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ADVERTISING_AAR_GROUP } from './dependencies.js';
import { asObject, readObject, type JsonObject } from './jsonc.js';
import type { OptimizationConfig } from './optimization.js';

// 4.87 VDOM: flat SDK archives have no POM. Keep the template's versions and
// Gradle exclusions; never interpolate manifest values into build scripts.
const providers = new Map([
  ['uni-payment', ['alipay', 'wxpay']],
  ['uni-location', ['system', 'tencent']],
  ['uni-map', ['tencent']],
]);
const builtIn = new Set(['uni-event', 'uni-dialogPage', 'uni-getElementById', 'uni-map']);
const dependencies = new Map<string, string[]>([
  ['uni-modal', ['uni-theme', 'uni-getSystemInfo']],
  ['uni-actionSheet', ['uni-theme', 'uni-getSystemInfo']],
  ['uni-camera', ['uni-media']],
  ['uni-media', ['uni-actionSheet']],
  ['uni-chooseMedia', ['uni-media']],
  ['uni-scanCode', ['uni-barcode-scanning']],
  ['uni-barcode-scanning', ['uni-camera']],
  ['uni-previewImage', ['uni-actionSheet', 'uni-getDeviceInfo']],
  ['uni-openDocument', ['uni-fileSystemManager']],
  ['uni-video', ['uni-fileSystemManager']],
  ['uni-live-pusher', ['uni-fileSystemManager', 'uni-network']],
  ['uni-crash', ['uni-storage']],
  ['uni-match-media', ['uni-getDeviceInfo']],
  ['uni-chooseLocation', ['uni-cloud-client', 'uni-map-tencent', 'uni-location', 'uni-getSystemInfo']],
  ['uni-cloud-client', ['uni-websocket', 'uni-storage', 'uni-getAppBaseInfo', 'uni-getDeviceInfo', 'uni-secure-network',
    'uni-modal', 'uni-media', 'uni-prompt', 'uni-network']],
  ['uni-verify', ['uni-network', 'uni-getAppBaseInfo', 'uni-getDeviceInfo', 'uni-prompt']],
  ['uni-ad', ['uni-getSystemInfo']],
]);
const additionalLibraries = new Map<string, readonly string[]>([
  ['uni-canvas', ['uni-canvas-component-release.aar']],
  ['uni-media', ['nativeobj-preview-release.aar']],
  ['uni-previewImage', ['nativeobj-preview-release.aar']],
  ['uni-video', ['ijkplayer.aar', 'videoplayer.aar']],
  ['uni-recorder', ['audio-mp3aac-release.aar']],
  ['uni-live-pusher', ['pldroid-media-streaming-3.1.6.jar']],
  ['uni-ad', ADVERTISING_AAR_GROUP],
  ['uni-cloud-client', ['uni-push-release.aar']],
  ['uni-verify', ['GY-3.2.0.1-release.aar']],
]);
const wechat = 'com.tencent.mm.opensdk:wechat-sdk-android';
const exoplayer = 'com.google.android.exoplayer:exoplayer-core';
const location = 'com.tencent.map.geolocation:TencentLocationSdk-openplatform';
const getui = ['com.getui:gtc-dcloud', 'com.getui:gtsdk'];
const maven = new Map<string, string[]>([
  ['uni-payment-alipay', ['com.alipay.sdk:alipaysdk-android']],
  ['uni-payment-wxpay', [wechat]],
  ['uni-requestMerchantTransfer', [wechat]],
  ['uni-location-tencent', [location]],
  ['uni-map-tencent', ['com.tencent.map:tencent-map-vector-sdk', 'com.tencent.map:sdk-utilities', location]],
  ['uni-camera', ['androidx.camera:camera-core', 'androidx.camera:camera-camera2',
    'androidx.camera:camera-lifecycle', 'androidx.camera:camera-view']],
  ['uni-barcode-scanning', ['com.google.mlkit:barcode-scanning', 'com.github.albfernandez:juniversalchardet']],
  ['uni-createInnerAudioContext', [exoplayer]],
  ['uni-getBackgroundAudioManager', [exoplayer, 'androidx.media:media']],
  ['uni-live-player', ['com.qiniu:qplayer2-core', 'android.arch.lifecycle:extensions', 'com.qiniu:happy-dns']],
  ['uni-live-pusher', ['com.qiniu:happy-dns']],
  ['uni-push', getui],
  ['uni-cloud-client', getui],
  ['uni-ad', ['com.huawei.hms:ads-lite']],
]);

export function sourceModules(root: string, appId: string): JsonObject {
  const path = join(root, 'manifest.json');
  if (!lstatSync(path).isFile()) throw new Error('Unsafe source manifest.json');
  const manifest = readObject(path);
  if (manifest.appid !== appId) throw new Error('Source manifest AppID does not match Android export');
  const android = asObject(manifest['app-android'] ?? {}, 'app-android');
  const distribute = asObject(android.distribute ?? {}, 'app-android.distribute');
  return asObject(distribute.modules ?? {}, 'app-android.distribute.modules');
}

export function resolveNativeModules(source: JsonObject | undefined, exported: JsonObject, plugins: string[],
  available: string[], gradle: string, profile?: OptimizationConfig) {
  const modules = new Set<string>();
  for (const declarations of [source ?? {}, exported]) {
    for (const [name, value] of Object.entries(declarations)) {
      if (!/^[A-Za-z][\w-]*$/.test(name)) throw new Error('Invalid Android module name');
      const options = asObject(value, 'Android module ' + name);
      modules.add(name);
      const supported = providers.get(name);
      if (!supported) continue;
      for (const provider of Object.keys(options)) {
        if (!supported.includes(provider)) throw new Error('Unsupported 4.87 provider: ' + name + '.' + provider);
        asObject(options[provider], name + '.' + provider);
        modules.add(name + '-' + provider);
      }
    }
  }
  for (const [name, choices] of providers) {
    const selected = choices.some(provider => modules.has(name + '-' + provider));
    if (selected) modules.add(name);
    else if (modules.has(name)) throw new Error('Missing 4.87 provider for ' + name + ': ' + choices.join(', '));
  }
  const libraries = new Set<string>();
  const requiredMaven = new Set<string>();
  const coordinates = [...gradle.matchAll(/^[ \t]*implementation[ \t]*\(?[ \t]*['"]([\w.-]+:[\w.-]+:[\w.@-]+)['"]/gm)]
    .map(match => match[1]!);
  // Set iteration visits newly added dependencies once, including shared ones.
  for (const name of modules) {
    if (plugins.includes(name) && !available.includes(name + '-release.aar')) continue;
    for (const dep of dependencies.get(name) ?? []) modules.add(dep);
    const files = [...(additionalLibraries.get(name) ?? [])];
    if (!builtIn.has(name)) files.push(name + '-release.aar');
    if (name === 'uni-facialVerify') {
      files.push('facialRecognitionVerify-support-release.aar', 'Android-AliyunFaceGuard-10049.aar',
        'APSecuritySDK-deepSec-7.0.1.20240415.jiagu.aar',
        ...['base', 'facade', 'face', 'faceaudio', 'facelanguage', 'photinus', 'wishverify']
          .map(part => 'aliyun-' + part + '-2.3.16.1-240418145504.aar'));
    }
    for (const file of files) {
      if (!available.includes(file)) throw new Error('Missing 4.87 SDK dependency for ' + name + ': ' + file);
      libraries.add(file);
    }
    for (const key of maven.get(name) ?? []) {
      const matches = coordinates.filter(dep => dep.startsWith(key + ':'));
      if (!matches.length) throw new Error('Missing 4.87 Maven declaration for ' + name + ': ' + key);
      for (const dep of matches) requiredMaven.add(dep);
    }
  }
  const baseline = profile?.sdkLibraries;
  const addedLibraries = baseline ? [...libraries].filter(file => !baseline.includes(file)).sort() : [];
  const restoredMaven = profile?.excludeMaven.filter(dep => requiredMaven.has(dep)) ?? [];
  // The lower-level P6 command accepts pre-exported resources and a strict allowlist.
  if (source === undefined && (addedLibraries.length || restoredMaven.length)) {
    throw new Error('Explicit optimization excludes required module dependencies: ' + [...addedLibraries, ...restoredMaven].join(', '));
  }
  const optimization = profile && {
    ...profile,
    sdkLibraries: profile.sdkLibraries && [...profile.sdkLibraries, ...addedLibraries],
    excludeMaven: profile.excludeMaven.filter(dep => !requiredMaven.has(dep)),
  };
  return {
    optimization,
    declared: Object.fromEntries([...modules].map(name => [name, true])),
    report: {
      source: Object.keys(source ?? {}).sort(), exported: Object.keys(exported).sort(), resolved: [...modules].sort(),
      sdkLibraries: [...libraries].sort(), requiredMaven: [...requiredMaven].sort(), addedLibraries, restoredMaven,
    },
  };
}
