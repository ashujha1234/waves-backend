/**
 * Real login for the e2e run: asks auth-service, through the gateway, for an
 * access token for each test account (POST /auth/dev/token — development
 * only) and writes them to .tokens.json for token.mjs. run-all.sh
 * --real-login calls this first and deletes the file at the end.
 *
 *   node tests/e2e/login.mjs
 */
import fs from 'node:fs';

import { TEST_USERS } from './accounts.mjs';
import { TOKENS_FILE } from './token.mjs';

const B = process.env.E2E_BASE_URL || 'http://localhost:3000/api/v1';
const tokens = {};
for (const [name, userId] of Object.entries(TEST_USERS)) {
  const response = await fetch(`${B}/auth/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`login ${name} (${userId}) failed: ${response.status} ${body.message ?? ''}`);
    process.exit(1);
  }
  tokens[userId] = body.data.accessToken;
  const claims = JSON.parse(Buffer.from(body.data.accessToken.split('.')[1], 'base64url').toString());
  const me = await (await fetch(`${B}/auth/me`, { headers: { authorization: `Bearer ${body.data.accessToken}` } })).json();
  console.log(`login ${name.padEnd(7)} ${body.data.email ?? '-'}  iss=${claims.iss} role=${claims.role} exp=${new Date(claims.exp * 1000).toISOString().slice(0, 10)}  /auth/me ${me.success ? 'ok' : 'FAILED'}`);
}
fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2));
console.log(`real tokens for ${Object.keys(tokens).length} accounts written`);
