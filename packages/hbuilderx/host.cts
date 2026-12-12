/* eslint-disable @typescript-eslint/no-require-imports -- HBuilderX 4.87 uses a CommonJS extension loader. */
import child = require('node:child_process');
import fs = require('node:fs');
import path = require('node:path');
import type { AppArtifact } from '../builder-core/devices.js';

interface WebView {
  html: string;
  onDidReceiveMessage(listener: (message: { action: string; buildType?: string; name?: string }) => void): void;
  postMessage(message: unknown): void;
}

async function releaseEnvironment(cleanEnv: NodeJS.ProcessEnv, ask: (prompt: string) => Promise<unknown>) {
  const env = { ...cleanEnv };
  for (const [name, value] of Object.entries(process.env)) {
    if (/^UXBUILDER_ANDROID_/i.test(name)) env[name.toUpperCase()] = value;
  }
  for (const [name, prompt] of [
    ['UXBUILDER_ANDROID_STORE_PASSWORD', '正式打包：请输入密钥库密码（Store Password）'],
    ['UXBUILDER_ANDROID_KEY_PASSWORD', '正式打包：请输入密钥密码（Key Password）'],
  ] as const) {
    if (env[name]) continue;
    const value = await ask(prompt);
    if (typeof value !== 'string' || !value) return;
    env[name] = value;
  }
  return env;
}

function activate(context: { subscriptions: unknown[] }) {
  const hx = require('hbuilderx');
  const panel = hx.window.createWebView('uxbuilder.android', { enableScripts: true });
  context.subscriptions.push(panel);
  const view: WebView = panel.webView;
  const runtime = path.join(__dirname, 'runtime');
  const node = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).node;
  let busy = false;
  let workspace: string | undefined;
  let apk: string | undefined;
  let delivery: string | undefined;
  let report: string | undefined;
  let app: { profile: string; artifact: AppArtifact } | undefined;

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^UXBUILDER_ANDROID_/i.test(name)));
  view.onDidReceiveMessage(async message => {
    const action = message?.action;
    if (action === 'delivery' || action === 'output' || action === 'logs') {
      const target = action === 'delivery' ? delivery : action === 'output' ? apk : report ?? workspace;
      if (target) child.execFile(path.join(process.env.SystemRoot!, 'explorer.exe'),
        target === workspace ? [target] : ['/select,', target], { windowsHide: true, env: cleanEnv });
      return;
    }
    const history = ['history', 'diagnose', 'exportApk', 'apk', 'report', 'compileLogs', 'gradleLogs', 'preview', 'clean', 'installHistory'].includes(action);
    const permissions = ['audit', 'planPermissions', 'applyPermissions', 'restorePermissions'].includes(action);
    if (!history && !permissions && !['list', 'describe', 'check', 'build', 'base', 'devices', 'installBase', 'installApp'].includes(action)) return;
    if (busy) {
      view.postMessage({ error: '打包任务仍在运行，请稍后刷新' });
      return;
    }
    if (['list', 'describe', 'build', 'base'].includes(action)) workspace = apk = delivery = report = undefined;
    if (['list', 'describe', 'build'].includes(action)) app = undefined;
    busy = true;
    let env = cleanEnv;
    if (action === 'build' && message.buildType === 'release') {
      try {
        const signing = await releaseEnvironment(cleanEnv, prompt => hx.window.showInputBox({ prompt, password: true }));
        if (!signing) {
          busy = false;
          view.postMessage({ cancelled: true });
          return;
        }
        env = signing;
      } catch {
        busy = false;
        view.postMessage({ error: '未能获取签名密码，正式打包已取消。' });
        return;
      }
    }
    const worker = child.spawn(node, [path.join(runtime, 'hbuilderx/worker.js')], {
      env,
      cwd: runtime, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let finished = false;
    function finish(response: unknown) {
      if (finished) return;
      finished = true;
      busy = false;
      view.postMessage(response);
    }
    worker.on('message', (data: { workspace?: string; result?: { apk?: string; delivery?: { path?: string }; report?: string; artifact?: AppArtifact; reveal?: string }; error?: string }) => {
      if (data.result?.reveal) {
        const file = data.result.reveal;
        child.execFile(path.join(process.env.SystemRoot!, 'explorer.exe'),
          action.endsWith('Logs') ? [file] : ['/select,', file], { windowsHide: true, env: cleanEnv });
      }
      if (data.workspace) workspace = data.workspace;
      if (typeof data.result?.apk === 'string') {
        apk = data.result.apk;
        delivery = data.result.delivery?.path;
        report = data.result.report;
        if (action === 'build' && message.name && data.result.artifact) {
          app = { profile: message.name, artifact: data.result.artifact };
          delete data.result.artifact;
        }
      }
      if (data.result || data.error) finish(data);
      else view.postMessage(data);
    });
    worker.once('error', () => finish({ error: '无法启动 Node 22，请在本机重新构建并安装插件' }));
    worker.once('close', code => finish({ error: '打包进程意外退出，退出码 ' + code }));
    // The WebView selects a device, never a local APK path.
    worker.send(action === 'installApp'
      ? { ...message, artifact: app && app.profile === message.name ? app.artifact : undefined }
      : message);
  });
  view.html = fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8');
}

module.exports = { activate, deactivate() {} };
