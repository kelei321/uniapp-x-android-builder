import { describe, expect, it } from 'vitest';
import { filterRuntimeRegistrations, pruneSampleModules, stripDemoLaunchSchemes, stripDemoPushPlaceholders } from '../packages/builder-core/runtime.js';

const modal = 'uts.sdk.modules.DCloudUniModal.UniModalExtApiPagesRegister';
const camera = 'uts.sdk.modules.DCloudUniCamera.UniCameraExtApiComponentsRegister';
const richText = 'uts.sdk.modules.DCloudUniRichText.UniRichTextElementRegister';
const canvas = 'io.dcloud.canvas.CanvasComponent';
const provider = 'uts.sdk.modules.DCloudUniPaymentAlipay.UniPaymentAlipayProviderImpl';
const wechat = 'uts.sdk.modules.DCloudUniPaymentWxpay.UniPaymentWxpayProviderImpl';
const systemLocation = 'uts.sdk.modules.DCloudUniLocationSystem.UniLocationSystemProviderImpl';
const tencentLocation = 'uts.sdk.modules.DCloudUniLocationTencent.UniLocationTencentProviderImpl';
const hook = 'uts.sdk.modules.DCloudUniShareWithSystem.ShareWithSystemHook';
function field(name: string, entries: unknown[], type = 'String') {
  const value = type === 'String[]' ? '{' + entries.map(entry => JSON.stringify(entry)).join(',') + '}' : JSON.stringify(JSON.stringify(entries));
  return "    buildConfigField '" + type + "', '" + name + "', '" + value.replace(/\\/g, '\\\\') + "'\n";
}
function registrations() {
  return field('UTSEasyCom', [{ class: modal, method: 'register' }, { class: camera, method: 'register' }]) +
    field('UTSRegisterComponents', [{ class: canvas, name: 'canvas' }]) +
    field('UTSRegisterProviders', [
      { class: provider, name: 'alipay', service: 'payment' }, { class: wechat, name: 'wxpay', service: 'payment' },
      { class: systemLocation, name: 'system', service: 'location' }, { class: tencentLocation, name: 'tencent', service: 'location' },
    ]) +
    field('UTSHooksClassArray', [hook], 'String[]') +
    field('UTSEasyCom', [{ class: modal, method: 'register' }, { class: richText, method: 'register' }]);
}

