import { inspectProject } from '../builder-core/project.js';
import { diagnoseEnvironment } from '../builder-core/doctor.js';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const HELP = 'Usage: uxbuilder [--help | --version | inspect --project <path> | doctor [--hbuilderx <path>]]\n\nOptions:\n  -h, --help      Show help\n  -v, --version   Show version\n';

export function runCli(args: readonly string[], version: string): CliResult {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    return { exitCode: 0, stdout: HELP, stderr: '' };
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
    return { exitCode: 0, stdout: `${version}\n`, stderr: '' };
  }
  try {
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
