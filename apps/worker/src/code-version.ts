import { execFileSync } from 'node:child_process';

/** The commit that is running, marked when files differ from it, or null outside a checkout. */
export function codeVersion(): string | null {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  try {
    return git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? '-modified' : '');
  } catch {
    return null;
  }
}
