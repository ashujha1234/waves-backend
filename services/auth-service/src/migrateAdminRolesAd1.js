/**
 * AD-1: give existing admins a console role.
 *
 *   npm run migrate:admin-roles-ad1                       # dry run: lists admins
 *   npm run migrate:admin-roles-ad1 -- --owner=a@b.com --write
 *
 * The --owner address becomes the console owner. Every other admin without a
 * role is listed and left alone: the owner gives them a role from Team & roles
 * (until then they cannot sign in to the console; their app login is unchanged).
 */

import { connectDatabase, disconnectDatabase } from './config/db.js';
import { User } from './models/user.model.js';

const write = process.argv.includes('--write');
const owner = (process.argv.find((a) => a.startsWith('--owner=')) ?? '').slice(8).trim().toLowerCase();

await connectDatabase();
const admins = await User.find({ role: 'admin' }).select('email adminRole isActive deletedAt twoStep.enabled createdAt').lean();
console.log(`\n${admins.length} admin account(s):`);
for (const a of admins) {
  console.log(`  ${a.email.padEnd(36)} role=${a.adminRole ?? '-'}  active=${a.isActive}  deleted=${Boolean(a.deletedAt)}  2fa=${Boolean(a.twoStep?.enabled)}`);
}

const existingOwner = admins.find((a) => a.adminRole === 'owner');
if (owner) {
  const target = admins.find((a) => a.email === owner);
  if (!target) console.log(`\n✗ ${owner} is not an admin account. Nothing changed.`);
  else if (existingOwner && existingOwner.email !== owner) console.log(`\n✗ ${existingOwner.email} is already the owner. Nothing changed.`);
  else if (target.adminRole === 'owner') console.log(`\n${owner} is already the owner.`);
  else if (!write) console.log(`\nDry run: would make ${owner} the owner. Add --write.`);
  else {
    await User.updateOne({ _id: target._id }, { $set: { adminRole: 'owner' } });
    console.log(`\n✓ ${owner} is now the console owner.`);
  }
} else {
  console.log('\nPass --owner=<email> to choose the console owner.');
}
await disconnectDatabase();
