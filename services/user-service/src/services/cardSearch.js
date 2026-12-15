import { Card } from '../models/card.model.js';
import { Industry } from '../models/catalog.model.js';
import { Profile } from '../models/profile.model.js';
import { SavedCard } from '../models/savedCard.model.js';
import { blockedIdsFor } from '../utils/blocks.js';
import { escapeRegex } from '../utils/personCards.js';
import { buildPublicUrl } from '../utils/storage.js';

/**
 * Search → Cards. Only cards the searcher already has: their own cards and the
 * cards they saved (scanned, received in a chat, …). Nobody's card is ever
 * discovered through here — finding new people is the People tab's job, and a
 * card (phone, email) is handed over on purpose, by QR or link.
 *
 * What matches:
 *   own cards   title, printed name (or the profile name when the card uses it),
 *               role, headline, city, company, activity, category (label or
 *               slug, or the industry on a work card) and the card type
 *               ("Professional", "Business", …).
 *   saved cards the snapshot the saver was shown (name, role, title, city,
 *               company, activity, card type) plus their own note and "where we
 *               met", and the category of the live card (the snapshot keeps none).
 * Detail rows (phone, email, links) are never matched: a search box that finds
 * a card by a number would let a hidden or connections-only value leak back
 * through the result list.
 *
 * Order: own cards first (primary, then active, then newest), then saved cards,
 * newest save first. Saved cards whose owner is blocked either way are left out.
 */

const LEGACY_KIND = { personal: 'general', social: 'general' };
const LEGACY_KINDS = Object.keys(LEGACY_KIND);

/**
 * A card's category: the General card's category, or the industry on a work
 * card. `work.industry` holds a catalog id, so a search word is turned into the
 * ids of the industries whose label or slug matches it (free text that is not
 * an id still matches as it is).
 */
const matchingIndustryIds = async (rx) =>
  (await Industry.distinct('_id', { $or: [{ label: rx }, { slug: rx }] })).map(String);

const categoryOr = (rx, industryIds) => [
  { 'general.categoryLabel': rx },
  { 'general.categorySlug': rx },
  { 'work.industry': rx },
  ...(industryIds.length ? [{ 'work.industry': { $in: industryIds } }] : []),
];

/** Industry id → label, for the cards on one page. */
const industryLabels = async (cards) => {
  const ids = [...new Set(cards.map((card) => card?.work?.industry).filter((id) => /^[0-9a-f]{24}$/i.test(id ?? '')))];
  if (!ids.length) return new Map();
  const rows = await Industry.find({ _id: { $in: ids } }).select('label').lean();
  return new Map(rows.map((row) => [String(row._id), row.label]));
};

const categoryOf = (card, labels) => {
  if (card?.general?.categoryLabel) return card.general.categoryLabel;
  const industry = card?.work?.industry;
  return industry ? labels.get(industry) ?? industry : null;
};

/** Card type match: "general" also finds the old personal / social cards. */
const kindMatch = (rx, field) => [
  { [field]: rx },
  ...(rx.test('general') ? [{ [field]: { $in: LEGACY_KINDS } }] : []),
];
// Card Studio allows a handful of own cards; this only bounds a broken account.
const OWN_CARDS_MAX = 50;

const ownFilter = async (userId, rx, industryIds) => {
  const or = [
    { title: rx },
    { name: rx },
    { role: rx },
    { headline: rx },
    { city: rx },
    { 'work.company': rx },
    { 'general.activity': rx },
    ...categoryOr(rx, industryIds),
    ...kindMatch(rx, 'kind'),
  ];
  // A card with no printed name shows the profile name, so a search for that
  // name should find it too.
  const profile = await Profile.findOne({ userId }).select('displayName fullName').lean();
  const profileName = profile?.displayName || profile?.fullName || null;
  if (profileName && rx.test(profileName)) or.push({ name: null }, { name: '' });
  return { filter: { userId, $or: or }, profileName };
};

/**
 * Saved cards whose live card is in a matching category. The snapshot has no
 * category, so the live cards behind this user's saves are asked (at most
 * SAVED_CARD_LIMIT of them).
 */
const savedByCategory = async (userId, rx, industryIds) => {
  const cardIds = await SavedCard.distinct('cardId', { userId, cardId: { $ne: null } });
  if (!cardIds.length) return [];
  return Card.distinct('_id', { _id: { $in: cardIds }, $or: categoryOr(rx, industryIds) });
};

