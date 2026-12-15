#!/usr/bin/env node
/**
 * Starts every service in one terminal, with prefixed and colourised output.
 * Zero dependencies — the services are independent packages by design, so there
 * is no workspace runner to lean on.
 *
 *   node dev.mjs            start all services
 *   node dev.mjs auth user  start only the named services
 *
 * A service with no node_modules, or whose package-lock.json changed since the
 * last install, gets `npm install` first — so a fresh copy (unzipped, cloned)
 * starts with this one command. node_modules is never shipped: packages built
 * on Windows do not run on a Mac.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const SERVICES = [
  { key: 'gateway', dir: 'services/api-gateway', color: '\x1b[36m' },
  { key: 'auth', dir: 'services/auth-service', color: '\x1b[35m' },
  { key: 'user', dir: 'services/user-service', color: '\x1b[32m' },
  { key: 'hotspot', dir: 'services/hotspot-service', color: '\x1b[33m' },
  { key: 'feed', dir: 'services/feed-service', color: '\x1b[34m' },
  // Was missing here while every other service pushed to it, so a local stack
  // looked healthy right up until something tried to send a notification.
  { key: 'notify', dir: 'services/notification-service', color: '\x1b[90m' },
  { key: 'chat', dir: 'services/chat-service', color: '\x1b[91m' },
];

const RESET = '\x1b[0m';
const requested = process.argv.slice(2);
const selected = requested.length
  ? SERVICES.filter((service) => requested.includes(service.key))
  : SERVICES;

if (!selected.length) {
  console.error(`Unknown service. Available: ${SERVICES.map((s) => s.key).join(', ')}`);
  process.exit(1);
}

/** True when the service has never been installed, or its lockfile moved on since. */
const needsInstall = (dir) => {
  const installed = path.join(dir, 'node_modules', '.package-lock.json');
  if (!fs.existsSync(installed)) return true;
  const lock = path.join(dir, 'package-lock.json');
  return fs.existsSync(lock) && fs.statSync(lock).mtimeMs > fs.statSync(installed).mtimeMs;
};

for (const service of selected) {
  const dir = path.join(ROOT, service.dir);
  if (!needsInstall(dir)) continue;
  console.log(`${service.color}[${service.key.padEnd(7)}]${RESET} installing packages (first run or package-lock changed)…`);
  const result = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, shell: true, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`${service.color}[${service.key.padEnd(7)}]${RESET} npm install failed — fix the error above, then run again.`);
    process.exit(1);
  }
}

const children = [];

for (const service of selected) {
  const label = service.key.padEnd(7);
  const child = spawn('npm', ['run', 'dev'], {
    cwd: path.join(ROOT, service.dir),
    shell: true, // required for npm.cmd resolution on Windows
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pipe = (stream, isError) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const out = `${service.color}[${label}]${RESET} ${line}`;
        if (isError) console.error(out);
        else console.log(out);
      }
    });
  };

  pipe(child.stdout, false);
  pipe(child.stderr, true);

  child.on('exit', (code) => {
    console.log(`${service.color}[${label}]${RESET} exited with code ${code}`);
  });

  children.push(child);
}

const stopAll = () => {
  for (const child of children) child.kill('SIGINT');
  process.exit(0);
};

process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
