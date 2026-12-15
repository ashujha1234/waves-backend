import {
  Country,
  DocumentType,
  Industry,
  Interest,
  InterestCategory,
} from '../models/catalog.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { Profile } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { notify } from '../services/notification.client.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  toCountryJson,
  toDocumentTypeJson,
  toInterestCategoryJson,
  toInterestJson,
} from '../utils/profileView.js';
import {
  buildFileName,
  buildSignedUrl,
  deleteObject,
  putObject,
  readObject,
  slugify,
  verifySignature,
} from '../utils/storage.js';
import { pageMeta, readOffsetPage } from '../utils/pagination.js';

/**
 * The five catalogs differ only in model, sort order and how a slug is derived,
 * so one factory covers list/create/update/delete for all of them. Anything
 * genuinely different — image uploads, KYC review — is written out below.
 */
const crudFor = ({ Model, name, slugFrom = 'label', serialize, sort = { sortOrder: 1, label: 1 } }) => ({
  list: asyncHandler(async (req, res) => {
    const filter = {};
    // Admins see inactive rows too; the public catalog endpoints never do.
    if (req.query.isActive !== undefined) filter.isActive = req.query.isActive === 'true';
    if (req.query.country) filter.countryCode = String(req.query.country).toUpperCase();

    const items = await Model.find(filter).sort(sort);
    res.status(200).json({
      success: true,
      data: serialize ? items.map(serialize) : items.map((item) => item.toJSON()),
    });
  }),

  create: asyncHandler(async (req, res) => {
    const payload = { ...req.body };
    if (!payload.slug && payload[slugFrom]) payload.slug = slugify(payload[slugFrom]);

    const item = await Model.create(payload);
    res.status(201).json({
      success: true,
      data: serialize ? serialize(item) : item.toJSON(),
    });
  }),

  update: asyncHandler(async (req, res) => {
    const item = await Model.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!item) throw new ApiError(404, `${name} not found`);

    res.status(200).json({
      success: true,
      data: serialize ? serialize(item) : item.toJSON(),
    });
  }),

  remove: asyncHandler(async (req, res) => {
    const item = await Model.findById(req.params.id);
    if (!item) throw new ApiError(404, `${name} not found`);

    // Soft delete by default. Hard-deleting a catalog row would leave dangling
    // references on every profile that selected it.
    if (req.query.hard === 'true') {
      await item.deleteOne();
      return res.status(204).send();
    }

    item.isActive = false;
    await item.save();
    return res.status(200).json({ success: true, message: `${name} deactivated` });
  }),

  reorder: asyncHandler(async (req, res) => {
    await Promise.all(
      req.body.items.map((entry) =>
        Model.updateOne({ _id: entry.id }, { $set: { sortOrder: entry.sortOrder } })
      )
    );
    res.status(200).json({ success: true, message: 'Order updated' });
  }),
});

export const adminIndustries = crudFor({ Model: Industry, name: 'Industry' });

export const adminCountries = crudFor({
  Model: Country,
  name: 'Country',
  slugFrom: 'name',
  serialize: toCountryJson,
  sort: { sortOrder: 1, name: 1 },
});

export const adminDocumentTypes = crudFor({
  Model: DocumentType,
  name: 'Document type',
  serialize: toDocumentTypeJson,
});

export const adminInterestCategories = crudFor({
  Model: InterestCategory,
  name: 'Interest category',
  serialize: toInterestCategoryJson,
});

export const adminInterests = crudFor({
  Model: Interest,
  name: 'Interest',
  serialize: toInterestJson,
});

// --- image uploads for catalog rows ----------------------------------------

const attachImage = ({ Model, name, folder, kind, field, serialize }) =>
  asyncHandler(async (req, res) => {
    const item = await Model.findById(req.params.id);
    if (!item) throw new ApiError(404, `${name} not found`);

    const fileName = buildFileName({
      kind,
      parts: [item.slug || item.code || item.label],
      mimeType: req.file.mimetype,
      originalName: req.file.originalname,
    });

    const key = await putObject({ visibility: 'public', folder, fileName, buffer: req.file.buffer });

    const previous = item[field];
    item[field] = key;
    await item.save();
    if (previous && previous !== key) await deleteObject({ visibility: 'public', key: previous });

    res.status(201).json({ success: true, data: serialize(item) });
  });

export const uploadInterestCategoryImage = attachImage({
  Model: InterestCategory,
  name: 'Interest category',
  folder: 'interests',
  kind: 'interest-category',
  field: 'imageKey',
  serialize: toInterestCategoryJson,
});

export const uploadInterestImage = attachImage({
  Model: Interest,
  name: 'Interest',
  folder: 'interests',
  kind: 'interest',
  field: 'imageKey',
  serialize: toInterestJson,
});

