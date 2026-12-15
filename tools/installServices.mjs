#!/usr/bin/env node
/**
 * Installs every service's packages. Runs as the root package's `postinstall`,
 * so a single `npm install` (or `npm ci`) at the repo root, which is all Azure's
 * build and the GitHub Actions workflow do, also installs the seven services.
 *
 * With NODE_ENV=production dev dependencies are skipped.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVICES_DIR = path.join(ROOT, 'services');
const production = process.env.NODE_ENV === 'production';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const dirs = fs
  .readdirSync(SERVICES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(SERVICES_DIR, entry.name))
  .filter((dir) => fs.existsSync(path.join(dir, 'package.json')));

for (const dir of dirs) {
  const hasLock = fs.existsSync(path.join(dir, 'package-lock.json'));
  const args = [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund'];
  if (production) args.push('--omit=dev');

  console.log(`\n> ${path.basename(dir)}: npm ${args.join(' ')}`);
  const result = spawnSync(npm, args, { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    console.error(`npm failed in ${dir}`);
    process.exit(result.status ?? 1);
  }
}
