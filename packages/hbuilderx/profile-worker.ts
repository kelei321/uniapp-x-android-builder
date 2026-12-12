import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ProfileRegistry } from '../builder-core/profiles.js';
import { previewLaunch } from '../builder-core/launch.js';
import { checkRevision, editProfile } from '../builder-core/profile-editor.js';

type Request = { action: string; name?: string; revision?: string; draft?: unknown; project?: string };

export function manage({ action, name, revision, draft, project }: Request) {
  const registry = new ProfileRegistry();
  if (action === 'launch' && project) return previewLaunch(project, draft);
  if (action === 'list') {
    const { current, profiles } = registry.list();
    return { current, profiles: profiles.map(profile => {
      try {
        const { config, abiFilters, minify, revision } = editProfile(profile.config);
        return { name: profile.name, revision, project: config.project, applicationId: config.applicationId,
          workspace: config.workspace, outputDir: config.outputDir,
          buildType: config.buildType, abiFilters, minify, certificate: config.signing && basename(config.signing.keystore) };
      } catch {
        return { name: profile.name, unavailable: true };
      }
    }) };
  }
  if (action === 'new') {
    const tools = name ? editProfile(registry.config(name)).config : undefined;
    return { config: { hbuilderx: tools?.hbuilderx ?? join(import.meta.dirname, '../../../..'),
      javaHome: tools?.javaHome ?? process.env.JAVA_HOME,
      androidSdk: tools?.androidSdk ?? process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT,
      gradleUserHome: tools?.gradleUserHome, buildType: 'debug' } };
  }
  if (!name) throw new Error('请选择配置。');
  if (action === 'save') return registry.save(name, draft, revision);
  if (action === 'edit') return editProfile(registry.config(name));
  if (!revision) throw new Error('请刷新配置。');
  if (action === 'certificate') {
    const { signing } = checkRevision(registry.config(name), revision);
    if (!signing) throw new Error('该配置没有绑定本地证书。');
    return { signing };
  }
  if (action === 'remove') return registry.remove(name, revision);
  if (action === 'use') {
    registry.use(name, revision);
    return { current: name };
  }
  throw new Error('未知配置操作。');
}

if (process.send && process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.once('message', (request: Request) => {
    try {
      process.send?.({ result: manage(request) });
    } catch (error) {
      process.send?.({ error: error instanceof Error ? error.message : '配置操作失败。' });
    }
  });
}
