import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asObject, readObject } from './jsonc.js';

function replaceOnce(text: string, pattern: RegExp, replacement: string, label: string): string {
  if ([...text.matchAll(pattern)].length !== 1) throw new Error('Unexpected SDK ' + label);
  return text.replace(pattern, () => replacement);
}

function readText(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error('Unsafe application configuration: ' + path);
  return readFileSync(path, 'utf8');
}

/** Keep existing application-level replacement rules and declare the tools namespace if needed. */
function mergeLabelReplacement(xml: string): string {
  const toolsUri = 'http://schemas.android.com/tools';
  const root = /<manifest\b[^>]*>/g;
  const roots = [...xml.matchAll(root)];
  if (roots.length !== 1) throw new Error('Unexpected SDK manifest root');
  const header = roots[0]![0];
  const namespace = /\s+xmlns:tools\s*=\s*(["'])([^"']+)\1/.exec(header);
  if (namespace && namespace[2] !== toolsUri) throw new Error('Unexpected SDK tools namespace');
  if (!namespace) xml = xml.replace(root, () => header.slice(0, -1) + ' xmlns:tools="' + toolsUri + '">');
  const applications = /<application(?=\s|>)[^>]*>/g;
  if ([...xml.matchAll(applications)].length !== 1) throw new Error('Unexpected SDK application node');
  return xml.replace(applications, tag => {
    const replace = /\s+tools:replace\s*=\s*(["'])([^"']*)\1/g;
    const matches = [...tag.matchAll(replace)];
    if (matches.length > 1) throw new Error('Duplicate SDK application tools:replace');
    if (!matches.length) return tag.slice(0, -1) + ' tools:replace="android:label">';
    const rules = matches[0]![2]!.split(',').map(rule => rule.trim()).filter(Boolean);
    if (rules.includes('android:label')) return tag;
    return tag.replace(replace, () => ' tools:replace="' + [...rules, 'android:label'].join(',') + '"');
  });
}

/** Configure the known 4.87 launcher and application identity in the isolated project.
 * Does not infer applicationId or claim the final merged manifest has been verified.
 */
export function configureApplication(project: string, appId: string, applicationId: string) {
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(applicationId)) throw new Error('Invalid Android applicationId');
  if (!/^__UNI__[A-Za-z0-9]+$/.test(appId)) throw new Error('Invalid AppID');
  const manifest = readObject(join(project, 'uniappx/src/main/assets/apps', appId, 'www/manifest.json'));
  const version = asObject(manifest.version, 'application version');
  const name = manifest.name;
  const versionName = version.name;
  const versionCode = Number(version.code);
  if (manifest.id !== appId || typeof name !== 'string' || !name.trim() ||
      typeof versionName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(versionName) ||
      !/^[1-9]\d*$/.test(String(version.code)) || !Number.isSafeInteger(versionCode) || versionCode > 2100000000) {
    throw new Error('Invalid application identity');
  }
  // A literal manifest label avoids Android string-resource escaping.
  if (!/^[\p{L}\p{N} ._()-]+$/u.test(name)) throw new Error('Unsupported application label');
  const gradlePath = join(project, 'app/build.gradle');
  const manifestPath = join(project, 'app/src/main/AndroidManifest.xml');
  const launcherPath = join(project, 'app/src/main/java/com/example/uniappx_native_package/MainActivity.kt');
  let gradle = readText(gradlePath);
  let xml = readText(manifestPath);
  const launcher = readText(launcherPath);
  if (!/^\s*namespace\s+['"]com\.example\.uniappx_native_package['"]\s*$/m.test(gradle) ||
      !/^package com\.example\.uniappx_native_package\s*$/m.test(launcher) ||
      !launcher.includes('UniAppXSDK.start(null, this@MainActivity)') ||
      !launcher.includes('R.layout.main_activity')) throw new Error('Unexpected SDK launcher template');
  // The 4.87 runtime reflects <applicationId>.BuildConfig for pages, components,
  // providers and hooks, so the app namespace must match the installed package.
  gradle = replaceOnce(gradle, /^[ \t]*namespace\s+['"]com\.example\.uniappx_native_package['"][ \t]*$/gm, '    namespace "' + applicationId + '"', 'namespace');
  gradle = replaceOnce(gradle, /^([ \t]*)applicationId\s+"com\.example\.uniappx_native_package"\s*$/gm, '        applicationId "' + applicationId + '"', 'applicationId');
  gradle = replaceOnce(gradle, /^[ \t]*versionCode\s+1[ \t]*$/gm, '        versionCode ' + versionCode, 'versionCode');
  gradle = replaceOnce(gradle, /^[ \t]*versionName\s+"1\.0"[ \t]*$/gm, '        versionName "' + versionName + '"', 'versionName');
  if ([...xml.matchAll(/android:label="@string\/app_name"/g)].length !== 2) throw new Error('Unexpected SDK application labels');
  xml = xml.replace(/android:label="@string\/app_name"/g, () => 'android:label="' + name + '"');
  xml = mergeLabelReplacement(xml);
  // Keep the SDK-supported start API, but remove the demo UI and return-to-demo behavior.
  const activity = [
    'package ' + applicationId,
    '',
    'import android.os.Bundle',
    'import androidx.appcompat.app.AppCompatActivity',
    'import io.dcloud.uniapp.sdk.UniAppXSDK',
    '',
    'class MainActivity : AppCompatActivity() {',
    '    override fun onCreate(savedInstanceState: Bundle?) {',
    '        super.onCreate(savedInstanceState)',
    '        if (savedInstanceState == null) {',
    '            UniAppXSDK.start(null, this)',
    '        }',
    '        finish()',
    '    }',
    '}',
    '',
  ].join('\n');
  writeFileSync(gradlePath, gradle);
  writeFileSync(manifestPath, xml);
  const businessLauncherPath = join(project, 'app/src/main/java', ...applicationId.split('.'), 'MainActivity.kt');
  mkdirSync(dirname(businessLauncherPath), { recursive: true });
  writeFileSync(businessLauncherPath, activity);
  if (businessLauncherPath !== launcherPath) rmSync(launcherPath);
  return { applicationId, name, versionName, versionCode, launcherConfigured: true };
}
