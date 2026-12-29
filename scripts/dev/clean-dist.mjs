// Run from a package directory. A full build must never trust an earlier, possibly partial one.
import { rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
