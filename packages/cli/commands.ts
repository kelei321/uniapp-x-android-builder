export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const HELP = 'Usage: uxbuilder [--help | --version]\n\nOptions:\n  -h, --help      Show help\n  -v, --version   Show version\n';

export function runCli(args: readonly string[], version: string): CliResult {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    return { exitCode: 0, stdout: HELP, stderr: '' };
  }
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
    return { exitCode: 0, stdout: `${version}\n`, stderr: '' };
  }
  return { exitCode: 1, stdout: '', stderr: `Unsupported arguments: ${args.map((arg) => JSON.stringify(arg)).join(' ')}\nRun uxbuilder --help for usage.\n` };
}
