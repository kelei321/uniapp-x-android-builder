import { describe, expect, it } from 'vitest';
import { filterRuntimeRegistrations, pruneSampleModules, stripDemoLaunchSchemes, stripDemoPushPlaceholders } from '../packages/builder-core/runtime.js';

const modal = 'uts.sdk.modules.DCloudUniModal.UniModalExtApiPagesRegister';
const camera = 'uts.sdk.modules.DCloudUniCamera.UniCameraExtApiComponentsRegister';
const richText = 'uts.sdk.modules.DCloudUniRichText.UniRichTextElementRegister';
const canvas = 'io.dcloud.canvas.CanvasComponent';
const provider = 'uts.sdk.modules.DCloudUniPaymentAlipay.UniPaymentAlipayProviderImpl';
const hook = 'uts.sdk.modules.DCloudUniShareWithSystem.ShareWithSystemHook';
function field(name: string, entries: unknown[], type = 'String') {
  const value = type === 'String[]' ? '{' + entries.map(entry => JSON.stringify(entry)).join(',') + '}' : JSON.stringify(JSON.stringify(entries));
  return "    buildConfigField '" + type + "', '" + name + "', '" + value.replace(/\\/g, '\\\\') + "'\n";
}
function registrations() {
  return field('UTSEasyCom', [{ class: modal, method: 'register' }, { class: camera, method: 'register' }]) +
    field('UTSRegisterComponents', [{ class: canvas, name: 'canvas' }]) +
    field('UTSRegisterProviders', [{ class: provider, name: 'alipay', service: 'payment' }]) +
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
  it('removes only known push placeholders and refuses unsupported business push configuration', () => {
    const demo = '<meta-data android:name="GETUI_APPID" android:value="111" tools:replace="android:value"/>';
    const other = '<meta-data android:name="example.other" android:value="111" tools:replace="android:value"/>';
    const real = '<meta-data android:name="PUSH_APPID" android:value="real-value" tools:replace="android:value"/>';
    expect(stripDemoPushPlaceholders(demo + other + real, {})).toBe(other + real);
    expect(() => stripDemoPushPlaceholders(demo, { 'uni-push': {} })).toThrow('not supported');
  });
});
