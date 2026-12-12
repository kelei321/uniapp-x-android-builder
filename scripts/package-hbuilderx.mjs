import { copyFileSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// HBuilderX 4.87 runs its extension host on Node 18. Keep the build engine on Node 22.
const plugin = 'dist/uxbuilder-android';
const runtime = join(plugin, 'runtime');
mkdirSync(join(runtime, 'hbuilderx'), { recursive: true });
for (const name of ['package.json', 'panel.html']) copyFileSync(join('extension', name), join(plugin, name));
copyFileSync('dist/hbuilderx/host.cjs', join(plugin, 'extension.js'));
copyFileSync('dist/hbuilderx/worker.js', join(runtime, 'hbuilderx/worker.js'));
cpSync('dist/builder-core', join(runtime, 'builder-core'), {
  recursive: true, filter: path => !path.endsWith('.map') && !path.endsWith('.d.ts'),
});
writeFileSync(join(runtime, 'package.json'), JSON.stringify({ type: 'module', node: process.execPath }));
