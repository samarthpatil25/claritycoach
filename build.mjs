// Copies the static site into _site so node_modules and server code are never published.
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
const skip = new Set(['node_modules', 'netlify', '_site', '.git', '.netlify', 'package.json', 'package-lock.json', 'build.mjs', 'netlify.toml']);
rmSync('_site', { recursive: true, force: true });
mkdirSync('_site');
for (const f of readdirSync('.')) if (!skip.has(f)) cpSync(f, '_site/' + f, { recursive: true });
console.log('Static site copied to _site');
