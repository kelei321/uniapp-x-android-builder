import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { applyEdits, createScanner, findNodeAtLocation, modify, parseTree } from 'jsonc-parser';
import { buildWorkspace, type BuildConfig } from './build.js';
import { parseJsonc, readObject } from './jsonc.js';
import { auditPermissions } from './permissions.js';
import { profileRevision } from './profile-editor.js';
import { SdkRegistry } from './sdk/registry.js';

const location = ['app-android', 'distribute', 'permissions'];
type Change = { name: string; action: 'add' | 'remove' };

function edit(source: string, changes: Change[]) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  let text = source.slice(bom.length);
  for (const { name, action } of changes) {
    const tree = parseTree(text, [], { allowTrailingComma: true });
    if (!tree) throw new Error('manifest.json 无效');
    for (const [index, key] of location.entries()) {
      const parent = findNodeAtLocation(tree, location.slice(0, index));
      if ((parent?.children?.filter(prop => prop.children?.[0]?.value === key).length ?? 0) > 1) {
        throw new Error('清单有重复字段，请手动处理：' + key);
      }
    }
    const list = findNodeAtLocation(tree, location);
    if (list && list.type !== 'array') throw new Error('权限配置必须是数组');
    if (action === 'add') {
      const declaration = '<uses-permission android:name="' + name + '"/>';
      const edits = list ? modify(text, [...location, -1], declaration, {}) : modify(text, location, [declaration], {});
      text = applyEdits(text, edits);
    } else {
      const nodes = list?.children ?? [];
      const matches = nodes.filter(item => typeof item.value === 'string' &&
        /^\s*<uses-permission\s+android:name=(["'])([\w.]+)\1\s*\/>\s*$/.exec(item.value)?.[2] === name);
      if (matches.length !== 1) throw new Error('重复或带条件的权限请手动处理：' + name);
      const target = matches[0]!;
      // Delete only the string and its separator, not adjacent comments.
      const edits = [{ offset: target.offset, length: target.length, content: '' }];
      const scan = createScanner(text, true);
      scan.setPosition(target.offset + target.length);
      scan.scan();
      if (text[scan.getTokenOffset()] === ',') {
        edits.push({ offset: scan.getTokenOffset(), length: 1, content: '' });
      } else if (nodes.length > 1) {
        const prev = nodes[nodes.length - 2]!;
        scan.setPosition(prev.offset + prev.length);
        scan.scan();
        if (text[scan.getTokenOffset()] !== ',') throw new Error('权限列表格式异常');
        edits.unshift({ offset: scan.getTokenOffset(), length: 1, content: '' });
      }
      text = applyEdits(text, edits);
    }
  }
  parseJsonc(text);
  return bom + text;
}

function replaceManifest(file: string, before: string, after: string) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, after, { flag: 'wx', mode: lstatSync(file).mode });
  try {
    if (!lstatSync(file).isFile() || readFileSync(file, 'utf8') !== before) throw new Error('清单已变化，请重新扫描');
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

export function planPermissions(config: BuildConfig, id: string | undefined, selection: unknown, confirm?: string) {
  if (!Array.isArray(selection) || !selection.length || !selection.every(name => typeof name === 'string')) {
    throw new Error('请至少选择一项权限');
  }
  const file = join(config.project, 'manifest.json');
  const revision = profileRevision(file);
  const audit = auditPermissions(config, id);
  const changes: Change[] = [];
  for (const item of audit.permissions) {
    if (!selection.includes(item.name)) continue;
    if (item.change) changes.push({ name: item.name, action: item.change });
  }
  if (changes.length !== selection.length || profileRevision(file) !== revision) throw new Error('建议已变化，请重新扫描');
  const before = readFileSync(file, 'utf8');
  const after = edit(before, changes);
  const token = JSON.stringify([revision, config.applicationId, id, changes]);
  if (confirm === undefined) return { changes, token };
  if (confirm !== token) throw new Error('清单或建议已变化，请重新预览');
  const root = buildWorkspace(config, new SdkRegistry().root);
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'permissions-'));
  writeFileSync(join(dir, 'manifest.json'), before, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, 'change.json'), JSON.stringify({ file, changes }), { flag: 'wx', mode: 0o600 });
  replaceManifest(file, before, after);
  return { backup: basename(dir), path: join(dir, 'manifest.json') };
}

export function restorePermissions(config: BuildConfig, backup: string) {
  if (!/^permissions-[\w-]{6}$/.test(backup)) throw new Error('无效的权限备份');
  const dir = join(buildWorkspace(config, new SdkRegistry().root), backup);
  const original = join(dir, 'manifest.json'), receipt = join(dir, 'change.json');
  const file = join(config.project, 'manifest.json');
  if (!lstatSync(dir).isDirectory() || ![original, receipt, file].every(path => lstatSync(path).isFile())) {
    throw new Error('备份路径异常');
  }
  const record = readObject(receipt);
  if (record.file !== file || !Array.isArray(record.changes) || !record.changes.length ||
      !record.changes.every(c => c && ['add', 'remove'].includes(c.action) && /^[\w.]+$/.test(c.name))) {
    throw new Error('权限备份与当前项目不符');
  }
  const before = readFileSync(original, 'utf8');
  replaceManifest(file, edit(before, record.changes), before);
  return { restored: true };
}
