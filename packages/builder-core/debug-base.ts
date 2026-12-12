import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OptimizationConfig } from './optimization.js';

export const debugServer = 'debug-server-release.aar';
const debugDependencies = ['com.squareup.okhttp3:okhttp:3.12.12', 'net.lingala.zip4j:zip4j:2.11.5', 'com.squareup.leakcanary:leakcanary-android:2.14'];

export function debugOptimization(profile?: OptimizationConfig): OptimizationConfig {
  if (!profile) return { excludeMaven: [], minify: false };
  const excludeMaven = profile.excludeMaven.filter(coordinate => !debugDependencies.includes(coordinate));
  if (!profile.minify && (profile.sdkLibraries || excludeMaven.length)) {
    throw new Error('Dependency selection requires R8 missing-class validation');
  }
  return {
    ...profile,
    // HBuilderX delivers additional DEX after installation. R8 cannot see its Kotlin calls.
    keepClasses: profile.minify ? [...new Set([...(profile.keepClasses ?? []), 'kotlin.**', 'kotlinx.**'])] : profile.keepClasses,
    sdkLibraries: profile.sdkLibraries && [...new Set([...profile.sdkLibraries, debugServer])],
    excludeMaven,
  };
}

// Only change the isolated host, after P6 has resolved its runtime classpath.
export function configureDebugBase(project: string) {
  const gradle = join(project, 'app/build.gradle');
  const manifest = join(project, 'app/src/main/AndroidManifest.xml');
  const app = readFileSync(gradle, 'utf8');
  const xml = readFileSync(manifest, 'utf8');
  const target = /\btargetSdk\s+34\b/g;
  const serverIncluded = app.includes("implementation fileTree(include: ['*.aar','*.jar'], dir: '../../SDK/libs')") ||
    app.includes("implementation files('../../SDK/libs/" + debugServer + "')");
  if (app.match(target)?.length !== 1 || !serverIncluded ||
      !debugDependencies.every(dep => app.includes('implementation "' + dep + '"'))) {
    throw new Error('Unexpected 4.87 debug dependencies or target SDK');
  }
  if (xml.match(/<application\b/g)?.length !== 1 || xml.includes('DCLOUD_DEBUG')) throw new Error('Unexpected debug host manifest');
  // Android 14 prevents the 4.87 resource sync mechanism at target 34.
  writeFileSync(gradle, app.replace(target, 'targetSdk 33'));
  writeFileSync(manifest, xml.replace('<application', [
    '<uses-permission android:name="android.permission.INTERNET" />',
    '    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
    '    <application',
  ].join('\n')).replace('</application>', '<meta-data android:name="DCLOUD_DEBUG" android:value="true" />\n    </application>'));
  const res = join(project, 'app/src/main/res');
  copyFileSync(join(res, 'mipmap-xxxhdpi/uxbuilder_launcher.png'), join(res, 'drawable/icon.png'));
}

// These entry points must keep their names for code loaded by the debug server.
export function verifyDebugMapping(mapping: string) {
  for (const name of ['kotlin.LazyKt', 'io.dcloud.debug.WebSocketService', 'io.dcloud.debug.PullDebugActivity']) {
    const entry = name + ' -> ' + name + ':';
    if (!mapping.startsWith(entry) && !mapping.includes('\n' + entry)) throw new Error('R8 removed or renamed debug runtime class: ' + name);
  }
}

export function verifyDebugManifest(xml: string) {
  const nodes = xml.split(/^\s*E: /m);
  const has = (tag: string, name: string, attribute?: string) => nodes.some(node =>
    node.startsWith(tag + ' ') && node.includes('="' + name + '"') &&
    (!attribute || new RegExp(':' + attribute + '\\(0x[0-9a-f]+\\)=true\\b').test(node)));
  if (!has('meta-data', 'DCLOUD_DEBUG', 'value') || !has('service', 'io.dcloud.debug.WebSocketService', 'exported') ||
      !has('activity', 'io.dcloud.debug.PullDebugActivity', 'exported') ||
      !has('uses-permission', 'android.permission.INTERNET') || !has('uses-permission', 'android.permission.ACCESS_NETWORK_STATE')) {
    throw new Error('Missing DCloud debug metadata, components or network permissions');
  }
}
