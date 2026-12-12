import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); });

it('keeps the current and historical APK installation controls distinct', () => {
  const html = readFileSync('extension/panel.html', 'utf8').split('<script>')[0]!;
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual(expect.arrayContaining(['device', 'install', 'historyDevice', 'installHistory']));
});

it('loads history on first entry and preserves the selection without keeping a confirmation open', () => {
  const html = readFileSync('extension/panel.html', 'utf8');
  const script = html.split('<script>')[1]!.split('</script>')[0]!;
  const views = Object.fromEntries([...html.matchAll(/id="([^"]+)" aria-controls="([^"]+)"/g)].map(m => [m[1], m[2]]));
  const controls = new Map<string, Record<string, unknown>>();
  function getElementById(id: string) {
    if (!controls.has(id)) controls.set(id, { options: [], add: vi.fn(), selectedIndex: 0, appendChild: vi.fn(),
      hidden: true, setAttribute: vi.fn(), getAttribute: () => views[id] });
    return controls.get(id)!;
  }
  const bridge = { onDidReceiveMessage: vi.fn(), postMessage: vi.fn() };
  const window = { hbuilderx: bridge, scrollTo: vi.fn() };
  vi.useFakeTimers();
  const document = { getElementById, createElement: () => ({ children: [], appendChild: vi.fn() }) };
  runInNewContext(script, { window, document, Option: class {}, setTimeout, clearTimeout, clearInterval, Date });
  const receive = bridge.onDidReceiveMessage.mock.calls[0]![0];
  receive({ result: { profiles: [{ name: 'test', available: true }], current: 'test' } });
  receive({ result: { project: 'src', applicationId: 'example.app', buildType: 'debug' } });
  receive({ result: { devices: [] } });
  const click = (id: string) => (getElementById(id).onclick as () => void)();
  click('historyView');
  expect(bridge.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'history', name: 'test' }));
  receive({ result: { entries: [{ id: 'p9-ABC123', passed: true, finished: '2026-01-01', durationMs: 20 }] } });
  getElementById('session').value = 'p9-ABC123';
  click('preview');
  receive({ result: { bytes: 42 } });
  expect(getElementById('confirm').hidden).toBe(false);
  bridge.postMessage.mockClear();
  click('auditView');
  expect(getElementById('confirm').hidden).toBe(true);
  expect(getElementById('permissions').hidden).toBe(false);
  click('historyView');
  expect(getElementById('session').value).toBe('p9-ABC123');
  expect(bridge.postMessage).not.toHaveBeenCalled();
});

it('keeps masked signing prompts and passwords scoped to one Release worker', async () => {
  const env = { UXBUILDER_ANDROID_STORE_PASSWORD: 'inherited' };
  const showInputBox = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(' key ');
  const webView = { onDidReceiveMessage: vi.fn(), postMessage: vi.fn() };
  const worker = Object.assign(new EventEmitter(), { send: vi.fn() });
  const spawn = vi.fn().mockReturnValue(worker);
  const modules: Record<string, unknown> = {
    'node:path': path, 'node:child_process': { spawn },
    'node:fs': { readFileSync: () => '{"node":"node"}' },
    hbuilderx: { window: { createWebView: () => ({ webView }), showInputBox } },
  };
  const host = ts.transpileModule(readFileSync('packages/hbuilderx/host.cts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const plugin = runInNewContext(host.outputText + '\nmodule.exports', {
    module: {}, exports: {}, __dirname: '.', process: { env }, require: (id: string) => modules[id],
  });
  plugin.activate({ subscriptions: [] });
  const request = webView.onDidReceiveMessage.mock.calls[0]![0];
  const release = { action: 'build', name: 'demo', buildType: 'release' };
  await request(release);
  expect(spawn).not.toHaveBeenCalled();
  expect(webView.postMessage).toHaveBeenCalledWith({ cancelled: true });
  await request(release);
  expect(showInputBox).toHaveBeenCalledTimes(2);
  expect(showInputBox).toHaveBeenCalledWith({ password: true, prompt: expect.stringContaining('Key Password') });
  expect(spawn.mock.calls[0]![2].env).toEqual({ ...env, UXBUILDER_ANDROID_KEY_PASSWORD: ' key ' });
  expect(worker.send).toHaveBeenCalledWith(release);
  const artifact = { apk: 'app-release.apk', project: 'demo', applicationId: 'sample.app', apkSha256: 'digest' };
  worker.emit('message', { result: { apk: artifact.apk, artifact } });
  expect(webView.postMessage).toHaveBeenLastCalledWith({ result: { apk: artifact.apk } });
  const install = { ...release, action: 'installApp', serial: 'phone', artifact: { apk: 'untrusted.apk' } };
  await request(install);
  expect(worker.send).toHaveBeenLastCalledWith({ ...install, artifact });
  expect(spawn.mock.calls[1]![2].env).toEqual({});
  worker.emit('message', { result: { installed: true } });
  await request({ ...install, name: 'other' });
  expect(worker.send).toHaveBeenLastCalledWith({ ...install, name: 'other', artifact: undefined });
  worker.emit('message', { result: {} });
  await request({ action: 'base', buildType: 'release' });
  expect(showInputBox).toHaveBeenCalledTimes(2);
  expect(spawn.mock.lastCall![2].env).toEqual({});
  expect(env).toEqual({ UXBUILDER_ANDROID_STORE_PASSWORD: 'inherited' });
});

it('connects when HBuilderX injects its bridge after the panel script, including after a timeout', () => {
  vi.useFakeTimers();
  const html = readFileSync('extension/panel.html', 'utf8');
  const script = html.split('<script>')[1]!.split('</script>')[0]!;
  const controls = new Map<string, { disabled?: boolean; onclick?: () => void; options?: unknown[] }>();
  controls.set('profiles', { options: [] });
  function getElementById(id: string) {
    if (!controls.has(id)) controls.set(id, {});
    return controls.get(id)!;
  }
  const window = {};
  runInNewContext(script, { window, document: { getElementById }, setTimeout, clearTimeout, Date });
  const refresh = getElementById('refresh');
  expect(refresh.disabled).toBe(true);
  vi.advanceTimersByTime(10000);
  expect(refresh.disabled).toBe(false);
  refresh.onclick!();
  const bridge = { onDidReceiveMessage: vi.fn(), postMessage: vi.fn() };
  Object.assign(window, { hbuilderx: bridge });
  vi.advanceTimersByTime(100);
  expect(bridge.postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'list' }));
  vi.advanceTimersByTime(15000);
  expect(refresh.disabled).toBe(false);
  refresh.onclick!();
  expect(bridge.onDidReceiveMessage).toHaveBeenCalledTimes(1);
  expect(bridge.postMessage).toHaveBeenCalledTimes(2);
});
