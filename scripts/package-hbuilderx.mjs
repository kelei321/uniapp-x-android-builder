import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Only ship modules from the current source tree, not stale output from another branch.
function copyCore(runtime) {
  const source = 'packages/builder-core';
  for (const path of readdirSync(source, { recursive: true })) {
    if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue;
    const file = join('builder-core', path.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(join(runtime, file)), { recursive: true });
    copyFileSync(join('dist', file), join(runtime, file));
  }
}

// HBuilderX 4.87 runs its extension host on Node 18. Keep the build engine on Node 22.
function bundle(folder, source, prefix) {
  const plugin = join('dist', folder);
  const runtime = join(plugin, 'runtime');
  mkdirSync(join(runtime, 'hbuilderx'), { recursive: true });
  copyFileSync(join(source, 'package.json'), join(plugin, 'package.json'));
  // HBuilderX injects HTML into the WebView without a local base URL.
  const html = readFileSync(join(source, 'panel.html'), 'utf8');
  const css = readFileSync('extension/panel.css', 'utf8');
  writeFileSync(join(plugin, 'panel.html'), html.replace(/<link rel="stylesheet" href="(\.\.\/)?panel\.css">/, '<style>' + css + '</style>'));
  copyFileSync(join('dist/hbuilderx', prefix + 'host.cjs'), join(plugin, 'extension.js'));
  copyFileSync(join('dist/hbuilderx', prefix + 'worker.js'), join(runtime, 'hbuilderx/worker.js'));
  copyCore(runtime);
  const png = 'node_modules/pngjs';
  cpSync(join(png, 'lib'), join(runtime, png, 'lib'), { recursive: true });
  for (const name of ['package.json', 'LICENSE']) copyFileSync(join(png, name), join(runtime, png, name));
  if (folder === 'uxbuilder-android') {
    const parser = 'node_modules/jsonc-parser';
    const dest = join(runtime, parser);
    cpSync(join(parser, 'lib/umd'), join(dest, 'lib/umd'), { recursive: true });
    for (const name of ['package.json', 'LICENSE.md']) copyFileSync(join(parser, name), join(dest, name));
  }
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ type: 'module', node: process.execPath }));
}

bundle('uxbuilder-android', 'extension', '');
bundle('uxbuilder-profiles', 'extension/profiles', 'profile-');
