import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { readBuildConfig } from './build.js';
import { checkRevision, writeProfile } from './profile-editor.js';

type Profile = { name: string; config: string };
type Registry = { current: string | null; profiles: Profile[] };

function validName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u.test(name);
}

function describe(profile: Profile) {
  const { project, applicationId, buildType, workspace } = readBuildConfig(profile.config);
  return { ...profile, project, applicationId, buildType, workspace };
}

function find(state: Registry, name: string | null) {
  if (name === null) throw new Error('No current profile; run profile use <name>');
  if (!validName(name)) throw new Error('Invalid profile name');
  const profile = state.profiles.find(item => item.name === name);
  if (!profile) throw new Error('Unknown profile: ' + name);
  return profile;
}

export class ProfileRegistry {
  private readonly root = resolve(process.env.UXBUILDER_PROFILE_HOME || join(homedir(), '.uxbuilder'));
  private readonly file = join(this.root, 'profiles.json');

  private read(): Registry {
    const root = lstatSync(this.root, { throwIfNoEntry: false });
    if (root && !root.isDirectory()) throw new Error('Unsafe profile directory');
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return { current: null, profiles: [] };
    if (!stat.isFile()) throw new Error('Unsafe profile registry');
    const data = readFileSync(this.file, 'utf8');
    try {
      const { current, profiles } = JSON.parse(data) as Registry;
      const names = new Set<string>();
      if (!Array.isArray(profiles)) throw new Error();
      for (const item of profiles) {
        if (!validName(item.name) || names.has(item.name) || typeof item.config !== 'string' || !isAbsolute(item.config)) throw new Error();
        names.add(item.name);
      }
      if (current !== null && !names.has(current)) throw new Error();
      return { current, profiles: profiles.map(({ name, config }) => ({ name, config })) };
    } catch {
      throw new Error('Invalid profile registry: ' + this.file);
    }
  }

  // The exclusive staging file serializes writers; readers always see a complete registry.
  private update<T>(change: (state: Registry) => T): T {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.root).isDirectory()) throw new Error('Unsafe profile directory');
    const pending = this.file + '.lock';
    const fd = openSync(pending, 'wx', 0o600);
    try {
      let result: T;
      try {
        const state = this.read();
        result = change(state);
        writeFileSync(fd, JSON.stringify(state, null, 2) + '\n');
      } finally {
        closeSync(fd);
      }
      renameSync(pending, this.file);
      return result;
    } catch (error) {
      unlinkSync(pending);
      throw error;
    }
  }

  list() {
    const { current, profiles } = this.read();
    return { current, profiles: profiles.map(profile => {
      try { return { ...describe(profile), available: true }; }
      catch { return { ...profile, available: false }; }
    }) };
  }

  config(name?: string) {
    const state = this.read();
    return find(state, name ?? state.current).config;
  }

  add(name: string, path: string) {
    if (!validName(name)) throw new Error('Invalid profile name');
    const profile = { name, config: resolve(path) };
    const summary = describe(profile);
    return this.update(state => {
      if (state.profiles.some(item => item.name === name)) throw new Error('Profile already exists: ' + name);
      state.profiles.push(profile);
      return summary;
    });
  }

  use(name: string, revision?: string) {
    return this.update(state => {
      const profile = find(state, name);
      if (revision !== undefined) checkRevision(profile.config, revision);
      const summary = describe(profile);
      state.current = name;
      return summary;
    });
  }

  save(name: string, draft: unknown, revision?: string) {
    if (!validName(name)) throw new Error('配置名称须以文字或数字开头，最多 64 个字符，可包含点、短横线和下划线。');
    return this.update(state => {
      const existing = state.profiles.find(item => item.name === name);
      if (existing && !revision) throw new Error('已存在同名配置，请更换名称。');
      if (!existing && revision) throw new Error('配置已被移除，请刷新。');
      const prior = existing && checkRevision(existing.config, revision!);
      const config = writeProfile(this.root, draft, prior?.optimizationConfig);
      if (existing) existing.config = config;
      else state.profiles.push({ name, config });
      return { saved: name };
    });
  }

  remove(name: string, revision?: string) {
    return this.update(state => {
      const profile = find(state, name);
      if (revision !== undefined) checkRevision(profile.config, revision);
      state.profiles.splice(state.profiles.indexOf(profile), 1);
      if (state.current === name) state.current = null;
      return { removed: name, current: state.current };
    });
  }
}
