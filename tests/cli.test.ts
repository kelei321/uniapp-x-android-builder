import { describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/commands.js';

describe('CLI foundation', () => {
  it.each([{ args: [] }, { args: ['-h'] }, { args: ['--help'] }])('prints help for $args', ({ args }) => {
    const result = runCli(args, '0.1.0');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: uxbuilder');
    expect(result.stderr).toBe('');
  });
  it.each(['-v', '--version'])('prints version for %s', (flag) => {
    expect(runCli([flag], '1.2.3')).toEqual({ exitCode: 0, stdout: '1.2.3\n', stderr: '' });
  });
  it.each([{ args: ['build'] }, { args: ['--help', 'unexpected'] }, { args: ['--version', '--help'] }])('rejects unsupported arguments $args', ({ args }) => {
    const result = runCli(args, '0.1.0');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unsupported arguments');
  });
});
