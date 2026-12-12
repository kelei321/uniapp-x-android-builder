/* eslint-disable @typescript-eslint/no-require-imports -- HBuilderX 4.87 uses a CommonJS extension loader. */
import child = require('node:child_process');
import fs = require('node:fs');
import path = require('node:path');

interface WebView {
  html: string;
  onDidReceiveMessage(listener: (message: { action: string; field?: string }) => void): void;
  postMessage(message: unknown): void;
}

function activate(context: { subscriptions: unknown[] }) {
  const hx = require('hbuilderx');
  const panel = hx.window.createWebView('uxbuilder.profiles', { enableScripts: true });
  context.subscriptions.push(panel);
  const view: WebView = panel.webView;
  const runtime = path.join(__dirname, 'runtime');
  const node = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8')).node;
  let busy = false;

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^UXBUILDER_ANDROID_/i.test(name)));
  view.onDidReceiveMessage(message => {
    const action = message?.action;
    if (!['list', 'new', 'edit', 'save', 'remove', 'use', 'browse', 'certificate', 'launch'].includes(action) || busy) return;
    busy = true;
    if (action === 'browse') {
      // Only fixed Windows dialog code runs here. No form values enter PowerShell.
      const picker = message.field === 'keystore'
        ? "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'Android Keystore|*.jks;*.keystore;*.p12;*.pfx|All files|*.*'; $prop = 'FileName'"
        : message.field === 'icon' || message.field === 'logo'
          ? "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'PNG|*.png'; $prop = 'FileName'"
          : "$d = New-Object System.Windows.Forms.FolderBrowserDialog; $prop = 'SelectedPath'";
      const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; " +
        picker + "; if ($d.ShowDialog() -eq 'OK') { [Console]::Write($d.$prop) }; $d.Dispose()";
      child.execFile(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, env: cleanEnv }, (error, output) => {
          busy = false;
          view.postMessage(error ? { error: '无法打开选择窗口，请填写绝对路径。' } : { result: { path: output.trim() } });
        });
      return;
    }
    const worker = child.spawn(node, [path.join(runtime, 'hbuilderx/worker.js')], {
      env: cleanEnv,
      cwd: runtime, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let finished = false;
    function finish(response: unknown) {
      if (finished) return;
      finished = true;
      busy = false;
      view.postMessage(response);
    }
    worker.once('message', finish);
    worker.once('error', () => finish({ error: '无法启动 Node 22，请在本机重新构建并安装插件' }));
    worker.once('close', code => finish({ error: '配置进程意外退出，退出码 ' + code }));
    worker.send(message);
  });
  view.html = fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8');
}

module.exports = { activate, deactivate() {} };
