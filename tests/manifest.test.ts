import { describe, expect, it } from 'vitest';
import { applyBusinessPermissions, scopeLibraryTheme, inspectProviderAuthorities, resolveSdkProviderConflict, assertUniqueProviderAuthorities } from '../packages/builder-core/manifest.js';

const sdk = '<manifest xmlns:android="http://schemas.android.com/apk/res/android">' +
  '<uses-permission android:name="android.permission.READ_CALENDAR"/>' +
  '<uses-permission android:name="android.permission.RECORD_AUDIO"/>' +
  '<uses-permission android:name="android.permission.VIBRATE"/>' +
  '<application android:name="example.Runtime"><meta-data android:name="DCLOUD_UNI_APPID" android:value="__UNI__TEST"/></application></manifest>';

describe('4.87 business manifest transformations', () => {
  it('replaces demo permissions with declared permissions and preserves other runtime declarations', () => {
    const declarations = ['<uses-permission android:name="android.permission.INTERNET"/>', '<uses-permission android:name="android.permission.RECORD_AUDIO"/>', '<uses-permission android:name="android.permission.INTERNET"/>'];
    const result = applyBusinessPermissions(sdk, declarations);
    expect(result.permissions).toEqual(['android.permission.INTERNET', 'android.permission.RECORD_AUDIO']);
    expect(result.xml).not.toContain('READ_CALENDAR');
    expect(result.xml.match(/android.permission.INTERNET/g)).toHaveLength(1);
    expect(result.xml.match(/android.permission.RECORD_AUDIO/g)).toHaveLength(1);
    expect(result.xml).toContain('android.permission.VIBRATE');
    expect(result.xml).toContain('DCLOUD_UNI_APPID');
    expect(applyBusinessPermissions(result.xml, declarations)).toEqual(result);
  });
  it('rejects unsupported permission XML rather than silently dropping attributes', () => {
    expect(() => applyBusinessPermissions(sdk, ['<uses-permission android:name="android.permission.INTERNET" android:maxSdkVersion="34"/>'])).toThrow('Unsupported Android permission');
    expect(() => applyBusinessPermissions(sdk, 'android.permission.INTERNET')).toThrow('Invalid Android permissions');
    expect(() => applyBusinessPermissions('<manifest/>', [])).toThrow('Unexpected SDK business manifest');
  });
  it('scopes the library theme to its activity without changing permissions or other application attributes', () => {
    const xml = '<manifest><uses-permission android:name="android.permission.CAMERA"/><application android:allowBackup="true" android:theme="@style/LibraryTheme"><activity android:name="example.Scanner" android:exported="true"><intent-filter><action android:name="example.Scan"/></intent-filter></activity></application></manifest>';
    const result = scopeLibraryTheme(xml);
    expect(result).not.toMatch(/<application[^>]*android:theme/);
    expect(result).toContain('<activity android:theme="@style/LibraryTheme" android:name="example.Scanner"');
    expect(result).toContain('android.permission.CAMERA');
    expect(result).toContain('android:allowBackup="true"');
    expect(result).toContain('example.Scan');
    expect(scopeLibraryTheme(result)).toBe(result);
  });
  it('retains an explicit activity theme and refuses ambiguous library layouts', () => {
    const xml = '<manifest><application android:theme="@style/Library"><activity android:name=".Scanner" android:theme="@style/Own"/></application></manifest>';
    expect(scopeLibraryTheme(xml)).toContain('android:theme="@style/Own"');
    expect(scopeLibraryTheme(xml)).not.toContain('@style/Library');
    expect(() => scopeLibraryTheme('<manifest><application android:theme="@style/X"><activity android:name=".A"/><activity android:name=".B"/></application></manifest>')).toThrow('Unsupported themed UTS activity');
    expect(() => scopeLibraryTheme('<manifest><application android:theme="@style/X"><provider android:name=".Provider"/></application></manifest>')).toThrow('Unsupported themed UTS application');
  });
});

describe('4.87 provider authority collision', () => {
  const app = '<manifest xmlns:tools="http://schemas.android.com/tools"><application></application></manifest>';
  const authority = '$' + '{applicationId}.dc.fileprovider';
  const provider = (name: string, value = authority) => '<manifest><application><provider android:name="' + name + '" android:authorities="' + value + '"/></application></manifest>';
  const core = inspectProviderAuthorities(provider('io.dcloud.uniapp.util.DCFileProvider'), 'example.app', 'app-runtime-release.aar');
  const ad = inspectProviderAuthorities(provider('io.dcloud.openapi.base.service.provider.DCloudAdFileProvider'), 'example.app', 'uniad-native-release.aar');
  it('suppresses only the known advertising provider when ads are not declared', () => {
    const result = resolveSdkProviderConflict(app, {}, [...core, ...ad], 'example.app');
    expect(result.removedProviders).toEqual(['io.dcloud.openapi.base.service.provider.DCloudAdFileProvider']);
    expect(result.xml).toContain('<provider android:name="io.dcloud.openapi.base.service.provider.DCloudAdFileProvider" tools:node="remove"/>');
    expect(result.xml).not.toContain('DCFileProvider" tools:node="remove"');
    expect(core[0]?.authority).toBe('example.app.dc.fileprovider');
  });
  it('rejects the collision instead of removing a provider used by declared ads', () => {
    expect(() => resolveSdkProviderConflict(app, { 'uni-ad': {} }, [...core, ...ad], 'example.app')).toThrow('Duplicate provider authority');
  });
  it('checks semicolon-separated authorities and rejects unrelated collisions', () => {
    const others = inspectProviderAuthorities(provider('example.Other', 'one;example.app.dc.fileprovider'), 'example.app', 'plugin');
    expect(() => assertUniqueProviderAuthorities([...core, ...others])).toThrow('example.Other from plugin');
    expect(() => assertUniqueProviderAuthorities([...core, ...core])).not.toThrow();
  });
  it('does not suppress a provider from an unverified source', () => {
    expect(() => resolveSdkProviderConflict(app, {}, [...core, ...ad.map(p => ({ ...p, source: 'other.aar' }))], 'example.app')).toThrow('Duplicate provider authority');
  });
});
