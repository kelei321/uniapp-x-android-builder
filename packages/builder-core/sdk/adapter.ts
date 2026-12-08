import { ZipArchive } from './zip.js';
import { asObject } from '../jsonc.js';

export const RUNTIME = 'SDK/libs/app-runtime-release.aar';
const native = 'uniappxnativepackage/';
export const REQUIRED = [
  RUNTIME, 'SDK/libs/app-common-release.aar', 'SDK/libs/framework-release.aar',
  'SDK/libs/uts-runtime-release.aar', 'SDK/libs/dcloud-layout-release.aar',
  'plugins/uts-kotlin-gradle-plugin-0.0.1.jar', 'plugins/uts-kotlin-compiler-plugin-0.0.1.jar',
  native + 'build.gradle', native + 'settings.gradle', native + 'app/build.gradle',
  native + 'uniappx/build.gradle', native + 'gradle/libs.versions.toml',
  native + 'gradle/wrapper/gradle-wrapper.properties', native + 'gradle/wrapper/gradle-wrapper.jar',
  native + 'gradlew', native + 'gradlew.bat',
] as const;

function match(text: string, pattern: RegExp, label: string): string {
  const value = pattern.exec(text)?.[1];
  if (!value) throw new Error('Missing SDK configuration: ' + label);
  return value;
}

function checkClassArchive(archive: ZipArchive, label: string): void {
  const entry = archive.entries.find(item => !item.directory && item.name.endsWith('.class'));
  if (!entry) throw new Error('Missing class in SDK binary: ' + label);
  const bytes = archive.read(entry);
  if (bytes.length < 4 || bytes.readUInt32BE(0) !== 0xcafebabe) throw new Error('Invalid class in SDK binary: ' + label);
}

export function inspectSdkLayout(read: (name: string) => Buffer, paths: readonly string[]) {
  const set = new Set(paths);
  for (const name of REQUIRED) if (!set.has(name)) throw new Error('Missing SDK file: ' + name);
  let runtime: ZipArchive | undefined;
  for (const name of REQUIRED) {
    const bytes = read(name);
    if (bytes.length === 0) throw new Error('Empty required SDK file: ' + name);
    if (name.endsWith('.aar')) {
      const binary = new ZipArchive(bytes);
      if (binary.file('AndroidManifest.xml').length === 0) throw new Error('Empty AAR manifest: ' + name);
      checkClassArchive(new ZipArchive(binary.file('classes.jar')), name);
      if (name === RUNTIME) runtime = binary;
    } else if (name.endsWith('.jar')) checkClassArchive(new ZipArchive(bytes), name);
  }
  if (!runtime) throw new Error('Missing SDK runtime');
  const version = asObject(JSON.parse(runtime.file('assets/uni-app-x/version.json').toString('utf8')), 'SDK runtime version');
  const dev = asObject(version.devVersion, 'SDK devVersion');
  if (version.version !== '4.87' || version.hxVersion !== '4.87' || version.uniRuntimeVersion !== '4.87' || dev.code !== 14196) {
    throw new Error('Unsupported SDK runtime; expected 4.87 build 14196');
  }
  const text = (name: string) => read(native + name).toString('utf8');
  const catalog = text('gradle/libs.versions.toml');
  const app = text('app/build.gradle');
  const library = text('uniappx/build.gradle');
  const toolchain = {
    gradle: match(text('gradle/wrapper/gradle-wrapper.properties'), /gradle-([\d.]+)-(?:bin|all)\.zip/, 'Gradle'),
    agp: match(catalog, /^\s*agp\s*=\s*"([\d.]+)"/m, 'AGP'),
    kotlin: match(catalog, /^\s*kotlin\s*=\s*"([\d.]+)"/m, 'Kotlin'),
    appCompileSdk: Number(match(app, /^\s*compileSdk\s+(\d+)\b/m, 'app compileSdk')),
    appTargetSdk: Number(match(app, /^\s*targetSdk\s+(\d+)\b/m, 'app targetSdk')),
    appMinSdk: Number(match(app, /^\s*minSdk\s+(\d+)\b/m, 'app minSdk')),
    libraryCompileSdk: Number(match(library, /^\s*compileSdk\s+(\d+)\b/m, 'library compileSdk')),
    libraryMinSdk: Number(match(library, /^\s*minSdk\s+(\d+)\b/m, 'library minSdk')),
  };
  if (toolchain.gradle !== '8.14.3' || toolchain.agp !== '8.12.0' || toolchain.kotlin !== '2.2.0') {
    throw new Error('Unsupported 4.87 toolchain configuration');
  }
  return {
    version: '4.87', buildCode: 14196, adapter: 'android-vdom-4.87-14196',
    toolchain,
    aarCount: paths.filter(name => /^SDK\/libs\/[^/]+\.aar$/i.test(name)).length,
    jarCount: paths.filter(name => /^SDK\/libs\/[^/]+\.jar$/i.test(name)).length,
    compilerPluginCount: paths.filter(name => /^plugins\/uts-kotlin-.*\.jar$/i.test(name)).length,
  };
}
