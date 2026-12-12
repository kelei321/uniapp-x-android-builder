const sampleModules = new Set([
  'test-invoke-network-api', 'uni-getbatteryinfo', 'uts-openSchema', 'uts-progressNotification',
  'app-comm', 'uts-get-native-view', 'uni-stat', 'native-button', 'native-time-picker',
  'uni-openLocation', 'uts-button', 'uni-usercapturescreen', 'uts-worker',
]);

/** Unlink only known demo modules that were not exported by the business compiler. */
export function pruneSampleModules(settings: string, app: string, uni: string, plugins: readonly string[]) {
  const active = new Set(plugins);
  const removed = new Set<string>();
  settings = settings.replace(/^[ \t]*include\s+(['"]):([A-Za-z0-9_-]+)\1[ \t]*\r?\n?/gm, (line, _quote: string, id: string) => {
    if (!sampleModules.has(id) || active.has(id)) return line;
    removed.add(id);
    return '';
  });
  const prune = (text: string) => text.replace(/^[ \t]*implementation\s+project\(\s*(['"]):([A-Za-z0-9_-]+)\1\s*\)[ \t]*\r?\n?/gm,
    (line, _quote: string, id: string) => removed.has(id) ? '' : line);
  app = prune(app);
  uni = prune(uni);
  for (const id of removed) {
    const reference = new RegExp("['\"]:" + id + "['\"]");
    if ([settings, app, uni].some(text => reference.test(text))) throw new Error('Unsupported SDK sample module reference: ' + id);
  }
  return { settings, app, uni, removedModules: [...removed].sort() };
}

// Retain base component registrations independently of optional API declarations.
const registrationModules: Readonly<Record<string, readonly string[]>> = {
  'uts.sdk.modules.DCloudUniActionSheet.UniActionSheetExtApiPagesRegister': ['uni-actionSheet'],
  'uts.sdk.modules.DCloudUniModal.UniModalExtApiPagesRegister': ['uni-modal'],
  'uts.sdk.modules.DCloudUniRichText.UniRichTextElementRegister': [],
  'uts.sdk.modules.DCloudUniMapTencent.UniMapTencentExtApiComponentsRegister': ['uni-map', 'uni-map-tencent'],
  'uts.sdk.modules.DCloudUniCamera.UniCameraExtApiComponentsRegister': ['uni-camera'],
  'uts.sdk.modules.DCloudUniChooseLocation.UniChooseLocationExtApiPagesRegister': ['uni-chooseLocation'],
  'uts.sdk.modules.DCloudUniVerify.UniVerifyExtApiPagesRegister': ['uni-verify'],
  'uts.sdk.modules.DCloudUniScanCode.UniScanCodeExtApiPagesRegister': ['uni-scanCode'],
  'uts.sdk.modules.DCloudUniPreviewImage.UniPreviewImageExtApiPagesRegister': ['uni-previewImage'],
  'uts.sdk.modules.DCloudUniLivePlayer.UniLivePlayerExtApiComponentsRegister': ['uni-live-player'],
  'uts.sdk.modules.DCloudUniLivePusher.UniLivePusherExtApiComponentsRegister': ['uni-live-pusher'],
  'io.dcloud.canvas.CanvasComponent': [],
  'uts.sdk.modules.DCloudUniAd.AdComponent': ['uni-ad'],
  'uts.sdk.modules.DCloudUniVideo.VideoComponent': ['uni-video'],
  'uts.sdk.modules.DCloudUniPaymentAlipay.UniPaymentAlipayProviderImpl': ['uni-payment-alipay'],
  'uts.sdk.modules.DCloudUniPaymentWxpay.UniPaymentWxpayProviderImpl': ['uni-payment-wxpay'],
  'uts.sdk.modules.DCloudUniLocationSystem.UniLocationSystemProviderImpl': ['uni-location-system'],
  'uts.sdk.modules.DCloudUniLocationTencent.UniLocationTencentProviderImpl': ['uni-location-tencent'],
  'uts.sdk.modules.DCloudUniShareWithSystem.ShareWithSystemHook': ['uni-shareWithSystem'],
  'uts.sdk.modules.DCloudUniOpenDocument.UniOpenDocumentHookProxy': ['uni-openDocument'],
  'uts.sdk.modules.DCloudUniBarcodeScanning.AppHookProxy': ['uni-scanCode', 'uni-barcode-scanning'],
};

/** Parse only the SDK's concatenated single-quoted constants; never evaluate Gradle code. */
export function filterRuntimeRegistrations(gradle: string, declared: Record<string, unknown>) {
  const enabled = new Set(Object.keys(declared));
  for (const name of ['uni-payment', 'uni-location']) {
    const options = declared[name];
    if (options && typeof options === 'object') {
      for (const provider of Object.keys(options)) enabled.add(name + '-' + provider);
    }
  }
  const retained: Record<string, string[]> = {};
  for (const [field, type, expected] of [
    ['UTSEasyCom', 'String', 2], ['UTSRegisterComponents', 'String', 1],
    ['UTSRegisterProviders', 'String', 1], ['UTSHooksClassArray', 'String[]', 1],
  ] as const) {
    const header = new RegExp("^[ \\t]*buildConfigField[ \\t]+'" + type.replace(/[\[\]]/g, '\\$&') + "'[ \\t]*,[ \\t]*'" + field + "'[ \\t]*,[ \\t]*", 'gm');
    const literal = "'(?:[^'\\\\\\r\\n]|\\\\[\\\\\"'])*'";
    const pattern = new RegExp(header.source + '(' + literal + '(?:[ \\t]*\\+[ \\t]*\\r?\\n[ \\t]*' + literal + ')*)[ \\t]*(?=\\r?$)', 'gm');
    const matches = [...gradle.matchAll(pattern)];
    if (matches.length !== expected || [...gradle.matchAll(header)].length !== expected) throw new Error('Unexpected SDK runtime registration: ' + field);
    const entries = new Map<string, string | Record<string, unknown>>();
    for (const match of matches) {
      const value = [...match[1]!.matchAll(new RegExp(literal, 'g'))].map(part => part[0].slice(1, -1).replace(/\\([\\"'])/g, '$1')).join('');
      const parsed: unknown = type === 'String[]' ? JSON.parse('[' + value.slice(1, -1) + ']') : JSON.parse(JSON.parse(value) as string);
      if (!Array.isArray(parsed) || (type === 'String[]' && (!value.startsWith('{') || !value.endsWith('}')))) throw new Error('Invalid SDK runtime constant: ' + field);
      for (const entry of parsed as unknown[]) {
        const className = typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' && 'class' in entry ? entry.class : undefined;
        if (typeof className !== 'string' || !Object.hasOwn(registrationModules, className)) throw new Error('Unknown SDK runtime registration: ' + String(className));
        const rule = registrationModules[className]!;
        if (rule.length && !rule.some(name => enabled.has(name))) continue;
        if (entries.has(className) && JSON.stringify(entries.get(className)) !== JSON.stringify(entry)) throw new Error('Conflicting SDK runtime registration: ' + className);
        entries.set(className, entry as string | Record<string, unknown>);
      }
    }
    const items = [...entries.values()];
    const value = type === 'String[]' ? '{' + items.map(item => JSON.stringify(item)).join(',') + '}' : JSON.stringify(JSON.stringify(items));
    const escaped = value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    let first = true;
    gradle = gradle.replace(pattern, () => {
      if (!first) return '';
      first = false;
      return "        buildConfigField '" + type + "', '" + field + "', '" + escaped + "'";
    });
    retained[field] = [...entries.keys()];
  }
  return { gradle, retained };
}

/** Remove the exact two-scheme demo proxy, never an arbitrary launch activity. */
export function stripDemoLaunchSchemes(xml: string): string {
  if (!/android:scheme="(?:hellouniappx|uniappxhello)"/.test(xml)) return xml;
  const pattern = /<activity\s+android:name="io\.dcloud\.uniapp\.UniLaunchProxyActivity"\s+android:exported="true"\s*>([\s\S]*?)<\/activity\s*>/g;
  const matches = [...xml.matchAll(pattern)];
  const expected = '<intent-filter><actionandroid:name="android.intent.action.VIEW"/>' +
    '<categoryandroid:name="android.intent.category.DEFAULT"/><categoryandroid:name="android.intent.category.BROWSABLE"/>' +
    '<dataandroid:scheme="hellouniappx"></data><dataandroid:scheme="uniappxhello"></data></intent-filter>';
  if (matches.length !== 1 || matches[0]![1]!.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, '') !== expected) {
    throw new Error('Unexpected SDK demo scheme layout');
  }
  const result = xml.replace(pattern, '');
  if (/android:scheme="(?:hellouniappx|uniappxhello)"/.test(result)) throw new Error('Unexpected additional demo scheme');
  return result;
}

const pushPlaceholders = new Set([
  'GETUI_APPID', 'PUSH_APPID', 'MIPUSH_APPID', 'MIPUSH_APPKEY', 'MEIZUPUSH_APPID', 'MEIZUPUSH_APPKEY',
  'OPPOPUSH_APPKEY', 'OPPOPUSH_APPSECRET', 'com.huawei.hms.client.appid', 'com.vivo.push.app_id',
  'com.hihonor.push.app_id', 'dcloud_unipush_auto_notification', 'GY_APP_ID', 'com.vivo.push.api_key',
]);

// These are the only non-applicationId placeholders in the 4.87 SDK AAR manifests.
const libraryPlaceholders = [
  ['PUSH_APPID', 'uni-push'],
  ['GETUI_APPID', 'uni-verify'],
  ['GY_APP_ID', 'uni-verify'],
] as const;

export function stripDemoPushPlaceholders(xml: string, declared: Record<string, unknown>): string {
  const application = /(<application(?=\s|>)[^>]*>)([\s\S]*?)(<\/application\s*>)/g;
  if ([...xml.matchAll(application)].length !== 1) throw new Error('Unexpected SDK application node for push configuration');
  const metadata = new Map<string, { value: string | undefined; removed: boolean; demo: boolean }>();
  const attribute = (tag: string, name: string) => new RegExp('\\s+' + name + '\\s*=\\s*(["\'])([^"\']*)\\1').exec(tag)?.[2];
  xml = xml.replace(application, (_tag, open: string, body: string, close: string) => {
    let depth = 0;
    // Only application-level metadata participates in these conflicts; leave comments and nested components alone.
    body = body.replace(/<!--[\s\S]*?-->|<\/?[A-Za-z_][\w:.-]*(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/g, tag => {
      if (tag.startsWith('<!--')) return tag;
      if (tag.startsWith('</')) { depth--; return tag; }
      const direct = depth === 0;
      const selfClosing = /\/\s*>$/.test(tag);
      if (!selfClosing) depth++;
      if (!direct || !/^<meta-data(?=\s|\/?>)/.test(tag)) return tag;
      const name = attribute(tag, 'android:name');
      if (!name || !pushPlaceholders.has(name)) return tag;
      if (!selfClosing || metadata.has(name)) throw new Error('Unexpected SDK push metadata: ' + name);
      const value = attribute(tag, 'android:value');
      const removed = attribute(tag, 'tools:node') === 'remove';
      if (value === '111') {
        if (attribute(tag, 'tools:replace') !== 'android:value' || removed) throw new Error('Unexpected SDK demo push metadata: ' + name);
        metadata.set(name, { value: undefined, removed: false, demo: true });
        return '';
      }
      metadata.set(name, { value, removed, demo: false });
      return tag;
    });
    if (depth !== 0) throw new Error('Unexpected SDK application child layout');
    for (const [name, module] of libraryPlaceholders) {
      const entry = metadata.get(name);
      if (Object.hasOwn(declared, module)) {
        // Do not invent credentials or remove a declared feature's configuration.
        if (!entry?.value?.trim() || entry.removed || /\$\{/.test(entry.value)) {
          throw new Error('Business ' + module + ' configuration is not supported without an explicit valid ' + name + ' value');
        }
      } else if (!entry || entry.demo) {
        body += '\n        <meta-data android:name="' + name + '" tools:node="remove"/>\n    ';
      }
    }
    return open + body + close;
  });
  const root = /<manifest\b[^>]*>/g;
  const roots = [...xml.matchAll(root)];
  if (roots.length !== 1) throw new Error('Unexpected SDK manifest root for push configuration');
  const header = roots[0]![0];
  const toolsUri = 'http://schemas.android.com/tools';
  const namespace = attribute(header, 'xmlns:tools');
  if (namespace !== undefined && namespace !== toolsUri) throw new Error('Unexpected SDK tools namespace');
  if (namespace === undefined) xml = xml.replace(root, () => header.slice(0, -1) + ' xmlns:tools="' + toolsUri + '">');
  return xml;
}
