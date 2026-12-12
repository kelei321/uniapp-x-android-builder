import { compileProject } from '../builder-core/compiler.js';
import { buildAndroidOffline } from '../builder-core/gradle.js';
import { SdkRegistry } from '../builder-core/sdk/registry.js';
import { inspectProject } from '../builder-core/project.js';
import { diagnoseEnvironment } from '../builder-core/doctor.js';
import { installBase } from '../builder-core/base-install.js';
import { buildBase, buildProject, readBuildConfig } from '../builder-core/build.js';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const HELP = 'Usage: uxbuilder [--help | --version | build --config <path> | base build --config <path> | base install --config <path> [--device <serial>] | inspect --project <path> | doctor [--hbuilderx <path>] | sdk <import|list|inspect|verify> | compile --project <path> --hbuilderx <path> --workspace <path> | gradle build --sdk-version <version> --android-sdk <path> --java-home <path> --workspace <path> [--build-type <debug|release>] [--business-output <path> --application-id <id> --icon-root <path> [--optimization-config <path>]]]\n\nOptions:\n  -h, --help      Show help\n  -v, --version   Show version\n  --config       Local JSONC profile for a fresh source-to-APK build\n  --build-type   Default: debug; release requires local signing environment\n';

export function runCli(args: readonly string[], version: string): CliResult {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    return { exitCode: 0, stdout: HELP, stderr: '' };
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
    return { exitCode: 0, stdout: `${version}\n`, stderr: '' };
  }
  try {
    if (args[0] === 'base') {
      const install = args[1] === 'install';
      if ((!install && args[1] !== 'build') || args[2] !== '--config' || !args[3]?.trim() || args[3].startsWith('--') ||
          (args.length !== 4 && !(install && args.length === 6 && args[4] === '--device' && args[5]?.trim() && !args[5].startsWith('-')))) {
        throw new Error('Usage: base build --config <path> | base install --config <path> [--device <serial>]');
      }
      const result = install ? installBase(readBuildConfig(args[3]), args[5]) : buildBase(args[3]);
      return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'build' && args.length > 1) {
      if (args.length !== 3 || args[1] !== '--config' || !args[2]?.trim() || args[2].startsWith('--')) throw new Error('Usage: build --config <path>');
      return { exitCode: 0, stdout: JSON.stringify(buildProject(args[2]), null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'gradle' && args[1] === 'build') {
      const values = new Map<string, string>();
      const allowed = new Set(['--sdk-version', '--android-sdk', '--java-home', '--workspace', '--gradle-user-home', '--business-output', '--application-id', '--icon-root', '--optimization-config', '--build-type']);
      for (let index = 2; index < args.length; index += 2) {
        const key = args[index];
        const value = args[index + 1];
        if (!key || !allowed.has(key) || !value || value.startsWith('--') || values.has(key)) throw new Error('Invalid Gradle build arguments');
        values.set(key, value);
      }
      for (const key of ['--sdk-version', '--android-sdk', '--java-home', '--workspace']) {
        if (!values.has(key)) throw new Error('Missing required Gradle build argument: ' + key);
      }
      const businessKeys = ['--business-output', '--application-id', '--icon-root'];
      const buildType = values.get('--build-type') ?? 'debug';
      if (buildType !== 'debug' && buildType !== 'release') throw new Error('Invalid --build-type; expected debug or release');
      const businessRequested = businessKeys.some(key => values.has(key));
      if (values.has('--optimization-config') && !businessRequested) throw new Error('Optimization config requires a business build');
      if (businessRequested && !businessKeys.every(key => values.has(key))) throw new Error('Business build requires --business-output, --application-id and --icon-root together');
      const report = buildAndroidOffline({
        sdkVersion: values.get('--sdk-version')!,
        androidSdk: values.get('--android-sdk')!,
        javaHome: values.get('--java-home')!,
        workspace: values.get('--workspace')!,
        gradleUserHome: values.get('--gradle-user-home'),
        optimizationConfig: values.get('--optimization-config'),
        buildType,
        ...(businessRequested ? { business: { output: values.get('--business-output')!, applicationId: values.get('--application-id')!, iconRoot: values.get('--icon-root')! } } : {}),
      });
      return { exitCode: 0, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'compile' && args.length === 7 && args[1] === '--project' && args[3] === '--hbuilderx' && args[5] === '--workspace' && args[2] && args[4] && args[6]) {
      const report = compileProject({ project: args[2], hbuilderx: args[4], workspace: args[6] });
      return { exitCode: 0, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'sdk') {
      const registry = new SdkRegistry();
      let result: unknown;
      if (args.length === 2 && args[1] === 'list') result = registry.list();
      else if (args.length === 4 && args[2] === '--version' && args[3] && args[1] === 'inspect') result = registry.inspect(args[3]);
      else if (args.length === 4 && args[2] === '--version' && args[3] && args[1] === 'verify') result = registry.verify(args[3]);
      else if (args[1] === 'import' && args[2] === '--file' && args[3] && (args.length === 4 || (args.length === 6 && args[4] === '--sha256' && args[5]))) {
        const record = registry.importArchive(args[3], args[5]);
        result = registry.inspect(record.layout.version);
      } else throw new Error('Usage: sdk import --file <zip> [--sha256 <hex>] | sdk list | sdk inspect --version <version> | sdk verify --version <version>');
      return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
    }
    if (args.length === 3 && args[0] === 'inspect' && args[1] === '--project' && args[2]?.trim()) {
      return { exitCode: 0, stdout: JSON.stringify(inspectProject(args[2]), null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'doctor' && (args.length === 1 || (args.length === 3 && args[1] === '--hbuilderx' && args[2]?.trim()))) {
      const report = diagnoseEnvironment({ hbuilderx: args[2] });
      return { exitCode: report.ready ? 0 : 1, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' };
    }
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: (error instanceof Error ? error.message : String(error)) + '\n' };
  }
  return { exitCode: 1, stdout: '', stderr: `Unsupported arguments: ${args.map((arg) => JSON.stringify(arg)).join(' ')}\nRun uxbuilder --help for usage.\n` };
}
