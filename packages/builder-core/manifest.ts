/** Narrow transformations for the supported 4.87 Android VDOM manifest layout. */
export function applyBusinessPermissions(xml: string, declarations: unknown): { xml: string; permissions: string[] } {
  if (!Array.isArray(declarations)) throw new Error('Invalid Android permissions declaration');
  const permissions = new Set<string>();
  for (const entry of declarations) {
    const match = typeof entry === 'string' && /^\s*<uses-permission\s+android:name=(["'])([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)+)\1\s*\/>\s*$/.exec(entry);
    if (!match || !match[2]) throw new Error('Unsupported Android permission declaration');
    permissions.add(match[2]);
  }
  // These are the two explicitly documented demo permissions in the 4.87 template.
  for (const name of ['READ_CALENDAR', 'RECORD_AUDIO']) {
    if (permissions.has('android.permission.' + name)) continue;
    const pattern = new RegExp('<uses-permission\\s+android:name="android\\.permission\\.' + name + '"\\s*/>', 'g');
    xml = xml.replace(pattern, '');
  }
  const application = /<application(?=\s|>)/g;
  if ([...xml.matchAll(application)].length !== 1 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Unexpected SDK business manifest');
  const missing = [...permissions].sort().filter(name => ![...xml.matchAll(/<uses-permission\s+android:name=(["'])([^"']+)\1\s*\/>/g)].some(match => match[2] === name));
  const elements = missing.map(name => '<uses-permission android:name="' + name + '"/>\n    ').join('');
  return { xml: xml.replace(application, () => elements + '<application'), permissions: [...permissions].sort() };
}

/** Preserve an explicitly themed library's activity while avoiding a global theme conflict.
 * Only the simple single-activity layout is supported; complex libraries fail closed.
 */
export function scopeLibraryTheme(xml: string): string {
  const applications = [...xml.matchAll(/<application(?=\s|>)[^>]*>/g)];
  if (!applications.length) return xml;
  if (applications.length !== 1) throw new Error('Unsupported UTS application layout');
  const application = applications[0]!;
  const theme = /\s+android:theme\s*=\s*(["'])(@style\/[A-Za-z0-9_.]+)\1/.exec(application[0]);
  if (!theme) {
    if (/\bandroid:theme\s*=/.test(application[0])) throw new Error('Unsupported UTS application theme');
    return xml;
  }
  const start = application.index! + application[0].length;
  const end = xml.indexOf('</application>', start);
  if (end < 0 || /<!--|<activity-alias\b|<service\b|<provider\b|<receiver\b/.test(xml.slice(start, end))) throw new Error('Unsupported themed UTS application layout');
  const activities = [...xml.slice(start, end).matchAll(/<activity(?=\s|>)[^>]*>/g)];
  if (activities.length !== 1) throw new Error('Unsupported themed UTS activity layout');
  const activity = activities[0]![0];
  const scoped = /\bandroid:theme\s*=/.test(activity) ? activity : activity.replace('<activity', () => '<activity android:theme="' + theme[2] + '"');
  const body = xml.slice(start, end).replace(activity, () => scoped);
  return xml.slice(0, application.index!) + application[0].replace(theme[0], '') + body + xml.slice(end);
}

const adProvider = 'io.dcloud.openapi.base.service.provider.DCloudAdFileProvider';
const coreProvider = 'io.dcloud.uniapp.util.DCFileProvider';

function attr(tag: string, key: string): string | undefined {
  return new RegExp('\\s+' + key + '\\s*=\\s*(["\'])([^"\']*)\\1').exec(tag)?.[2];
}

export function inspectProviderAuthorities(xml: string, applicationId: string, source: string) {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, '');
  const namespace = attr(/<manifest\b[^>]*>/.exec(clean)?.[0] ?? '', 'package');
  return [...clean.matchAll(/<provider(?=\s|\/?>)[^>]*>/g)].flatMap(match => {
    const tag = match[0];
    if (attr(tag, 'tools:node') === 'remove') return [];
    const raw = attr(tag, 'android:name');
    const authorities = attr(tag, 'android:authorities');
    if (!raw || !authorities) return [];
    const name = namespace && raw.startsWith('.') ? namespace + raw : namespace && !raw.includes('.') ? namespace + '.' + raw : raw;
    return authorities.replace(/\$\{applicationId\}/g, applicationId).split(';').map(authority => ({ authority: authority.trim(), name, source }));
  });
}

export function assertUniqueProviderAuthorities(providers: ReturnType<typeof inspectProviderAuthorities>): void {
  const seen = new Map<string, (typeof providers)[number]>();
  for (const provider of providers) {
    if (!provider.authority || /\$\{/.test(provider.authority)) continue;
    const prior = seen.get(provider.authority);
    if (prior && prior.name !== provider.name) {
      throw new Error('Duplicate provider authority: ' + provider.authority + ' (' + prior.name + ' from ' + prior.source + '; ' + provider.name + ' from ' + provider.source + ')');
    }
    seen.set(provider.authority, provider);
  }
}

/** Suppress only the confirmed unused advertising provider, never rename the runtime authority. */
export function resolveSdkProviderConflict(xml: string, declared: Record<string, unknown>, providers: ReturnType<typeof inspectProviderAuthorities>, applicationId: string) {
  const authority = applicationId + '.dc.fileprovider';
  const core = providers.filter(p => p.name === coreProvider && p.authority === authority && p.source === 'app-runtime-release.aar');
  const ad = providers.filter(p => p.name === adProvider && p.authority === authority && p.source === 'uniad-native-release.aar');
  const removedProviders: string[] = [];
  const advertising = Object.keys(declared).some(key => /^(?:uni-ad(?:-|$)|uniad)/i.test(key));
  if (core.length === 1 && ad.length === 1 && !advertising) {
    if (inspectProviderAuthorities(xml, applicationId, 'app').some(p => p.name === adProvider)) throw new Error('Explicit advertising provider requires dependency review');
    const application = /<\/application\s*>/g;
    if ([...xml.matchAll(application)].length !== 1 || !/xmlns:tools\s*=\s*["']http:\/\/schemas.android.com\/tools["']/.test(xml)) throw new Error('Unexpected SDK application manifest for provider resolution');
    xml = xml.replace(application, close => '    <provider android:name="' + adProvider + '" tools:node="remove"/>\n    ' + close);
    removedProviders.push(adProvider);
  }
  assertUniqueProviderAuthorities(providers.filter(p => !removedProviders.includes(p.name) || p.source !== 'uniad-native-release.aar'));
  return { xml, removedProviders };
}