const savedFilter = async (userId, rx, industryIds) => {
  const [blockedSet, categoryCardIds] = await Promise.all([
    blockedIdsFor(userId),
    savedByCategory(userId, rx, industryIds),
  ]);
  const blocked = [...blockedSet];
  return {
    userId,
    ...(blocked.length ? { ownerId: { $nin: blocked } } : {}),
    $or: [
      { 'snapshot.name': rx },
      { 'snapshot.role': rx },
      { 'snapshot.title': rx },
      { 'snapshot.tag': rx },
      { 'snapshot.company': rx },
      { 'snapshot.city': rx },
      ...kindMatch(rx, 'snapshot.kind'),
      { note: rx },
      { where: rx },
      ...(categoryCardIds.length ? [{ cardId: { $in: categoryCardIds } }] : []),
    ],
  };
};

const ownItem = (card, profileName, labels) => ({
  source: 'mine',
  cardId: String(card._id),
  slug: card.slug,
  savedId: null,
  kind: LEGACY_KIND[card.kind] ?? card.kind,
  name: card.name || profileName,
  title: card.title || 'My card',
  role: card.role ?? null,
  headline: card.headline ?? null,
  company: card.work?.company ?? null,
  city: card.city ?? null,
  tag: card.general?.activity || card.general?.categoryLabel || null,
  category: categoryOf(card, labels),
  photoUrl: buildPublicUrl(card.photoKey),
  colour: card.theme?.colour ?? null,
  status: card.status,
  isActive: card.isActive !== false,
  isPrimary: Boolean(card.isPrimary),
  savedAt: null,
  via: null,
  where: null,
});

const savedItem = (row, category = null) => {
  const s = row.snapshot ?? {};
  return {
    source: 'saved',
    cardId: row.cardId ? String(row.cardId) : null,
    slug: row.slug,
    savedId: String(row._id),
    kind: s.kind ? LEGACY_KIND[s.kind] ?? s.kind : null,
    name: s.name ?? null,
    title: s.title ?? null,
    role: s.role ?? null,
    headline: null,
    company: s.company ?? null,
    city: s.city ?? null,
    tag: s.tag ?? null,
    category,
    photoUrl: s.photoUrl ?? null,
    colour: s.colour ?? null,
    status: null,
    isActive: null,
    isPrimary: false,
    savedAt: row.createdAt,
    via: row.via ?? null,
    where: row.where ?? null,
  };
};

/**
 * One page of card results across both lists, own cards first. Own cards are
 * few, so they are read whole; the saved half is read with the offset that is
 * left once the own cards are counted in.
 */
export const searchCards = async (userId, query, { skip = 0, limit = 20 } = {}) => {
  const rx = new RegExp(escapeRegex(query), 'i');
  const industryIds = await matchingIndustryIds(rx);
  const [{ filter: mineFilter, profileName }, savedQuery] = await Promise.all([
    ownFilter(userId, rx, industryIds),
    savedFilter(userId, rx, industryIds),
  ]);

  const [own, savedTotal] = await Promise.all([
    Card.find(mineFilter)
      .select('slug kind title name role headline city work general photoKey theme status isActive isPrimary createdAt')
      .sort({ isPrimary: -1, isActive: -1, createdAt: -1 })
      .limit(OWN_CARDS_MAX)
      .lean(),
    SavedCard.countDocuments(savedQuery),
  ]);

  const ownCards = own.slice(skip, skip + limit);
  const savedSkip = Math.max(0, skip - own.length);
  const savedLimit = limit - ownCards.length;
  const saved =
    savedLimit > 0
      ? await SavedCard.find(savedQuery).sort({ createdAt: -1 }).skip(savedSkip).limit(savedLimit).lean()
      : [];

  // Category comes from the live card; a deleted card leaves it null.
  const liveIds = saved.map((row) => row.cardId).filter(Boolean);
  const live = liveIds.length
    ? await Card.find({ _id: { $in: liveIds } }).select('general.categoryLabel work.industry').lean()
    : [];
  const labels = await industryLabels([...ownCards, ...live]);
  const ownPage = ownCards.map((card) => ownItem(card, profileName, labels));
  const categoryById = new Map(live.map((card) => [String(card._id), categoryOf(card, labels)]));

  return {
    items: [...ownPage, ...saved.map((row) => savedItem(row, categoryById.get(String(row.cardId)) ?? null))],
    total: own.length + savedTotal,
    mineTotal: own.length,
    savedTotal,
  };
};

/** Just the count, for the tab bar on the other tabs. */
export const countCards = async (userId, query) => (await searchCards(userId, query, { limit: 0 })).total;
