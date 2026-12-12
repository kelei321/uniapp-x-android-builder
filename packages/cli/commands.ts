import { ProfileRegistry } from '../builder-core/profiles.js';
import { auditPermissions } from '../builder-core/permissions.js';
import { cleanup, compare, diagnoseSession, exportSession, history, reinstall } from '../builder-core/history.js';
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

const HELP = `Usage: uxbuilder <command>

Builds (choose one source: --config <path> | --profile <name> | --current):
  build <source>                            Build a fresh APK from source
  base build <source>                       Build a custom Android debug base
  base install <source> [--device <serial>] Install the verified base
  history list <source>                     List completed sessions, newest first
  permissions [id] <source>                 Audit project or compare it with a built APK
  history diagnose <id> <source>            Explain a failed build and suggest a fix
  history export <id> <source>              Copy a verified APK to outputDir
  history compare <from> <to> <source>      Compare two sessions
  history install <id> <source> [--device <serial>]
  history preview <id> <source>             Measure disposable Gradle files
  history clean <id> <bytes> <source>       Remove the previewed Gradle copy

Local profiles:
  profile add <name> --config <path>         Register a JSONC file by name
  profile list                              Show registered profiles and current selection
  profile use <name>                        Select a profile for --current
  profile remove <name>                     Forget a profile without deleting its file

Examples:
  uxbuilder build --config project.jsonc
  uxbuilder base build --profile warehouse

Other commands:
  inspect --project <path>
  doctor [--hbuilderx <path>]
  sdk <import|list|inspect|verify>
  compile --project <path> --hbuilderx <path> --workspace <path>
  gradle build --sdk-version <version> --android-sdk <path> --java-home <path> --workspace <path>
    [--gradle-user-home <path>] [--build-type <debug|release>]
    [--business-output <path> --application-id <id> --icon-root <path> [--optimization-config <path>]]

Options:
  -h, --help      Show help
  -v, --version   Show version
  --build-type    Default: debug; release requires local signing environment
`;

export function runCli(args: readonly string[], version: string): CliResult {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    return { exitCode: 0, stdout: HELP, stderr: '' };
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
    return { exitCode: 0, stdout: `${version}\n`, stderr: '' };
  }
  try {
    if (args[0] === 'profile') {
      const registry = new ProfileRegistry();
      const [, action, name, flag, path] = args;
      let result;
      if (action === 'list' && args.length === 2) result = registry.list();
      else if (action === 'add' && args.length === 5 && name && flag === '--config' && path?.trim() && !path.startsWith('--')) {
        result = registry.add(name, path);
      } else if (action === 'use' && args.length === 3 && name) result = registry.use(name);
      else if (action === 'remove' && args.length === 3 && name) result = registry.remove(name);
      else throw new Error('Usage: profile add <name> --config <path> | profile list | profile use <name> | profile remove <name>');
      return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
    }
    if (args[0] === 'permissions' || args[0] === 'history' || args[0] === 'base' || (args[0] === 'build' && args.length > 1)) {
      const audit = args[0] === 'permissions';
      const id = audit && args[1] && !args[1].startsWith('--') ? args[1] : undefined;
      const base = args[0] === 'base';
      const action = args[0] === 'history' ? args[1] : undefined;
      if (args[0] === 'history' && (!action || !['list', 'compare', 'diagnose', 'export', 'install', 'preview', 'clean'].includes(action))) {
        throw new Error('Usage: history list | compare | diagnose | export | install | preview | clean');
      }
      const install = (base || !!action) && args[1] === 'install';
      const offset = action === 'list' ? 2 : action === 'compare' || action === 'clean' ? 4 : 3;
      const source = args.slice(action ? offset : base || id ? 2 : 1);
      let device;
      if (install && source.at(-2) === '--device') {
        device = source.pop();
        source.pop();
        if (!device?.trim() || device.startsWith('-')) throw new Error('Invalid device serial');
      }
      const [flag, value] = source;
      const current = flag === '--current' && source.length === 1;
      const explicit = (flag === '--config' || flag === '--profile') && source.length === 2 && value?.trim() && !value.startsWith('--');
      if ((base && !install && args[1] !== 'build') || (!current && !explicit)) {
        throw new Error('Usage: build | base build | base install | history | permissions with --config <path>, --profile <name> or --current');
      }
      const path = flag === '--config' ? value! : new ProfileRegistry().config(value);
      if (audit) {
        const result = auditPermissions(readBuildConfig(path), id);
        return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
      }
      if (action) {
        const config = readBuildConfig(path);
        const id = args[2]!;
        let result;
        if (action === 'list') result = history(config);
        else if (action === 'compare') result = compare(config, id, args[3]!);
        else if (action === 'diagnose') result = diagnoseSession(config, id);
        else if (action === 'export') result = exportSession(config, id);
        else if (action === 'install') result = reinstall(config, id, device);
        else result = cleanup(config, id, action === 'clean' ? Number(args[3]) : undefined);
        return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
      }
      const result = install ? installBase(readBuildConfig(path), device) : base ? buildBase(path) : buildProject(path);
      return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + '\n', stderr: '' };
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
