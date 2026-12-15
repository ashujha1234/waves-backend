/**
 * Demo inbox for one account, with a short real thread in every chat.
 *
 *   npm run seed:demo -- --user <userId> --with <id>,<id>,<id>
 *   npm run seed:demo -- --clean --user <userId>   that one inbox's seed rows
 *   npm run seed:demo -- --clean                   every seed row
 *
 * --user   whose inbox to fill
 * --with   at least 3 other real userIds (their names and avatars come from
 *          user-service, so they must exist there)
 *
 * Writes, for --user:
 *   1:1 with the first   accepted, 5 messages, 2 unread, pinned; topic
 *                        "Football Sunday" (made by them, 1 unread)
 *   1:1 with the second  a request they sent (Requests tab), 1 message
 *   1:1 with the third   archived, 2 messages
 *   College Squad        group with all of them, 4 messages, 3 unread; topic
 *                        "Trip Photos" (made by --user, who is admin)
 *   Cricket Club         group, pinned, muted, 2 messages
 *   Hackathon Delhi      group where the FIRST --with is admin and --user is
 *                        only a member (member view of group settings)
 *
 * Every row carries `seed: true` (and the conversation `seedFor: <userId>`);
 * --clean deletes those and nothing else. Running it again for the same --user
 * first removes that user's earlier seed, so a re-run refreshes the inbox
 * instead of doubling it. user-service must be running (categories and names
 * are read from it).
 */
import jwt from 'jsonwebtoken';

import { connectDatabase, disconnectDatabase } from '../src/config/db.js';
import { env } from '../src/config/env.js';
import { Conversation, directKeyFor } from '../src/models/conversation.model.js';
import { Member } from '../src/models/member.model.js';
import { Message } from '../src/models/message.model.js';
import { GENERAL_TOPIC_NAME, Topic } from '../src/models/topic.model.js';
import { pickCategory } from '../src/services/directChat.js';
import { getInterestCategories, getProfiles } from '../src/services/userService.client.js';

const args = process.argv.slice(2);
const arg = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60 * 1000);

/** Seed rows only; with a userId, only the ones seeded for that inbox. */
const clean = async (userId) => {
  const ids = (await Conversation.find({ seed: true, ...(userId ? { seedFor: userId } : {}) }).select('_id').lean()).map(
    (c) => c._id
  );
  const [m, msg, t, c] = await Promise.all([
    Member.deleteMany({ conversationId: { $in: ids } }),
    Message.deleteMany({ conversationId: { $in: ids } }),
    Topic.deleteMany({ conversationId: { $in: ids } }),
    Conversation.deleteMany({ _id: { $in: ids } }),
  ]);
  console.log(
    `Removed ${c.deletedCount} conversations, ${m.deletedCount} members, ${msg.deletedCount} messages, ${t.deletedCount} topics` +
      (userId ? ` seeded for ${userId}.` : ' (all seeds).')
  );
};

/**
 * A short thread in General, oldest first. `unread` is how many of the last
 * lines from other people --user has not read; everyone else has read it all.
 */
const writeThread = async ({ conversation, topic, lines, me, names, unread = 0 }) => {
  const messages = await Message.insertMany(
    lines.map((line) => ({
      conversationId: conversation._id,
      topicId: topic._id,
      senderId: line.from,
      kind: line.kind ?? 'text',
      text: line.text,
      createdAt: minutesAgo(line.ago),
      updatedAt: minutesAgo(line.ago),
      seed: true,
    }))
  );
  const last = messages[messages.length - 1];
  const fromOthers = messages.filter((m) => m.senderId !== me);
  const firstUnread = unread ? fromOthers[fromOthers.length - unread] : null;
  const myReadAt = firstUnread ? new Date(firstUnread.createdAt.getTime() - 1000) : last.createdAt;

  await Conversation.updateOne(
    { _id: conversation._id },
    {
      $set: {
        lastMessage: {
          messageId: last._id,
          kind: last.kind,
          text: last.text,
          senderId: last.senderId,
          senderName: names(last.senderId),
          durationMs: lines[lines.length - 1].durationMs ?? null,
          createdAt: last.createdAt,
        },
        lastMessageAt: last.createdAt,
      },
    }
  );
  const general = String(topic._id);
  await Member.updateMany(
    { conversationId: conversation._id },
    { $set: { lastMessageAt: last.createdAt, lastDeliveredAt: last.createdAt, lastReadAt: last.createdAt, topicReadAt: { [general]: last.createdAt } } }
  );
  await Member.updateOne(
    { conversationId: conversation._id, userId: me },
    { $set: { lastReadAt: myReadAt, unreadCount: unread, topicUnread: { [general]: unread }, topicReadAt: { [general]: myReadAt } } }
  );
};