export const uploadCountryFlag = attachImage({
  Model: Country,
  name: 'Country',
  folder: 'flags',
  kind: 'flag',
  field: 'flagKey',
  serialize: toCountryJson,
});

export const uploadDocumentTypeIcon = attachImage({
  Model: DocumentType,
  name: 'Document type',
  folder: 'documents',
  kind: 'doctype',
  field: 'iconKey',
  serialize: toDocumentTypeJson,
});

// --- KYC review queue ------------------------------------------------------

export const listKycQueue = asyncHandler(async (req, res) => {
  const q = readOffsetPage(req.query);
  const { page, limit } = q;
  const status = req.query.status || 'pending';

  const filter = status === 'all' ? {} : { status };

  const [items, total] = await Promise.all([
    KycDocument.find(filter)
      .sort({ submittedAt: 1, createdAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    KycDocument.countDocuments(filter),
  ]);

  // Attach the display name so a reviewer sees who they are looking at without
  // a second call. Profiles live in this same service, so this is not a
  // cross-service read.
  const profiles = await Profile.find({ userId: { $in: items.map((item) => item.userId) } })
    .select('userId fullName username')
    .lean();
  const byUser = new Map(profiles.map((profile) => [profile.userId, profile]));

  res.status(200).json({
    success: true,
    data: items.map((item) => ({
      ...item.toJSON(),
      user: byUser.get(item.userId) ?? null,
    })),
    meta: pageMeta(q, total),
  });
});

export const getKycDetail = asyncHandler(async (req, res) => {
  const record = await KycDocument.findById(req.params.id);
  if (!record) throw new ApiError(404, 'Document not found');

  const profile = await Profile.findOne({ userId: record.userId })
    .select('userId fullName username dateOfBirth')
    .lean();

  // Reviewing moves it out of the queue so two admins do not both work the same
  // document.
  if (record.status === 'pending') {
    record.status = 'in_review';
    record.reviewedBy = req.user.id;
    await record.save();
  }

  res.status(200).json({
    success: true,
    data: {
      ...record.toJSON(),
      user: profile ?? null,
      // Short-lived and signed. A link copied out of an admin console stops
      // working within minutes rather than exposing the scan indefinitely.
      fileUrl: buildSignedUrl(record.fileKey, `/api/v1/admin/kyc/${record.id}/file`),
    },
  });
});

/**
 * Streams the scan itself. Requires an admin bearer token *and* a valid
 * signature — the token alone is not enough, so a leaked URL is useless once
 * it expires, and a valid signature is useless without admin rights.
 */
export const streamKycFile = asyncHandler(async (req, res) => {
  const record = await KycDocument.findById(req.params.id);
  if (!record) throw new ApiError(404, 'Document not found');

  if (!verifySignature(record.fileKey, req.query.expires, req.query.signature)) {
    throw new ApiError(403, 'Link is invalid or has expired');
  }

  const buffer = await readObject({ visibility: 'private', key: record.fileKey });

  res.setHeader('Content-Type', record.mimeType);
  res.setHeader('Content-Disposition', `inline; filename="${record.originalName || 'document'}"`);
  // Identity documents must not be cached by proxies on the way back.
  res.setHeader('Cache-Control', 'no-store, private');
  res.send(buffer);
});

export const approveKyc = asyncHandler(async (req, res) => {
  const record = await KycDocument.findById(req.params.id);
  if (!record) throw new ApiError(404, 'Document not found');

  record.status = 'verified';
  record.reviewedAt = new Date();
  record.reviewedBy = req.user.id;
  record.rejectionReason = undefined;
  await record.save();

    /**
   * A verification decision is the one notification the user is actively waiting
   * for, so it is worth being explicit that there is no actor here — a reviewer's
   * identity is not the user's business.
   */
  notify({
    userId: record.userId,
    type: 'kyc_verified',
    subject: { kind: 'connection', id: String(record._id), preview: 'Your identity has been verified.' },
    // Nothing left to do once verified, so the row is info only — the
    // verification screen is the KYC steps, which only kyc_rejected needs.
    deepLink: null,
  });

  res.status(200).json({ success: true, data: record.toJSON() });
});

export const rejectKyc = asyncHandler(async (req, res) => {
  const record = await KycDocument.findById(req.params.id);
  if (!record) throw new ApiError(404, 'Document not found');

  record.status = 'rejected';
  record.reviewedAt = new Date();
  record.reviewedBy = req.user.id;
  record.rejectionReason = req.body.reason;
  await record.save();

    /**
   * A verification decision is the one notification the user is actively waiting
   * for, so it is worth being explicit that there is no actor here — a reviewer's
   * identity is not the user's business.
   */
  notify({
    userId: record.userId,
    type: 'kyc_rejected',
    subject: { kind: 'connection', id: String(record._id), preview: record.rejectionReason ?? null },
    deepLink: '/profile/verification',
  });

  res.status(200).json({ success: true, data: record.toJSON() });
});
