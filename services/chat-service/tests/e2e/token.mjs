/**
 * Which token a script acts with.
 *
 * Default: signed locally with JWT_ACCESS_SECRET (fast, no auth-service).
 * With E2E_REAL_LOGIN=1 (run-all.sh --real-login): the token auth-service
 * itself issued for that account, fetched by login.mjs into .tokens.json —
 * the same token the app would hold, through the gateway.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOKENS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tokens.json');

const real = process.env.E2E_REAL_LOGIN === '1' ? JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')) : null;

export const tokenFor = (userId, signLocally) => {
  if (!real) return signLocally();
  if (!real[userId]) throw new Error(`No real-login token for ${userId} — run tests/e2e/login.mjs`);
  return real[userId];
};