/**
 * A second topic with a few messages, older than the chat's last General
 * message so the inbox preview stays the same. Adds its unread on top.
 */
const addTopic = async ({ conversation, name, createdBy, lines, me, unread = 0 }) => {
  if (!conversation) return;
  const topic = await Topic.create({ conversationId: conversation._id, name, order: 1, createdBy, seed: true });
  await Message.insertMany([
    { conversationId: conversation._id, topicId: topic._id, senderId: null, kind: 'system', text: '', system: { type: 'topic_created', data: { by: { userId: createdBy }, topicName: name } }, createdAt: minutesAgo(lines[0].ago + 1), updatedAt: minutesAgo(lines[0].ago + 1), seed: true },
    ...lines.map((line) => ({ conversationId: conversation._id, topicId: topic._id, senderId: line.from, kind: 'text', text: line.text, createdAt: minutesAgo(line.ago), updatedAt: minutesAgo(line.ago), seed: true })),
  ]);
  // Everyone has read this topic, except --user's `unread` last lines.
  const lastAt = minutesAgo(lines[lines.length - 1].ago);
  await Member.updateMany({ conversationId: conversation._id }, { $set: { [`topicReadAt.${topic._id}`]: lastAt } });
  if (unread) {
    const firstUnreadAgo = lines.filter((l) => l.from !== me).slice(-unread)[0].ago;
    await Member.updateOne(
      { conversationId: conversation._id, userId: me },
      {
        $inc: { unreadCount: unread },
        $set: { [`topicUnread.${topic._id}`]: unread, [`topicReadAt.${topic._id}`]: minutesAgo(firstUnreadAgo + 0.02) },
      }
    );
  }
};

const direct = async ({ me, other, otherName, myState, theirState, lines, unread, mine = {}, categories, names }) => {
  const key = directKeyFor(me, other);
  if (await Conversation.exists({ directKey: key })) {
    // A real chat between the two (not an earlier seed — those were cleared).
    console.log(`  skip 1:1 with ${otherName}: a real chat already exists`);
    return;
  }
  const conversation = await Conversation.create({
    kind: 'direct',
    directKey: key,
    createdBy: myState === 'pending_in' ? other : me,
    memberCount: 2,
    seed: true,
    seedFor: me,
  });
  await Member.insertMany([
    { conversationId: conversation._id, userId: me, kind: 'direct', peerId: other, requestState: myState, category: pickCategory(categories.get(me), categories.get(other)), seed: true, ...mine },
    { conversationId: conversation._id, userId: other, kind: 'direct', peerId: me, requestState: theirState, category: pickCategory(categories.get(other), categories.get(me)), seed: true },
  ]);
  const topic = await Topic.create({ conversationId: conversation._id, name: GENERAL_TOPIC_NAME, isGeneral: true, createdBy: me, seed: true });
  await writeThread({ conversation, topic, lines, me, names, unread });
  console.log(`  1:1 with ${otherName} (${myState}, ${lines.length} messages)`);
  return conversation;
};

const group = async ({ me, title, members, category, lines, unread, mine = {}, names, admin = me }) => {
  const conversation = await Conversation.create({
    kind: 'group',
    title,
    category,
    createdBy: admin,
    groupType: 'private',
    memberCount: members.length,
    seed: true,
    seedFor: me,
  });
  await Member.insertMany(
    members.map((userId) => ({
      conversationId: conversation._id,
      userId,
      kind: 'group',
      role: userId === admin ? 'admin' : 'member',
      category,
      seed: true,
      ...(userId === me ? mine : {}),
    }))
  );
  const topic = await Topic.create({ conversationId: conversation._id, name: GENERAL_TOPIC_NAME, isGeneral: true, createdBy: admin, seed: true });
  await writeThread({ conversation, topic, lines, me, names, unread });
  console.log(`  group ${title} (${admin === me ? 'you are admin' : 'you are a member'}, ${members.length} members, ${lines.length} messages)`);
  return conversation;
};

