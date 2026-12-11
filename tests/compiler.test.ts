import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { inspectProject } from '../packages/builder-core/project.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileProject, decodeCli, inspectAndroidOutput, verifyCompileLog } from '../packages/builder-core/compiler.js';
import type { Runner } from '../packages/builder-core/compiler.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const roots: string[] = [];
const identity = { appId: '__UNI__TEST', versionName: '1.2.3', versionCode: 123 };
function put(root: string, path: string, content: string) {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'p3-test-'));
  roots.push(root);
  const project = join(root, 'source');
  const hbuilderx = join(root, 'hx');
  const workspace = join(root, 'work');
  put(project, 'manifest.json', JSON.stringify({ name: 'Test', appid: identity.appId, versionName: identity.versionName, versionCode: identity.versionCode, 'uni-app-x': {} }));
  put(project, 'pages.json', '{}');
  put(project, 'App.uvue', 'test');
  put(project, 'main.uts', 'test');
  put(project, 'unpackage/old.txt', 'old');
  put(hbuilderx, 'cli.exe', 'fixture');
  put(hbuilderx, 'HBuilderX.exe', 'fixture');
  mkdirSync(join(hbuilderx, 'plugins'));
  return { project, hbuilderx, workspace };
}
function output(root: string, code = '123') {
  put(root, identity.appId + '/www/manifest.json', JSON.stringify({ id: identity.appId, version: { name: identity.versionName, code }, 'uni-app-x': { compilerVersion: '4.87' } }));
  put(root, 'uniappx/app-android/src/index.kt', 'fixture');
  put(root, 'uni_modules/test/utssdk/app-android/src/index.kt', 'fixture');
}
const success = '编译器版本：4.87（uni-app x）\n导出 android 成功\nError: unrelated iOS warning\n导出 ios 成功';
function runner(overrides: Partial<Record<string, string>> = {}): Runner {
  return (_cli, args) => {
    const command = args[0] ?? '';
    if (command === 'publish') {
      const copy = args[args.length - 1] ?? '';
      expect(existsSync(join(copy, 'unpackage'))).toBe(false);
      output(join(copy, 'unpackage/resources/app-android'));
    }
    const text = overrides[command] ?? ({ open: '', ver: '4.87.2025121004', project: '项目导入成功', publish: success }[command] ?? '');
    return { status: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0) };
  };
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
describe('P3 compiler', () => {
  it('does not pass signing environment variables to the real HBuilderX process adapter', () => {
    const options = fixture(), delegate = runner();
    const keys = ['KEYSTORE', 'KEY_ALIAS', 'STORE_PASSWORD', 'KEY_PASSWORD'].map(name => 'UXBUILDER_ANDROID_' + name);
    for (const key of keys) vi.stubEnv(key, 'synthetic-signing-value');
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    vi.mocked(spawnSync).mockImplementation((cli, args, options) => {
      for (const key of keys) expect(options?.env?.[key]).toBeUndefined();
      const result = delegate(String(cli), args as string[], 30_000);
      return { ...result, pid: 1, signal: null, output: [null, result.stdout, result.stderr] };
    });
    expect(compileProject(options).passed).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(4);
  });
  it('decodes GBK import marker and UTF-8', () => {
    expect(decodeCli(Buffer.from('cfeec4bfb5bcc8ebb3c9b9a6', 'hex'))).toBe('项目导入成功');
    expect(decodeCli(Buffer.from(success))).toBe(success);
  });
  it('accepts Android success with later iOS warning', () => expect(() => verifyCompileLog(success)).not.toThrow());
  it('rejects empty, failure and wrong version logs', () => {
    for (const log of ['', success + '\n导出 android 失败 EPERM', '编译器版本：4.88\n导出 android 成功']) expect(() => verifyCompileLog(log)).toThrow();
  });
  it('imports isolated copy, inventories output, and preserves source', () => {
    const opts = fixture();
    const report = compileProject(opts, runner());
    expect(report.passed).toBe(true);
    expect(report.artifacts.kotlinCount).toBe(1);
    expect(report.artifacts.plugins[0]?.id).toBe('test');
    expect(readFileSync(join(opts.project, 'unpackage/old.txt'), 'utf8')).toBe('old');
    expect(report.commands.map(command => command.name)).toEqual(['open', 'version', 'project-open', 'compile']);
  });
  it.each([{ ver: '4.88' }, { project: '' }, { publish: '' }, { publish: '导出 android 失败 EPERM' }])('rejects invalid CLI result %j', overrides => {
    expect(() => compileProject(fixture(), runner(overrides))).toThrow();
  });
  it('rejects nonzero exit and timeout', () => {
    for (const result of [{ status: 1 }, { status: null, error: new Error('ETIMEDOUT') }]) {
      expect(() => compileProject(fixture(), () => ({ ...result, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }))).toThrow();
    }
  });
  it('rejects wrong exported identity and missing Kotlin entry', () => {
    const root = fixture().workspace;
    output(root, '124');
    expect(() => inspectAndroidOutput(root, identity)).toThrow('identity mismatch');
    output(root);
    rmSync(join(root, 'uniappx/app-android/src/index.kt'));
    expect(() => inspectAndroidOutput(root, identity)).toThrow('Missing Kotlin entry');
  });
  it('rejects workspace alias into source before invoking CLI', () => {
    const opts = fixture();
    symlinkSync(opts.project, opts.workspace, 'junction');
    expect(() => compileProject(opts, () => { throw new Error('CLI should not run'); })).toThrow('Unsafe workspace root');
  });
  it('uses different project names for repeated runs', () => {
    const opts = fixture();
    const names: string[] = [];
    const delegate = runner();
    const record: Runner = (cli, args, timeout) => {
      if (args[0] === 'project') names.push(basename(args[3] ?? ''));
      return delegate(cli, args, timeout);
    };
    compileProject(opts, record);
    compileProject(opts, record);
    expect(new Set(names).size).toBe(2);
  });
  it.each([true, false])('detects original output mutation even when compile fails: %s', fail => {
    const opts = fixture();
    const delegate = runner();
    expect(() => compileProject(opts, (cli, args, timeout) => {
      if (args[0] === 'publish') {
        put(opts.project, 'unpackage/old.txt', 'changed');
        if (fail) return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      return delegate(cli, args, timeout);
    })).toThrow('Original project files changed');
  });
  it('rejects version marker appearing only after Android success', () => {
    expect(() => verifyCompileLog('导出 android 成功\n编译器版本：4.87\n导出 ios 成功')).toThrow('Android compiler version');
    expect(() => verifyCompileLog('编译器版本：4.88\n导出 android 成功\n编译器版本：4.87')).toThrow('Android compiler version');
  });
  it('requires nonempty declared native artifacts for emitted plugins, not unused plugins', () => {
    const opts = fixture();
    for (const id of ['test', 'unused']) {
      put(opts.project, 'uni_modules/' + id + '/package.json', JSON.stringify({ id, version: '1.0.0' }));
      put(opts.project, 'uni_modules/' + id + '/utssdk/app-android/libs/test.aar', 'fixture');
    }
    const root = opts.workspace;
    output(root);
    const declared = inspectProject(opts.project).plugins;
    expect(() => inspectAndroidOutput(root, identity, declared)).toThrow('Missing declared UTS library');
    const library = 'uni_modules/test/utssdk/app-android/libs/test.aar';
    put(root, library, '');
    expect(() => inspectAndroidOutput(root, identity, declared)).toThrow('Empty UTS artifact');
    put(root, library, 'fixture');
    expect(inspectAndroidOutput(root, identity, declared).plugins).toHaveLength(1);
  });
  it('rejects workspace inside source', () => {
    const opts = fixture();
    expect(() => compileProject({ ...opts, workspace: join(opts.project, 'work') }, runner())).toThrow('outside project');
  });
});
