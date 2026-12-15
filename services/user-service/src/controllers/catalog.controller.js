import {
  Country,
  DocumentType,
  Industry,
  Interest,
  InterestCategory,
  Skill,
} from '../models/catalog.model.js';
import { Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  toCountryJson,
  toDocumentTypeJson,
  toInterestCategoryJson,
  toInterestJson,
} from '../utils/profileView.js';
import { pageMeta, readTopSlice } from '../utils/pagination.js';

const searchFilter = (search, field = 'label') =>
  search ? { [field]: { $regex: search.trim(), $options: 'i' } } : {};

export const listIndustries = asyncHandler(async (req, res) => {
  const industries = await Industry.find({ isActive: true, ...searchFilter(req.query.search) }).sort({
    sortOrder: 1,
    label: 1,
  });

  res.status(200).json({ success: true, data: industries.map((item) => item.toJSON()) });
});

export const listSkills = asyncHandler(async (req, res) => {
  const q = readTopSlice(req.query);
  const limit = q.limit;

  // Most-used first: the search box should surface "Figma" before a one-off
  // custom entry that happens to match the same prefix.
  const skills = await Skill.find({ isActive: true, ...searchFilter(req.query.search) })
    .sort({ usageCount: -1, label: 1 })
    .limit(limit);

  res.status(200).json({ success: true, data: skills.map((item) => item.toJSON()), meta: pageMeta(q) });
});

export const listCountries = asyncHandler(async (req, res) => {
  const countries = await Country.find({ isActive: true, ...searchFilter(req.query.search, 'name') }).sort({
    sortOrder: 1,
    name: 1,
  });

  res.status(200).json({ success: true, data: countries.map(toCountryJson) });
});

export const listDocumentTypes = asyncHandler(async (req, res) => {
  const filter = { isActive: true };
  if (req.query.country) filter.countryCode = String(req.query.country).toUpperCase();

  const types = await DocumentType.find(filter).sort({ sortOrder: 1, label: 1 });

  res.status(200).json({ success: true, data: types.map(toDocumentTypeJson) });
});

/**
 * The same categories as `listInterests`, without the nested interests.
 *
 * Step 5 selects at category level, so the tiles it renders never read the
 * nested array — sending it means shipping ~29 rows the screen throws away.
 * The two live side by side rather than one growing a flag, because the
 * hotspot pickers do want the nested version and a shape that changes with a
 * query parameter is a shape every client has to branch on.
 */
/**
 * The Posts-tab chips (screen 42) reuse this list, and a viewer's own picked
 * categories go first there — so the categories they follow are one tap away
 * instead of buried after Tech and Art when their picks were Music and Sports.
 * The full catalog still comes back; only the order changes, and the sort
 * inside each half (picked / not picked) is still `sortOrder, label` — this
 * never invents a new ranking, it only splits the existing one in two.
 */
export const listInterestCategories = asyncHandler(async (req, res) => {
  const categories = await InterestCategory.find({
    isActive: true,
    ...searchFilter(req.query.search),
  }).sort({ sortOrder: 1, label: 1 });

  const profile = await Profile.findOne({ userId: req.user.id }).select('interests');
  const picked = new Set((profile?.interests ?? []).map(String));

  const ordered = picked.size
    ? [...categories].sort((a, b) => picked.has(String(b._id)) - picked.has(String(a._id)))
    : categories;

  res.status(200).json({
    success: true,
    data: {
      minimumSelection: 1,
      selectionLevel: 'category',
      categories: ordered.map(toInterestCategoryJson),
    },
  });
});

/**
 * Interest categories in display order — Music, Sports, Tech, Art and creative.
 *
 * `categories[].id` is what step 5 submits: selection is category level, so the
 * nested `interests` are reference data only, kept because the hotspot category
 * and activity pickers read the same catalog.
 *
 * `categoryId` narrows the response to one category. The create-hotspot form is
 * a cascade — Category, then Activity Type — so once a category is chosen the
 * other three and their ~29 interests are payload the screen discards. The shape
 * does not change, only the number of entries in `categories`, so a client that
 * ignores the parameter keeps working unchanged.
 */
export const listInterests = asyncHandler(async (req, res) => {
  const categoryFilter = { isActive: true };
  if (req.query.categoryId) categoryFilter._id = String(req.query.categoryId);

  const [categories, interests] = await Promise.all([
    InterestCategory.find(categoryFilter).sort({ sortOrder: 1, label: 1 }),
    Interest.find({ isActive: true }).sort({ sortOrder: 1, label: 1 }),
  ]);

  // An id that matches nothing is a client bug, not an empty catalog — say so
  // rather than answering with a well-formed response listing no categories,
  // which renders as an Activity dropdown that is simply empty.
  if (req.query.categoryId && !categories.length) {
    throw new ApiError(404, 'Interest category not found');
  }

  const byCategory = new Map(categories.map((category) => [String(category._id), []]));
  for (const interest of interests) {
    byCategory.get(String(interest.category))?.push(toInterestJson(interest));
  }

  res.status(200).json({
    success: true,
    data: {
      minimumSelection: 1,
      selectionLevel: 'category',
      categories: categories.map((category) => ({
        ...toInterestCategoryJson(category),
        interests: byCategory.get(String(category._id)) ?? [],
      })),
    },
  });
});