const seed = async () => {
  const me = arg('user');
  const others = (arg('with') ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (!me || others.length < 3) {
    console.error('Usage: npm run seed:demo -- --user <userId> --with <id>,<id>,<id>   (or --clean)');
    process.exit(1);
  }

  // Read names as --user would see them: a short-lived token for that account.
  const token = jwt.sign({ sub: me, role: 'user' }, env.jwt.accessSecret, { issuer: env.jwt.issuer, expiresIn: '5m' });
  const profiles = await getProfiles(token, [me, ...others]);
  const name = (id) => profiles.get(id)?.displayName ?? 'Chum user';
  const first = (id) => name(id).split(' ')[0];
  if (profiles.size < others.length + 1) console.warn('Some ids have no profile; their rows will be nameless.');

  const categories = new Map(await Promise.all([me, ...others].map(async (id) => [id, await getInterestCategories(id)])));
  const anyCategory = [...categories.values()].flat()[0] ?? null;
  const sports = [...categories.values()].flat().find((c) => c.slug === 'sports') ?? anyCategory;
  const [a, b, c] = others;

  // A re-run replaces this inbox's earlier seed rather than adding to it.
  await clean(me);
  console.log(`Seeding inbox for ${me}:`);

  const withA = await direct({
    me, other: a, otherName: name(a), myState: 'accepted', theirState: 'accepted', names: name, categories,
    mine: { pinned: true, pinnedAt: new Date() }, unread: 2,
    lines: [
      { from: me, text: 'Are we still on for the match tomorrow?', ago: 60 },
      { from: a, text: 'Yes! Booked the turf for 6 PM', ago: 50 },
      { from: me, text: 'Perfect, I will bring the ball', ago: 45 },
      { from: a, text: 'Can you also get the cones?', ago: 8 },
      { from: a, text: 'See you at the ground at 6!', ago: 5 },
    ],
  });
  await direct({
    me, other: b, otherName: name(b), myState: 'pending_in', theirState: 'pending_out', names: name, categories, unread: 1,
    lines: [{ from: b, text: 'Hi! Saw you at the hackathon, want to team up?', ago: 40 }],
  });
  await direct({
    me, other: c, otherName: name(c), myState: 'accepted', theirState: 'accepted', names: name, categories,
    mine: { archived: true }, unread: 0,
    lines: [
      { from: c, text: 'Did you send the notes?', ago: 60 * 27 },
      { from: me, text: 'Voice message', kind: 'voice', durationMs: 42000, ago: 60 * 26 },
    ],
  });
  await addTopic({
    conversation: withA, name: 'Football Sunday', createdBy: a, me, unread: 1,
    lines: [
      { from: a, text: 'Who is in for Sunday 7 AM?', ago: 30 },
      { from: a, text: 'Need 2 more players', ago: 25 },
    ],
  });
  if (withA) console.log('    + topic Football Sunday (1 unread)');
  const squad = await group({
    me, title: 'College Squad', members: [me, ...others], category: anyCategory, names: name, unread: 3,
    lines: [
      { from: me, text: 'Party at my place on Saturday', ago: 120 },
      { from: a, text: 'I am in!', ago: 30 },
      { from: c, text: 'Count me in too', ago: 20 },
      { from: b, text: `${first(a)} is bringing the speaker`, ago: 15 },
    ],
  });
  await addTopic({
    conversation: squad, name: 'Trip Photos', createdBy: me, me,
    lines: [{ from: c, text: 'Uploading the Goa pics tonight', ago: 300 }],
  });
  if (squad) console.log('    + topic Trip Photos');
  await group({
    me, title: 'Cricket Club', members: [me, a, c], category: sports, names: name, unread: 0,
    mine: { pinned: true, pinnedAt: new Date(Date.now() - 60 * 1000), muted: true },
    lines: [
      { from: a, text: 'Practice moved to Sunday', ago: 200 },
      { from: c, text: 'Photo', kind: 'image', ago: 90 },
    ],
  });
  await group({
    me, title: 'Hackathon Delhi', members: [a, me, b], category: anyCategory, names: name, unread: 1, admin: a,
    lines: [
      { from: a, text: 'Team, submission closes Friday 6 PM', ago: 500 },
      { from: b, text: 'I will finish the demo video', ago: 480 },
    ],
  });
};

await connectDatabase();
try {
  if (args.includes('--clean')) await clean(arg('user'));
  else await seed();
} finally {
  await disconnectDatabase();
}
