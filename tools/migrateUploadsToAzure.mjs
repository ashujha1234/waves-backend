#!/usr/bin/env node
/**
 * Copies every service's local uploads into Azure Blob Storage, same keys.
 *
 *   node tools/migrateUploadsToAzure.mjs                 # dry run: counts only
 *   node tools/migrateUploadsToAzure.mjs --apply         # upload what is missing
 *   node tools/migrateUploadsToAzure.mjs --apply user    # one service
 *
 * Run it on every machine that holds uploads (old dev machines, the live
 * server) before switching STORAGE_DRIVER=azure — keys are not rewritten, so the
 * database needs no change, and a blob that already exists is skipped, so
 * running it twice or from two machines is safe.
 *
 * Settings come from each service's own .env (AZURE_STORAGE_CONNECTION_STRING,
 * AZURE_PUBLIC_CONTAINER, AZURE_PRIVATE_CONTAINER, UPLOAD_ROOT); container
 * defaults match the service's env.js. Missing containers are created: public
 * ones with anonymous blob read (needs "Allow Blob anonymous access" on the
 * storage account, or put a CDN in front and set AZURE_PUBLIC_URL), private
 * ones with no anonymous access.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPLY = process.argv.includes('--apply');
const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));

const SERVICES = [
  { key: 'user', dir: 'user-service', publicContainer: 'user-public', privateContainer: 'user-private' },
  { key: 'feed', dir: 'feed-service', publicContainer: 'feed-media', privateContainer: '' },
  { key: 'hotspot', dir: 'hotspot-service', publicContainer: 'hotspot-media', privateContainer: 'hotspot-private' },
  { key: 'chat', dir: 'chat-service', publicContainer: 'chat-media', privateContainer: '' },
];

const CONTENT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  heic: 'image/heic', svg: 'image/svg+xml', pdf: 'application/pdf', mp4: 'video/mp4',
  mov: 'video/quicktime', webm: 'video/webm', m4a: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg',
  ogg: 'audio/ogg', wav: 'audio/wav', opus: 'audio/opus', txt: 'text/plain', csv: 'text/csv',
  zip: 'application/zip',
};
const contentTypeOf = (key) =>
  CONTENT_TYPES[path.extname(key).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** Minimal .env reader: KEY=value lines, optional quotes. Values are never printed. */
const readEnv = (file) => {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
      .filter(Boolean)
      .map(([, k, v]) => [k, v.replace(/^(['"])(.*)\1$/, '$2')])
  );
};

const walk = (dir, base = dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, base);
    return [{ full, key: path.relative(base, full).split(path.sep).join('/') }];
  });
};

let failures = 0;

for (const service of SERVICES) {
  if (only.length && !only.includes(service.key)) continue;
  const serviceDir = path.join(ROOT, 'services', service.dir);
  const env = readEnv(path.join(serviceDir, '.env'));
  const uploadRoot = path.resolve(serviceDir, env.UPLOAD_ROOT || 'uploads');

  const roots = [
    { visibility: 'public', container: env.AZURE_PUBLIC_CONTAINER || service.publicContainer },
    { visibility: 'private', container: env.AZURE_PRIVATE_CONTAINER || service.privateContainer },
  ]
    .map((r) => ({ ...r, files: walk(path.join(uploadRoot, r.visibility)) }))
    // tmp/ holds half-processed uploads, never referenced by a row.
    .map((r) => ({ ...r, files: r.files.filter((f) => !f.key.startsWith('tmp/')) }))
    .filter((r) => r.files.length);

  console.log(`\n  ${service.key}`);
  if (!roots.length) {
    console.log('    nothing under', path.relative(ROOT, uploadRoot));
    continue;
  }
  for (const r of roots) {
    console.log(`    ${r.visibility.padEnd(7)} ${String(r.files.length).padStart(5)} file(s) -> container "${r.container || '(not set)'}"`);
  }
  if (!APPLY) continue;

  if (!env.AZURE_STORAGE_CONNECTION_STRING) {
    console.log('    skipped: AZURE_STORAGE_CONNECTION_STRING is not set in its .env');
    failures += 1;
    continue;
  }

  // The SDK is a dependency of each service, not of the repo root.
  const require = createRequire(path.join(serviceDir, 'package.json'));
  const { BlobServiceClient } = require('@azure/storage-blob');
  const client = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING);

  for (const r of roots) {
    if (!r.container) {
      console.log(`    skipped ${r.files.length} ${r.visibility} file(s): no container configured`);
      failures += 1;
      continue;
    }
    const container = client.getContainerClient(r.container);
    try {
      await container.createIfNotExists(r.visibility === 'public' ? { access: 'blob' } : {});
    } catch (error) {
      console.log(`    could not create "${r.container}": ${error.message}`);
      console.log('    (public read may be disabled on the account; create the container by hand)');
      if (!(await container.exists())) {
        failures += 1;
        continue;
      }
    }

    let uploaded = 0;
    let skipped = 0;
    for (const file of r.files) {
      const blob = container.getBlockBlobClient(file.key);
      try {
        // eslint-disable-next-line no-await-in-loop
        if (await blob.exists()) {
          skipped += 1;
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        await blob.uploadFile(file.full, {
          blobHTTPHeaders: {
            blobContentType: contentTypeOf(file.key),
            blobCacheControl: r.visibility === 'private' ? 'private, no-store' : 'public, max-age=86400',
          },
        });
        uploaded += 1;
      } catch (error) {
        failures += 1;
        console.log(`    failed ${file.key}: ${error.message}`);
      }
    }
    console.log(`    ${r.visibility}: uploaded ${uploaded}, already there ${skipped}`);
  }
}

console.log(APPLY ? `\n  Done${failures ? ` with ${failures} problem(s)` : ''}.\n` : '\n  Dry run. Add --apply to upload.\n');
process.exit(failures ? 1 : 0);
