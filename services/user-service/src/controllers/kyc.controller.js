import { Country, DocumentType } from '../models/catalog.model.js';
import { KycDocument } from '../models/kycDocument.model.js';
import { ONBOARDING_STEPS } from '../models/profile.model.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { buildFileName, deleteObject, putObject } from '../utils/storage.js';
import { getOrCreateProfile, markStep, onboardingView, saveProfile } from './onboarding.controller.js';

/**
 * Step 4 — stores the identity document and puts it straight into the review
 * queue. One call, because "uploaded but not submitted" was a state the screen
 * never showed and nothing could act on.
 *
 * Both sides arrive together (`front`, optional `back`). That is what makes the
 * back-side requirement checkable here: a two-sided document cannot be half
 * submitted, so there is no draft to abandon.
 *
 * Files go to uploads/private/, which is never served statically. No response on
 * this route contains a storage key or a URL — the user gets status only.
 */
export const submitKycDocuments = asyncHandler(async (req, res) => {
  const { countryCode, documentType } = req.body;

  if (!countryCode || !documentType) {
    throw new ApiError(400, 'countryCode and documentType are required');
  }

  const country = await Country.findOne({ code: countryCode.toUpperCase(), isActive: true });
  if (!country) throw new ApiError(400, `Country ${countryCode} is not supported`);

  const type = await DocumentType.findOne({
    countryCode: country.code,
    slug: documentType.toLowerCase(),
    isActive: true,
  });
  if (!type) {
    throw new ApiError(400, `${documentType} is not an accepted document in ${country.name}`);
  }

  const sides = req.documentSides;
  if (type.requiresBackSide && !sides.back) {
    throw new ApiError(400, `${type.label} requires the back side too — send it as "back"`);
  }

  // Once a reviewer has the file, the user cannot swap it underneath them.
  const existing = await KycDocument.find({ userId: req.user.id });
  const locked = existing.find((doc) => ['in_review', 'verified'].includes(doc.status));
  if (locked) {
    throw new ApiError(409, `Identity verification is already ${locked.status}`);
  }

  const profile = await getOrCreateProfile(req.user.id);

  // Replace the whole previous submission rather than patching it side by side.
  // Switching from Aadhaar to Passport otherwise leaves an orphaned back scan
  // belonging to a document type that no longer applies.
  for (const stale of existing) {
    await deleteObject({ visibility: 'private', key: stale.fileKey });
    await stale.deleteOne();
  }

  const submittedAt = new Date();
  const records = [];

  for (const [side, file] of Object.entries(sides)) {
    const fileName = buildFileName({
      kind: 'kyc',
      parts: [profile.username || 'user', country.code, type.slug, side, req.user.id.slice(-8)],
      mimeType: file.mimetype,
      originalName: file.originalname,
    });

    const key = await putObject({
      visibility: 'private',
      folder: 'kyc',
      fileName,
      buffer: file.buffer,
    });

    records.push(
      await KycDocument.create({
        userId: req.user.id,
        countryCode: country.code,
        documentType: type.slug,
        side,
        fileKey: key,
        originalName: file.originalname,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        status: 'pending',
        submittedAt,
      })
    );
  }

  markStep(profile, ONBOARDING_STEPS.IDENTITY);
  await saveProfile(profile);

  res.status(201).json({
    success: true,
    message: 'Submitted for review',
    data: {
      status: 'pending',
      submittedAt,
      documents: records.map((record) => record.toJSON()),
      // Without this the app cannot tell the step was recorded, falls back to
      // calling skip, and a submitted document ends up listed as skipped.
      onboarding: onboardingView(profile),
    },
  });
});

/**
 * Withdraws the whole submission, not one side.
 *
 * Per-side deletion would let a two-sided document lose its back scan while the
 * front sat in the review queue, which no reviewer could resolve.
 */
export const deleteKycDocument = asyncHandler(async (req, res) => {
  const documents = await KycDocument.find({ userId: req.user.id });
  if (!documents.length) throw new ApiError(404, 'Nothing submitted');

  const locked = documents.find((doc) => ['in_review', 'verified'].includes(doc.status));
  if (locked) {
    throw new ApiError(409, `Cannot remove a document that is ${locked.status}`);
  }

  for (const doc of documents) {
    await deleteObject({ visibility: 'private', key: doc.fileKey });
    await doc.deleteOne();
  }

  res.status(204).send();
});

/** Status only. The scan itself is never exposed on this route. */
export const getMyKyc = asyncHandler(async (req, res) => {
  const documents = await KycDocument.find({ userId: req.user.id }).sort({ createdAt: 1 });

  if (!documents.length) {
    return res.status(200).json({
      success: true,
      data: { status: 'not_started', documents: [] },
    });
  }

  const priority = ['rejected', 'draft', 'pending', 'in_review', 'verified'];
  const overall = documents
    .map((doc) => doc.status)
    .sort((a, b) => priority.indexOf(a) - priority.indexOf(b))[0];

  return res.status(200).json({
    success: true,
    data: {
      status: overall,
      rejectionReason: documents.find((doc) => doc.rejectionReason)?.rejectionReason ?? null,
      documents: documents.map((doc) => doc.toJSON()),
    },
  });
});
