import { SAVED_CARD_LIMIT, SavedCard } from '../models/savedCard.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';
import { readCardBySlug, slugFromCode } from './card.controller.js';

/**
 * Received / saved cards (BE-8): Card Studio → Received — RCA empty, RCE list,
 * RCD search, RCB a saved card with its note, RCG remove, RCI "what changed",
 * RCF saved. See models/savedCard.model.js for what is stored and why.
 */

/** What the saver saw: the parts "what changed" compares. */
export const snapshotOf = (view) => ({
  kind: view.kind ?? null,
  name: view.name || view.owner?.displayName || null,
  title: view.title ?? null,
  role: view.role ?? null,
  city: view.city ?? null,
  tag: view.general?.activity || view.general?.categoryLabel || null,
  company: view.work?.company ?? null,
  photoUrl: view.photoUrl ?? null,
  colour: view.theme?.colour ?? null,
  fields: (view.fields ?? []).map((field) => ({ kind: field.kind, label: field.label ?? null, value: field.value ?? null })),
  badge: view.badge?.domain ?? null,
  verifiedBusiness: Boolean(view.businessCheck?.verified),
  cardUpdatedAt: view.updatedAt ?? null,
});

const fieldKey = (field) => field.label || field.kind;
const show = (value) => (value === null || value === undefined || value === '' ? '—' : String(value));

/**
 * "What changed" (RCI), old vs new. The card's own lines only when they moved;
 * every detail row, changed or not, so the screen can say "No change" for the rest.
 */
const diffSnapshots = (was, now) => {
  const out = [];
  const line = (label, a, b) => {
    if (show(a) !== show(b)) out.push({ label, was: show(a), now: show(b), same: false });
  };
  line('Name', was.name, now.name);
  line('Role', was.role, now.role);
  line('Card', was.title, now.title);
  line('City', was.city, now.city);
  line('Company', was.company, now.company);
  line('Photo', was.photoUrl ? 'Photo' : null, now.photoUrl ? (now.photoUrl === was.photoUrl ? 'Photo' : 'New photo') : null);

  const before = new Map((was.fields ?? []).map((field) => [fieldKey(field), field.value]));
  const after = new Map((now.fields ?? []).map((field) => [fieldKey(field), field.value]));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = show(before.get(key));
    const b = show(after.get(key));
    out.push({ label: key, was: a, now: b, same: a === b });
  }
  line('Badge', was.badge ?? 'Self-declared', now.badge ?? 'Self-declared');
  line('Business', was.verifiedBusiness ? 'Verified business' : 'Self-declared', now.verifiedBusiness ? 'Verified business' : 'Self-declared');
  return out;
};

/**
 * One saved card as the Received screens read it. `card` is the live card as
 * this reader may see it now, or — `unavailable: true` — the last version they
 * saw, so the name, note and where you met still show (RCE "Sana").
 */
const savedJson = async (row) => {
  const found = await readCardBySlug(row.slug, row.userId, { count: false });
  const base = {
    id: String(row._id),
    slug: row.slug,
    team: Boolean(row.teamMemberId),
    via: row.via,
    where: row.where,
    note: row.note,
    savedAt: row.createdAt,
    seenAt: row.seenAt,
  };
  if (!found) {
    return { ...base, unavailable: true, card: { ...(row.snapshot.toObject?.() ?? row.snapshot) }, changes: [], hasUpdate: false, changedAt: null };
  }
  const changes = diffSnapshots(row.snapshot, snapshotOf(found.data));
  const hasUpdate = changes.some((change) => !change.same);
  return {
    ...base,
    unavailable: false,
    card: found.data,
    changes: hasUpdate ? changes : [],
    hasUpdate,
    changedAt: hasUpdate ? found.data.updatedAt ?? null : null,
  };
};

const loadMySaved = async (id, userId) => {
  if (!/^[0-9a-f]{24}$/i.test(String(id))) throw new ApiError(404, 'Saved card not found');
  const row = await SavedCard.findOne({ _id: id, userId });
  if (!row) throw new ApiError(404, 'Saved card not found');
  return row;
};

/**
 * POST /cards/saved { slug | code, via?, where?, note? } — "Save" on a card
 * someone shared (scan, link, hotspot swap, nearby). Saving one already kept
 * answers 200 with it, unchanged.
 */
