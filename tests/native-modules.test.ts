import { expect, it } from 'vitest';
import { resolveNativeModules } from '../packages/builder-core/native-modules.js';

it('resolves scanCode through barcode scanning, camera, media and shared UI dependencies', () => {
  const ids = ['scanCode', 'barcode-scanning', 'camera', 'media', 'actionSheet', 'theme', 'getSystemInfo'];
  const files = [...ids.map(id => 'uni-' + id + '-release.aar'), 'nativeobj-preview-release.aar'];
  const coords = ['com.google.mlkit:barcode-scanning:17.2.0', 'com.github.albfernandez:juniversalchardet:2.0.4',
    ...['core', 'camera2', 'lifecycle', 'view'].map(id => 'androidx.camera:camera-' + id + ':1.4.1')];
  const gradle = coords.map(dep => 'implementation "' + dep + '"').join('\n');
  const config = { sdkLibraries: [files[0]!], excludeMaven: [...coords, 'other:module:1'], minify: true };
  const result = resolveNativeModules({}, { 'uni-scanCode': {}, 'uni-media': {} }, [], files, gradle, config);
  expect(result.optimization?.sdkLibraries?.slice().sort()).toEqual([...files].sort());
  expect(result.optimization?.excludeMaven).toEqual(['other:module:1']);
  expect(config.sdkLibraries).toHaveLength(1);
  expect(config.excludeMaven).toHaveLength(7);
  expect(() => resolveNativeModules(undefined, { 'uni-scanCode': {} }, [], files, gradle, config)).toThrow('Explicit optimization');
});

it('combines providers without exposing configuration values or pruning an unoptimized project', () => {
  const files = ['location', 'location-system', 'location-tencent'].map(id => 'uni-' + id + '-release.aar');
  const result = resolveNativeModules({ 'uni-location': { system: {} } }, { 'uni-location': { tencent: { key: 'private-value' } } },
    [], files, "implementation 'com.tencent.map.geolocation:TencentLocationSdk-openplatform:7.5.4.3'");
  expect(result.report.sdkLibraries).toEqual(files);
  expect(result.optimization).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('private-value');
});

it('recognizes compiler built-ins and the verified UTS replacement for uni-installApk', () => {
  const result = resolveNativeModules({}, { 'uni-installApk': {}, 'uni-event': {} }, ['uni-installApk'], [], '');
  expect(result.report.sdkLibraries).toEqual([]);
});

it('rejects malformed or unavailable modules before Gradle execution', () => {
  expect(() => resolveNativeModules({ 'uni-location': [] }, {}, [], [], '')).toThrow('object');
  expect(() => resolveNativeModules({ 'uni-payment': { other: {} } }, {}, [], [], '')).toThrow('provider');
  expect(() => resolveNativeModules({ 'uni-map': {} }, {}, [], [], '')).toThrow('Missing 4.87 provider');
  expect(() => resolveNativeModules({}, { 'uni-unknown': {} }, [], [], '')).toThrow('uni-unknown-release.aar');
  expect(() => resolveNativeModules({}, { 'uni-payment': { wxpay: {} } }, [],
    ['uni-payment-release.aar', 'uni-payment-wxpay-release.aar'], '')).toThrow('wechat-sdk-android');
});
