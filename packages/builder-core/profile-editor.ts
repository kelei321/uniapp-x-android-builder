import { lstatSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { buildWorkspace, outputDirectory, parseBuildConfig, readBuildConfig } from './build.js';
import { SdkRegistry } from './sdk/registry.js';
import { asObject } from './jsonc.js';
import { parseOptimizationConfig, readOptimizationConfig } from './optimization.js';
import { inspectProject } from './project.js';
import { previewLaunch } from './launch.js';
import { validateSigningIdentity } from './signing.js';

// Include the shared optimization file in the edit/build conflict check.
export function profileRevision(path: string, optimization?: string) {
  return JSON.stringify([path, optimization].filter((file): file is string => !!file).map(file => {
    const stat = lstatSync(file, { bigint: true });
    return [file, String(stat.mtimeNs), String(stat.size)];
  }));
}

export function editProfile(path: string) {
  const { optimizationConfig, ...config } = readBuildConfig(path);
  const opt = optimizationConfig ? readOptimizationConfig(optimizationConfig) : undefined;
  return { revision: profileRevision(path, optimizationConfig), config,
    abiFilters: opt?.abiFilters, minify: opt?.minify, requiresR8: !!(opt?.sdkLibraries || opt?.excludeMaven.length) };
}

export function checkRevision(file: string, revision: string) {
  const config = readBuildConfig(file);
  if (profileRevision(file, config.optimizationConfig) !== revision) throw new Error('配置已变化，请刷新后重新编辑。');
  return config;
}

// Publish a new local snapshot via the registry. Never rewrite an imported JSONC
// or a dependency allowlist that may also be used by another project.
export function writeProfile(root: string, draft: unknown, previous?: string) {
  const form = asObject(draft, '配置');
  const raw = asObject(form.config, '项目配置');
  if (raw.optimizationConfig !== undefined) throw new Error('不能通过面板指定优化文件。');
  for (const key of ['project', 'workspace', 'outputDir', 'androidSdk', 'javaHome', 'gradleUserHome', 'hbuilderx']) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== 'string' || !isAbsolute(value))) throw new Error(key + ' 需要绝对路径。');
  }
  if (raw.signing !== undefined) {
    const signing = asObject(raw.signing, '签名');
    if (typeof signing.keystore !== 'string' || !isAbsolute(signing.keystore)) throw new Error('请选择证书文件。');
  }
  const config = parseBuildConfig(raw, root);
  if (raw.launch !== undefined) previewLaunch(config.project, raw.launch);
  if (config.signing) validateSigningIdentity(config.signing.keystore, config.signing.keyAlias);
  if (inspectProject(config.project).renderer === 'vapor') throw new Error('仅支持 4.87 VDOM 项目。');
  for (const directory of [config.androidSdk, config.javaHome, config.hbuilderx, dirname(config.workspace), config.gradleUserHome]) {
    if (directory && !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error('目录不可用：' + directory);
  }
  buildWorkspace(config, new SdkRegistry().root);
  if (config.outputDir) outputDirectory(config);
  const prior = previous ? readOptimizationConfig(previous) : undefined;
  const minify = form.minify ?? (config.buildType === 'release');
  const optimization = parseOptimizationConfig({ ...prior, abiFilters: form.abiFilters, minify });
  if (!optimization.minify && (optimization.sdkLibraries || optimization.excludeMaven.length)) {
    throw new Error('现有依赖裁剪规则需要开启 R8。');
  }
  const folder = mkdtempSync(join(root, 'profile-'));
  function store(name: string, data: unknown) {
    const file = join(folder, name);
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return file;
  }
  if (prior && prior.minify === optimization.minify && JSON.stringify(prior.abiFilters) === JSON.stringify(optimization.abiFilters)) {
    config.optimizationConfig = previous;
  } else if (prior || optimization.abiFilters || form.minify !== undefined) {
    config.optimizationConfig = store('optimization.json', optimization);
  }
  return store('build.json', config);
}
