import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/schema/index.js";
import { lossPreventionCaseEvidence as evidence } from "../../db/schema/lossPreventionCases.js";
import { mediaStorageEnabled, presignObjectUrl } from "../../services/objectStorage.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { caseAudit, getInvestigation } from "./investigation.service.js";
import { can, type CaseAccess } from "./investigation.sources.js";

const mime = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
const uploadLifetime = 300;
const downloadLifetime = 120;
const bucket = env.s3BackupBucket;

export const fileReservation = z.strictObject({
  fileName: z.string().trim().min(1).max(255).refine((name) => !/[\\/\p{Cc}]/u.test(name)),
  bytes: z.number().int().positive().max(env.mediaMaxUploadMb * 1024 * 1024),
  contentType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]),
});

function requireEvidence(scope: CaseAccess, write = false) {
  if (!can(scope, "loss_prevention.case_evidence") || (write && !can(scope, "loss_prevention.case_manage"))) {
    throw new ForbiddenError("Investigation evidence permission is required.");
  }
}

function requirePrivateStorage() {
  if (!mediaStorageEnabled() || !bucket || bucket === env.s3Bucket) throw new BadRequestError("Private evidence storage is unavailable.");
}

function browserEvidenceEndpoint() {
  try {
    const endpoint = new URL(env.s3EvidenceBrowserEndpoint || env.s3Endpoint);
    if (endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== "https:" && (env.isProduction || endpoint.protocol !== "http:"))) throw new Error();
    return endpoint.origin;
  } catch {
    throw new BadRequestError("The browser evidence endpoint is unavailable.");
  }
}

const fileScope = (scope: CaseAccess, caseId: number, fileId: number) => and(
  eq(evidence.businessId, scope.businessId), eq(evidence.caseId, caseId), eq(evidence.id, fileId), isNull(evidence.withdrawnAt),
);

export async function listCaseFiles(scope: CaseAccess, id: number) {
  requireEvidence(scope);
  await getInvestigation(scope, id);
  return db.select({ id: evidence.id, fileName: evidence.fileName, contentType: evidence.contentType, bytes: evidence.bytes,
    issuedBy: evidence.issuedBy, registeredAt: evidence.registeredAt }).from(evidence).where(and(
    eq(evidence.businessId, scope.businessId), eq(evidence.caseId, id), isNotNull(evidence.registeredAt), isNull(evidence.withdrawnAt),
  )).orderBy(evidence.id);
}

export async function reserveCaseFile(scope: CaseAccess, id: number, input: z.output<typeof fileReservation>) {
  requireEvidence(scope, true);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    requirePrivateStorage();
    const endpoint = browserEvidenceEndpoint();
    const objectKey = `businesses/${scope.businessId}/investigation-evidence/${id}/${randomUUID()}.${mime[input.contentType]}`;
    const [file] = await tx.insert(evidence).values({ ...input, businessId: scope.businessId, caseId: id, objectKey, issuedBy: scope.actorId,
      expiresAt: new Date(Date.now() + uploadLifetime * 1000) }).returning({ id: evidence.id });
    if (!file) throw new ConflictError("The evidence upload could not be reserved.");
    const headers = { "content-type": input.contentType, "if-none-match": "*" };
    const uploadUrl = presignObjectUrl("PUT", objectKey, uploadLifetime, bucket, { endpoint, headers: { ...headers, "content-length": String(input.bytes) } });
    await caseAudit(tx, scope, row, "evidence_upload_issued", { fileId: file.id });
    return { id: file.id, uploadUrl, headers, expiresIn: uploadLifetime };
  });
}

export async function registerCaseFile(scope: CaseAccess, id: number, fileId: number) {
  requireEvidence(scope, true);
  await getInvestigation(scope, id);
  const [reservation] = await db.select().from(evidence).where(and(fileScope(scope, id, fileId), eq(evidence.issuedBy, scope.actorId)));
  if (!reservation) throw new NotFoundError("Evidence reservation not found.");
  if (reservation.registeredAt) return { id: fileId };
  if (reservation.expiresAt.getTime() <= Date.now()) throw new ConflictError("The evidence upload expired.");
  requirePrivateStorage();
  let metadata: Response;
  try {
    metadata = await fetch(presignObjectUrl("HEAD", reservation.objectKey, 30, bucket), { method: "HEAD", signal: AbortSignal.timeout(5000) });
  } catch {
    throw new BadRequestError("The evidence upload could not be verified.");
  }
  const etag = metadata.headers.get("etag");
  const objectVersion = metadata.headers.get("x-amz-version-id");
  if (!metadata.ok || !etag || etag.length > 128 || (objectVersion?.length ?? 0) > 255 || Number(metadata.headers.get("content-length")) !== reservation.bytes || metadata.headers.get("content-type") !== reservation.contentType) {
    throw new BadRequestError("The uploaded file did not match the evidence reservation.");
  }
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const [file] = await tx.select().from(evidence).where(and(fileScope(scope, id, fileId), eq(evidence.issuedBy, scope.actorId))).for("update");
    if (!file) throw new NotFoundError("Evidence reservation not found.");
    if (file.registeredAt) return { id: fileId };
    if (file.expiresAt.getTime() <= Date.now()) throw new ConflictError("The evidence upload expired.");
    await tx.update(evidence).set({ registeredAt: new Date(), etag, objectVersion }).where(fileScope(scope, id, fileId));
    await caseAudit(tx, scope, row, "evidence_registered", { fileId });
    return { id: fileId };
  });
}

export async function downloadCaseFile(scope: CaseAccess, id: number, fileId: number) {
  requireEvidence(scope);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const [file] = await tx.select().from(evidence).where(and(fileScope(scope, id, fileId), isNotNull(evidence.registeredAt)));
    if (!file) throw new NotFoundError("Evidence file not found.");
    requirePrivateStorage();
    const query = { "response-content-disposition": "attachment", "response-cache-control": "private, no-store",
      ...(file.objectVersion && file.objectVersion !== "null" && { versionId: file.objectVersion }) };
    const downloadUrl = presignObjectUrl("GET", file.objectKey, downloadLifetime, bucket, { endpoint: browserEvidenceEndpoint(), query });
    await caseAudit(tx, scope, row, "evidence_download_issued", { fileId });
    return { fileName: file.fileName, downloadUrl, expiresIn: downloadLifetime };
  });
}

export async function withdrawCaseFile(scope: CaseAccess, id: number, fileId: number) {
  requireEvidence(scope, true);
  return db.transaction(async (tx) => {
    const row = await getInvestigation(scope, id, tx, true);
    const [file] = await tx.update(evidence).set({ withdrawnAt: new Date(), withdrawnBy: scope.actorId })
      .where(and(fileScope(scope, id, fileId), isNotNull(evidence.registeredAt))).returning({ id: evidence.id });
    if (!file) throw new NotFoundError("Evidence file not found.");
    await caseAudit(tx, scope, row, "evidence_withdrawn", { fileId });
    return file;
  });
}