export const saveCard = asyncHandler(async (req, res) => {
  const userId = req.user.id;
  const slug = slugFromCode(req.body.slug ?? req.body.code);
  if (!slug) throw new ApiError(400, 'Provide the card slug or scanned code', { slug: 'Required' });

  const existing = await SavedCard.findOne({ userId, slug });
  if (existing) return res.status(200).json({ success: true, data: { ...(await savedJson(existing)), alreadySaved: true } });

  const found = await readCardBySlug(slug, userId, { count: false });
  if (!found) throw new ApiError(404, 'That card is not available');
  if (found.ref.ownerId === userId) throw new ApiError(409, 'This is your own card', undefined, 'OWN_CARD');

  if ((await SavedCard.countDocuments({ userId })) >= SAVED_CARD_LIMIT) {
    throw new ApiError(409, `You can keep up to ${SAVED_CARD_LIMIT} cards. Remove some first.`, { limit: SAVED_CARD_LIMIT }, 'SAVED_LIMIT');
  }

  let row;
  try {
    row = await SavedCard.create({
      userId,
      slug,
      cardId: found.ref.cardId,
      teamMemberId: found.ref.teamMemberId,
      ownerId: found.ref.ownerId,
      via: req.body.via ?? 'qr',
      where: req.body.where ?? null,
      note: req.body.note ?? '',
      snapshot: snapshotOf(found.data),
      seenAt: new Date(),
    });
  } catch (error) {
    // Two taps at once: the other one saved it.
    if (error?.code !== 11000) throw error;
    row = await SavedCard.findOne({ userId, slug });
    return res.status(200).json({ success: true, data: { ...(await savedJson(row)), alreadySaved: true } });
  }
  res.status(201).json({ success: true, data: { ...(await savedJson(row)), alreadySaved: false } });
});

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GET /cards/saved?q=&page=&limit= — newest first. `q` searches the name, role,
 * card title, activity, company, city, note, where you met and detail rows
 * (club, skill …) of the version last seen.
 */
export const listSavedCards = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const filter = { userId: req.user.id };
  const term = String(req.query.q ?? '').trim().slice(0, 60);
  if (term) {
    const rx = new RegExp(escapeRegex(term), 'i');
    filter.$or = [
      { 'snapshot.name': rx },
      { 'snapshot.role': rx },
      { 'snapshot.title': rx },
      { 'snapshot.tag': rx },
      { 'snapshot.company': rx },
      { 'snapshot.city': rx },
      { 'snapshot.fields.value': rx },
      { note: rx },
      { where: rx },
    ];
  }
  const [rows, total, all] = await Promise.all([
    SavedCard.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit),
    SavedCard.countDocuments(filter),
    term ? SavedCard.countDocuments({ userId: req.user.id }) : null,
  ]);
  const data = await Promise.all(rows.map(savedJson));
  res.status(200).json({
    success: true,
    data,
    meta: { ...pageMeta(q, total), saved: all ?? total, limitSaved: SAVED_CARD_LIMIT },
  });
});

/** GET /cards/saved/:id — one saved card (RCB). */
export const getSavedCard = asyncHandler(async (req, res) => {
  const row = await loadMySaved(req.params.id, req.user.id);
  res.status(200).json({ success: true, data: await savedJson(row) });
});

/** PATCH /cards/saved/:id { note?, where? } — "Add a note" / edit note. */
export const updateSavedCard = asyncHandler(async (req, res) => {
  const row = await loadMySaved(req.params.id, req.user.id);
  if (req.body.note !== undefined) row.note = req.body.note ?? '';
  if (req.body.where !== undefined) row.where = req.body.where || null;
  await row.save();
  res.status(200).json({ success: true, data: await savedJson(row) });
});

/**
 * POST /cards/saved/:id/seen — the saver has looked at "what changed": the
 * live version becomes the one later changes are measured from.
 */
export const markSavedCardSeen = asyncHandler(async (req, res) => {
  const row = await loadMySaved(req.params.id, req.user.id);
  const found = await readCardBySlug(row.slug, row.userId, { count: false });
  if (found) {
    row.snapshot = snapshotOf(found.data);
    row.seenAt = new Date();
    await row.save();
  }
  res.status(200).json({ success: true, data: await savedJson(row) });
});

/** DELETE /cards/saved/:id — RCG "Remove". The owner is not told. */
export const removeSavedCard = asyncHandler(async (req, res) => {
  const row = await loadMySaved(req.params.id, req.user.id);
  await row.deleteOne();
  res.status(204).end();
});