describe('4.87 business runtime configuration', () => {
  it('unlinks known unused demo modules but preserves business UTS and unknown modules', () => {
    const settings = "include ':app'\ninclude ':uniappx'\ninclude ':uts-worker'\ninclude ':uts-openSchema'\ninclude ':custom'\n";
    const dependencies = "dependencies {\n    implementation project(':uts-worker')\n    implementation project(':uts-openSchema')\n    implementation project(':custom')\n}\n";
    const result = pruneSampleModules(settings, dependencies, dependencies, ['uts-openSchema']);
    expect(result.removedModules).toEqual(['uts-worker']);
    for (const text of [result.settings, result.app, result.uni]) {
      expect(text).not.toContain(':uts-worker');
      expect(text).toContain(':uts-openSchema');
      expect(text).toContain(':custom');
    }
    expect(() => pruneSampleModules(settings, "api project(':uts-worker')", '', [])).toThrow('Unsupported SDK sample module reference');
  });
  it('selects declared registrations and deduplicates EasyCom while retaining base components', () => {
    const result = filterRuntimeRegistrations(registrations(), { 'uni-modal': {} });
    expect(result.retained).toEqual({
      UTSEasyCom: [modal, richText], UTSRegisterComponents: [canvas], UTSRegisterProviders: [], UTSHooksClassArray: [],
    });
    expect(result.gradle.match(/buildConfigField 'String', 'UTSEasyCom'/g)).toHaveLength(1);
    expect(result.gradle).not.toContain(camera);
    expect(result.gradle).not.toContain(provider);
    expect(result.gradle).not.toContain(hook);
    const declared = filterRuntimeRegistrations(registrations(), { 'uni-payment': { alipay: {} }, 'uni-shareWithSystem': {} });
    expect(declared.retained.UTSRegisterProviders).toEqual([provider]);
    expect(declared.retained.UTSHooksClassArray).toEqual([hook]);
    const selected = filterRuntimeRegistrations(registrations(), { 'uni-payment-wxpay': true, 'uni-location-system': true });
    expect(selected.retained.UTSRegisterProviders).toEqual([wechat, systemLocation]);
    expect(selected.gradle).not.toContain(tencentLocation);
  });
  it('rejects unknown registrations or incomplete template constants', () => {
    expect(() => filterRuntimeRegistrations(registrations().replace(modal, 'example.Unknown'), {})).toThrow('Unknown SDK runtime registration');
    expect(() => filterRuntimeRegistrations('', {})).toThrow('Unexpected SDK runtime registration');
  });
  it('removes only the known demo scheme proxy', () => {
    const xml = '<manifest><application><activity android:name=".Main"/>' +
      '<activity android:name="io.dcloud.uniapp.UniLaunchProxyActivity" android:exported="true">' +
      '<intent-filter><action android:name="android.intent.action.VIEW"/>' +
      '<category android:name="android.intent.category.DEFAULT"/><category android:name="android.intent.category.BROWSABLE"/>' +
      '<data android:scheme="hellouniappx"></data><data android:scheme="uniappxhello"></data></intent-filter>' +
      '</activity></application></manifest>';
    expect(stripDemoLaunchSchemes(xml)).toBe('<manifest><application><activity android:name=".Main"/></application></manifest>');
    expect(() => stripDemoLaunchSchemes(xml.replace('uniappxhello', 'custom'))).toThrow('Unexpected SDK demo scheme');
  });
  const wrap = (body: string) => '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application>' + body + '</application></manifest>';
  const demo = (name: string) => '<meta-data android:name="' + name + '" android:value="111" tools:replace="android:value"/>';
  const real = (name: string) => '<meta-data android:name="' + name + '" android:value="valid-config" tools:replace="android:value"/>';
  const marker = (name: string) => '<meta-data android:name="' + name + '" tools:node="remove"/>';
  const keys = ['PUSH_APPID', 'GETUI_APPID', 'GY_APP_ID'];
  it('cleans all 14 SDK demo values and blocks only the three actual AAR placeholders', () => {
    const demoKeys = [...keys, 'MIPUSH_APPID', 'MIPUSH_APPKEY', 'MEIZUPUSH_APPID', 'MEIZUPUSH_APPKEY',
      'OPPOPUSH_APPKEY', 'OPPOPUSH_APPSECRET', 'com.huawei.hms.client.appid', 'com.vivo.push.app_id',
      'com.hihonor.push.app_id', 'dcloud_unipush_auto_notification', 'com.vivo.push.api_key'];
    const result = stripDemoPushPlaceholders(wrap(demoKeys.map(demo).join('')), {});
    expect(result).not.toContain('android:value="111"');
    expect(result.match(/tools:node="remove"/g)).toHaveLength(3);
    for (const key of keys) expect(result).toContain(marker(key));
    expect(result.match(/xmlns:tools=/g)).toHaveLength(1);
    expect(stripDemoPushPlaceholders(result, {})).toBe(result);
  });
  it('adds exact removal markers even when the original demo metadata is absent', () => {
    const xml = wrap('<activity android:name=".Main"/>').replace('<manifest ', '<manifest xmlns:tools="http://schemas.android.com/tools" ');
    const result = stripDemoPushPlaceholders(xml, {});
    expect(result).toContain('<activity android:name=".Main"/>');
    for (const key of keys) expect(result).toContain(marker(key));
    expect(result.match(/xmlns:tools=/g)).toHaveLength(1);
  });
  it('preserves configured values, unrelated metadata, nested components, comments and applicationId', () => {
    const other = demo('example.other');
    const nested = '<activity android:name=".A">' + demo('PUSH_APPID') + '</activity>';
    const comment = '<!-- ' + demo('GETUI_APPID') + ' -->';
    const provider = '<provider android:authorities="$'+'{applicationId}.example"/>';
    const config = real('PUSH_APPID');
    const result = stripDemoPushPlaceholders(wrap(other + nested + comment + provider + config + demo('GETUI_APPID')), {});
    for (const item of [other, nested, comment, provider, config]) expect(result).toContain(item);
    expect(result).not.toContain(marker('PUSH_APPID'));
    expect(result).toContain(marker('GETUI_APPID'));
    expect(result).toContain(marker('GY_APP_ID'));
  });
  it('preserves enabled push and verification values independently', () => {
    const push = stripDemoPushPlaceholders(wrap(real('PUSH_APPID') + demo('GETUI_APPID') + demo('GY_APP_ID')), { 'uni-push': {} });
    expect(push).toContain(real('PUSH_APPID'));
    expect(push).not.toContain(marker('PUSH_APPID'));
    expect(push).toContain(marker('GETUI_APPID'));
    expect(push).toContain(marker('GY_APP_ID'));
    const verify = stripDemoPushPlaceholders(wrap(demo('PUSH_APPID') + real('GETUI_APPID') + real('GY_APP_ID')), { 'uni-verify': {} });
    expect(verify).toContain(marker('PUSH_APPID'));
    expect(verify).toContain(real('GETUI_APPID'));
    expect(verify).toContain(real('GY_APP_ID'));
    const both = stripDemoPushPlaceholders(wrap(keys.map(real).join('')), { 'uni-push': {}, 'uni-verify': {} });
    for (const key of keys) {
      expect(both).toContain(real(key));
      expect(both).not.toContain(marker(key));
    }
  });
  it('fails closed for enabled modules without valid values instead of using demo or empty placeholders', () => {
    expect(() => stripDemoPushPlaceholders(wrap(demo('PUSH_APPID')), { 'uni-push': {} })).toThrow('explicit valid PUSH_APPID');
    expect(() => stripDemoPushPlaceholders(wrap(demo('GETUI_APPID')), { 'uni-verify': {} })).toThrow('explicit valid GETUI_APPID');
    expect(() => stripDemoPushPlaceholders(wrap(real('GETUI_APPID')), { 'uni-verify': {} })).toThrow('explicit valid GY_APP_ID');
    expect(() => stripDemoPushPlaceholders(wrap(real('PUSH_APPID').replace('valid-config', '')), { 'uni-push': {} })).toThrow('explicit valid PUSH_APPID');
    expect(() => stripDemoPushPlaceholders(wrap(real('PUSH_APPID').replace('valid-config', '$'+'{PUSH_APPID}')), { 'uni-push': {} })).toThrow('explicit valid PUSH_APPID');
  });
  it('preserves existing resource metadata and rejects duplicate keys or a conflicting tools namespace', () => {
    const config = '<meta-data android:name="PUSH_APPID" android:resource="@string/appid"/>';
    const result = stripDemoPushPlaceholders(wrap(config), {});
    expect(result).toContain(config);
    expect(result).not.toContain(marker('PUSH_APPID'));
    expect(() => stripDemoPushPlaceholders(wrap(demo('PUSH_APPID') + real('PUSH_APPID')), {})).toThrow('Unexpected SDK push metadata');
    expect(() => stripDemoPushPlaceholders(wrap('').replace('<manifest ', '<manifest xmlns:tools="wrong" '), {})).toThrow('Unexpected SDK tools namespace');
  });
});
