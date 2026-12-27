/**
 * @file releases.ts
 * @description Draft generations, immutable artifact publication and public record lookup.
 */

import type {
  AssetArch,
  ReleaseAssetRecord,
  ReleaseCategory,
  ReleaseChannel,
  ReleasePlatform,
  ReleaseRecord,
} from "@jiaqili/downloads-contract";
import { compareStableChannelVersions } from "../releases/semver.ts";
import {
  needsInkpointDesktopValidation,
  verifyInkpointDesktop,
} from "../releases/inkpoint-desktop.ts";
import type { AssetRow, ReleaseRow } from "./db.ts";
import { RecordError, newId, toReleaseRecord } from "./db.ts";
import { releaseStagingKey } from "./presign.ts";
import { LEGACY_APP_ID } from "./apps.ts";

export interface CreateReleaseAssetInput {
  fileName: string;
  platform: ReleasePlatform;
  arch: AssetArch;
  contentType: string;
  isPrimary: boolean;
  sha256?: string;
}

export interface UpsertDraftInput {
  app: string;
  version: string;
  category: ReleaseCategory;
  channel: ReleaseChannel;
  notes?: string;
  releaseNotesUrl?: string;
  tagName?: string;
  assets: CreateReleaseAssetInput[];
}

export interface UpsertDraftResult {
  release: ReleaseRecord;
  created: boolean;
}

type BaselineAsset = CreateReleaseAssetInput & { sha256: string };
export type DesktopBaselineInput = Omit<UpsertDraftInput, "assets"> &
  (
    | { mode: "copy"; assets: BaselineAsset[] }
    | { mode: "reuse"; assets: (BaselineAsset & { sizeBytes: number; objectVersion: string })[] }
  );

interface GenerationRow extends ReleaseRow {
  public_id: string | null;
  draft_fingerprint: string | null;
  is_legacy_baseline: number;
}

interface StoredAsset extends AssetRow {
  expected_sha256: string | null;
  object_version: string | null;
}

type JoinedRelease = GenerationRow & Omit<StoredAsset, "created_at"> & { asset_created_at: string };
type ReleaseWithAssets = { row: GenerationRow; assets: StoredAsset[] };
type VerifiedArtifact = { key: string; size: number; sha256: string; objectVersion: string };
type VerifiedAsset = StoredAsset & { object_version: string };
type WorkerDigestStream = typeof DigestStream;

const RELEASE_WITH_ASSETS = `
  SELECT r.*, a.release_id, a.file_name, a.object_key, a.platform, a.arch,
         a.content_type, a.size_bytes, a.sha256, a.is_primary, a.expected_sha256, a.object_version,
         a.created_at AS asset_created_at
  FROM releases r
  LEFT JOIN release_assets a ON a.release_id = r.id
`;

async function queryReleases(
  db: D1Database,
  statement: string,
  args: string[],
): Promise<ReleaseWithAssets[]> {
  const { results } = await db
    .prepare(RELEASE_WITH_ASSETS + statement + " ORDER BY r.published_at DESC, r.id, a.file_name")
    .bind(...args)
    .all<JoinedRelease>();
  const releases = new Map<string, ReleaseWithAssets>();
  for (const row of results ?? []) {
    let release = releases.get(row.id);
    if (!release) {
      release = { row, assets: [] };
      releases.set(row.id, release);
    }
    if (row.file_name !== null) {
      release.assets.push({ ...row, created_at: row.asset_created_at });
    }
  }
  return [...releases.values()];
}

function serialize({ row, assets }: ReleaseWithAssets): ReleaseRecord {
  return toReleaseRecord({ ...row, id: row.public_id ?? row.id }, assets);
}

function conflict(message: string): RecordError {
  return new RecordError(message, { status: 409, code: "conflict" });
}

async function getReleaseGeneration(
  db: D1Database,
  app: string,
  releaseId: string,
): Promise<ReleaseWithAssets | null> {
  // New IDs encode the stable row ID followed by the opaque generation. Old IDs have no suffix.
  const [id] = releaseId.split(".", 1);
  const [release] = await queryReleases(db, "WHERE r.app_id = ? AND r.id = ?", [app, id]);
  if (release && (release.row.public_id ?? release.row.id) !== releaseId) {
    throw conflict("release ID no longer identifies the current upload generation");
  }
  return release ?? null;
}

export async function getRelease(
  db: D1Database,
  app: string,
  releaseId: string,
): Promise<ReleaseRecord | null> {
  const release = await getReleaseGeneration(db, app, releaseId);
  return release ? serialize(release) : null;
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function storeDraft(
  db: D1Database,
  input: UpsertDraftInput,
  existing: GenerationRow | undefined,
  metadata: { notes: string | null; releaseNotesUrl: string | null; tagName: string | null },
  fingerprint: string,
): Promise<UpsertDraftResult | null> {
  const id = existing?.id ?? newId("rel");
  const publicId = id + "." + newId("gen");
  const now = new Date().toISOString();
  const update = existing
    ? db
        .prepare(
          "UPDATE releases SET public_id = ?, draft_fingerprint = ?, notes = ?, release_notes_url = ?, tag_name = ?" +
            " WHERE id = ? AND status = 'draft' AND public_id IS ?",
        )
        .bind(
          publicId,
          fingerprint,
          metadata.notes,
          metadata.releaseNotesUrl,
          metadata.tagName,
          id,
          existing.public_id,
        )
    : db
        .prepare(
          "INSERT INTO releases (id, public_id, draft_fingerprint, app_id, version, category, channel, status, notes, release_notes_url, tag_name, created_at)" +
            " SELECT ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?" +
            " WHERE NOT EXISTS (SELECT 1 FROM releases WHERE app_id = ? AND category = ? AND version = ?)",
        )
        .bind(
          id,
          publicId,
          fingerprint,
          input.app,
          input.version,
          input.category,
          input.channel,
          metadata.notes,
          metadata.releaseNotesUrl,
          metadata.tagName,
          now,
          input.app,
          input.category,
          input.version,
        );
  const replaceAssets = db
    .prepare(
      "DELETE FROM release_assets WHERE release_id = ? AND EXISTS (SELECT 1 FROM releases WHERE id = ? AND public_id = ?)",
    )
    .bind(id, id, publicId);
  const addAsset = db.prepare(
    "INSERT INTO release_assets (release_id, file_name, object_key, platform, arch, content_type, size_bytes, expected_sha256, is_primary, created_at)" +
      " SELECT ?, ?, ?, ?, ?, ?, 0, ?, ?, ? WHERE EXISTS (SELECT 1 FROM releases WHERE id = ? AND public_id = ?)",
  );
  // The transaction gives the winning generation exclusive ownership of its asset list.
  const [result] = await db.batch([
    update,
    replaceAssets,
    ...input.assets.map((asset) =>
      addAsset.bind(
        id,
        asset.fileName,
        releaseStagingKey(input, publicId, asset.fileName),
        asset.platform,
        asset.arch,
        asset.contentType,
        asset.sha256 ?? null,
        asset.isPrimary ? 1 : 0,
        now,
        id,
        publicId,
      ),
    ),
  ]);
  if (result.meta.changes === 0) return null;

  const stored = await getReleaseGeneration(db, input.app, publicId);
  if (!stored || stored.row.status !== "draft") {
    throw conflict("release left draft status before upload URLs could be issued");
  }
  return { release: serialize(stored), created: !existing };
}

type ReleaseCoordinate = Pick<UpsertDraftInput, "app" | "category" | "version" | "channel">;

async function findWritableDraft(
  db: D1Database,
  coordinate: ReleaseCoordinate,
): Promise<ReleaseWithAssets | undefined> {
  const { app, category, version, channel } = coordinate;
  const rows = await queryReleases(db, "WHERE r.app_id = ? AND r.category = ? AND r.version = ?", [
    app,
    category,
    version,
  ]);
  if (rows.some(({ row }) => row.channel !== channel)) {
    throw conflict("a different channel already owns the public version URL");
  }
  const existing = rows[0];
  if (existing && existing.row.status !== "draft") {
    throw conflict("release is already " + existing.row.status + "; publish a new version");
  }
  return existing;
}

export async function draftCoordinateState(
  db: D1Database,
  coordinate: ReleaseCoordinate,
): Promise<"available" | "draft"> {
  return (await findWritableDraft(db, coordinate)) ? "draft" : "available";
}

/** Repeat the same draft request without invalidating active uploads; changed inputs open a new generation. */
export async function upsertDraft(
  db: D1Database,
  input: UpsertDraftInput,
): Promise<UpsertDraftResult> {
  // Canonical fields and ordering make a retry independent of client file ordering.
  const assets = input.assets
    .map(({ fileName, platform, arch, contentType, isPrimary, sha256 }) => ({
      fileName,
      platform,
      arch,
      contentType,
      isPrimary,
      sha256,
    }))
    .toSorted((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));

  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await findWritableDraft(db, input);

    const metadata = {
      notes: input.notes ?? existing?.row.notes ?? null,
      releaseNotesUrl: input.releaseNotesUrl ?? existing?.row.release_notes_url ?? null,
      tagName: input.tagName ?? existing?.row.tag_name ?? null,
    };
    const fingerprint = hex(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify({ metadata, assets })),
      ),
    );
    if (existing?.row.draft_fingerprint === fingerprint) {
      return { release: serialize(existing), created: false };
    }

    const result = await storeDraft(db, { ...input, assets }, existing?.row, metadata, fingerprint);
    if (result) return result;
  }
  throw conflict("release changed during registration; retry the request");
}

function incomplete(message: string): RecordError {
  return new RecordError(message, { status: 400, code: "upload_incomplete" });
}

function matchesStoredSha256(object: R2Object, sha256: string): boolean {
  const stored = object.checksums?.sha256;
  return !stored || hex(stored) === sha256;
}

async function copyWithR2Checksum(
  bucket: R2Bucket,
  source: R2ObjectBody,
  key: string,
  asset: StoredAsset,
  sha256: string,
): Promise<VerifiedArtifact> {
  const failure = () => incomplete("upload verification failed for " + asset.file_name);
  if (!matchesStoredSha256(source, sha256)) {
    await source.body.cancel().catch(() => undefined);
    throw failure();
  }
  let copied: R2Object;
  try {
    copied = await bucket.put(key, source.body, {
      httpMetadata: { contentType: asset.content_type },
      sha256,
    });
  } catch (error) {
    // R2 BadDigest. Other storage errors also fail the attempt and leave the draft retryable.
    if (error instanceof Error && error.message.endsWith("(10037)")) throw failure();
    throw error;
  }
  if (!copied || copied.size !== source.size || !matchesStoredSha256(copied, sha256))
    throw failure();
  return { key, size: copied.size, sha256, objectVersion: copied.version };
}

async function copyWithWorkerDigest(
  bucket: R2Bucket,
  asset: { file_name: string; content_type: string; expected_sha256: string | null },
  source: R2ObjectBody,
  key: string,
): Promise<VerifiedArtifact> {
  // Both destinations consume each chunk before the next read, keeping memory bounded even if R2 is slow.
  const transfer = new FixedLengthStream(source.size);
  const output = transfer.writable.getWriter();
  const { DigestStream } = crypto as Crypto & { DigestStream: WorkerDigestStream };
  const digest = new DigestStream("SHA-256");
  const checksum = digest.getWriter();
  const abort = new AbortController();
  const pump = source.body.pipeTo(
    new WritableStream<Uint8Array>({
      async write(chunk) {
        await Promise.all([output.write(chunk), checksum.write(chunk)]);
      },
      async close() {
        await Promise.all([output.close(), checksum.close()]);
      },
      async abort(reason) {
        await Promise.allSettled([output.abort(reason), checksum.abort(reason)]);
      },
    }),
    { signal: abort.signal },
  );

  const put = bucket.put(key, transfer.readable, {
    httpMetadata: { contentType: asset.content_type },
  });
  let copied: R2Object;
  let actual: ArrayBuffer;
  try {
    [copied, actual] = await Promise.all([put, digest.digest, pump]);
  } catch (error) {
    abort.abort(error);
    await Promise.allSettled([
      transfer.readable.cancel(error),
      output.abort(error),
      checksum.abort(error),
      pump,
      put,
    ]);
    throw error;
  }

  const sha256 = hex(actual);
  if (
    copied.size !== source.size ||
    !matchesStoredSha256(source, sha256) ||
    (asset.expected_sha256 && asset.expected_sha256 !== sha256)
  ) {
    throw incomplete("upload verification failed for " + asset.file_name);
  }
  return { key, size: copied.size, sha256, objectVersion: copied.version };
}

function immutableKey(row: GenerationRow, attempt: string, fileName: string): string {
  return [
    "release-objects",
    row.app_id,
    row.category,
    row.channel,
    row.version,
    row.public_id,
    attempt,
    fileName,
  ].join("/");
}

export async function completeRelease(
  db: D1Database,
  bucket: R2Bucket,
  app: string,
  releaseId: string,
  checkCoordinate?: (draft: ReleaseRecord) => Promise<void>,
  expectedCategory?: ReleaseCategory,
): Promise<ReleaseRecord> {
  const release = await getReleaseGeneration(db, app, releaseId);
  if (
    !release ||
    (expectedCategory !== undefined &&
      (release.row.app_id !== app || release.row.category !== expectedCategory))
  ) {
    throw new RecordError("release " + releaseId + " not found for app " + app, {
      status: 404,
      code: "not_found",
    });
  }

  const { row, assets } = release;
  if (row.status === "published") return serialize(release);
  if (row.status === "yanked") throw conflict("release was yanked");
  if (!row.public_id) throw conflict("legacy draft must be registered again before completing");
  if (assets.length === 0) throw incomplete("release has no assets to publish");

  const attempt = newId("copy");
  const keys = assets.map((asset) => immutableKey(row, attempt, asset.file_name));
  const updates: D1PreparedStatement[] = [];
  const copiedAssets: VerifiedAsset[] = [];
  const attemptedKeys: string[] = [];
  const cleanup = async () => {
    if (attemptedKeys.length > 0) await bucket.delete(attemptedKeys).catch(() => undefined);
  };
  try {
    await checkCoordinate?.(serialize(release));
    for (const [index, asset] of assets.entries()) {
      const source = await bucket.get(asset.object_key);
      if (!source) throw incomplete("upload incomplete: missing " + asset.file_name);
      const key = keys[index];
      attemptedKeys.push(key);
      const copied = asset.expected_sha256
        ? await copyWithR2Checksum(bucket, source, key, asset, asset.expected_sha256)
        : await copyWithWorkerDigest(bucket, asset, source, key);
      copiedAssets.push({
        ...asset,
        object_key: copied.key,
        size_bytes: copied.size,
        sha256: copied.sha256,
        object_version: copied.objectVersion,
      });
      updates.push(
        db
          .prepare(
            "UPDATE release_assets SET object_key = ?, size_bytes = ?, sha256 = ?" +
              " WHERE release_id = ? AND file_name = ? AND EXISTS (" +
              " SELECT 1 FROM releases WHERE id = ? AND status = 'draft' AND public_id = ?)",
          )
          .bind(copied.key, copied.size, copied.sha256, row.id, asset.file_name, row.id, releaseId),
      );
    }
    if (needsInkpointDesktopValidation(app, row.category, row.channel)) {
      await verifyInkpointDesktop(
        bucket,
        serialize({ row: { ...row, status: "published" }, assets: copiedAssets }),
        pinnedVersions(copiedAssets),
      );
    }
    await checkCoordinate?.(serialize(release));
  } catch (error) {
    await cleanup();
    const latest = await getReleaseGeneration(db, app, releaseId);
    if (latest?.row.status === "published") return serialize(latest);
    if (latest?.row.status === "yanked") throw conflict("release was yanked");
    throw error;
  }

  updates.push(
    db
      .prepare(
        "UPDATE releases SET status = 'published', published_at = ? WHERE id = ? AND status = 'draft' AND public_id = ?",
      )
      .bind(new Date().toISOString(), row.id, releaseId),
  );
  // A failed/unknown D1 outcome must never delete a potentially committed immutable object.
  const result = (await db.batch(updates)).at(-1);
  if (result?.meta.changes === 0) await cleanup();
  const latest = await getReleaseGeneration(db, app, releaseId);
  if (latest?.row.status === "published") return serialize(latest);
  throw conflict("release changed or was yanked during publication");
}

export function legacyBaselineImportKey(version: string, fileName: string): string {
  return `release-baseline-imports/inkpoint/desktop/${version}/${fileName}`;
}

function pinnedVersions(assets: VerifiedAsset[]): ReadonlyMap<string, string> {
  return new Map(assets.map((asset) => [asset.file_name, asset.object_version]));
}

export async function approveDesktopBaseline(
  db: D1Database,
  bucket: R2Bucket,
  input: DesktopBaselineInput,
): Promise<ReleaseRecord> {
  const { app, version, category } = input;
  const matches = await queryReleases(
    db,
    "WHERE r.app_id = ? AND r.category = ? AND r.version = ?",
    [app, category, version],
  );
  if (matches.length > 1 || matches.some(({ row }) => row.status !== "draft")) {
    throw conflict("baseline version already has a publication or withdrawal record");
  }

  const existing = matches[0]?.row;
  const id = existing?.id ?? newId("rel");
  const publicId = id + "." + newId("gen");
  const now = new Date().toISOString();
  const row: GenerationRow = {
    id,
    public_id: publicId,
    draft_fingerprint: null,
    is_legacy_baseline: 1,
    app_id: app,
    category,
    version,
    channel: "stable",
    status: "published",
    tag_name: input.tagName ?? null,
    release_notes_url: input.releaseNotesUrl ?? null,
    notes: input.notes ?? null,
    created_at: now,
    published_at: now,
  };
  const attempt = newId("copy");
  const attemptedKeys: string[] = [];
  const verifiedAssets: VerifiedAsset[] = [];
  const recordAsset = (asset: BaselineAsset, verified: VerifiedArtifact): VerifiedAsset => ({
    release_id: id,
    file_name: asset.fileName,
    object_key: verified.key,
    platform: asset.platform,
    arch: asset.arch,
    content_type: asset.contentType,
    size_bytes: verified.size,
    sha256: verified.sha256,
    expected_sha256: asset.sha256,
    object_version: verified.objectVersion,
    is_primary: asset.isPrimary ? 1 : 0,
    created_at: now,
  });
  const cleanup = async () => {
    if (attemptedKeys.length > 0) await bucket.delete(attemptedKeys).catch(() => undefined);
  };
  try {
    if (input.mode === "reuse") {
      for (const asset of input.assets.toSorted((a, b) =>
        a.fileName.localeCompare(b.fileName, "en"),
      )) {
        const key = legacyBaselineImportKey(version, asset.fileName);
        const object = await bucket.head(key);
        if (
          !object ||
          object.version !== asset.objectVersion ||
          object.size !== asset.sizeBytes ||
          !matchesStoredSha256(object, asset.sha256)
        ) {
          throw incomplete(`missing or changed baseline import ${asset.fileName}`);
        }
        verifiedAssets.push(
          recordAsset(asset, {
            key,
            size: object.size,
            sha256: asset.sha256,
            objectVersion: object.version,
          }),
        );
      }
    } else {
      for (const asset of input.assets.toSorted((a, b) =>
        a.fileName.localeCompare(b.fileName, "en"),
      )) {
        const source = await bucket.get(legacyBaselineImportKey(version, asset.fileName));
        if (!source) throw incomplete(`missing baseline file ${asset.fileName}`);
        const key = immutableKey(row, attempt, asset.fileName);
        attemptedKeys.push(key);
        const copied = await copyWithWorkerDigest(
          bucket,
          {
            file_name: asset.fileName,
            content_type: asset.contentType,
            expected_sha256: asset.sha256,
          },
          source,
          key,
        );
        verifiedAssets.push(recordAsset(asset, copied));
      }
    }
    await verifyInkpointDesktop(
      bucket,
      serialize({ row, assets: verifiedAssets }),
      pinnedVersions(verifiedAssets),
    );
  } catch (error) {
    await cleanup();
    throw error;
  }

  const claim = existing
    ? db
        .prepare(
          `UPDATE releases SET public_id = ?, draft_fingerprint = NULL, is_legacy_baseline = 1,
            channel = 'stable', status = 'published', tag_name = ?, release_notes_url = ?, notes = ?, published_at = ?
         WHERE id = ? AND status = 'draft' AND public_id IS ? AND NOT EXISTS (
           SELECT 1 FROM releases WHERE app_id = ? AND category = ? AND version = ? AND id <> ?
         )`,
        )
        .bind(
          publicId,
          row.tag_name,
          row.release_notes_url,
          row.notes,
          now,
          id,
          existing.public_id,
          app,
          category,
          version,
          id,
        )
    : db
        .prepare(
          `INSERT INTO releases (id, public_id, is_legacy_baseline, app_id, category, version, channel,
           status, tag_name, release_notes_url, notes, created_at, published_at)
         SELECT ?, ?, 1, ?, ?, ?, 'stable', 'published', ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM releases WHERE app_id = ? AND category = ? AND version = ?)`,
        )
        .bind(
          id,
          publicId,
          app,
          category,
          version,
          row.tag_name,
          row.release_notes_url,
          row.notes,
          now,
          now,
          app,
          category,
          version,
        );
  const removeDraftAssets = db
    .prepare(
      "DELETE FROM release_assets WHERE release_id = ? AND EXISTS (SELECT 1 FROM releases WHERE id = ? AND public_id = ?)",
    )
    .bind(id, id, publicId);
  const addAsset = db.prepare(
    `INSERT INTO release_assets (release_id, file_name, object_key, platform, arch, content_type,
       size_bytes, sha256, expected_sha256, object_version, is_primary, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM releases WHERE id = ? AND public_id = ?)`,
  );
  // With an unknown D1 outcome, retain the objects in case the transaction committed.
  const [result] = await db.batch([
    claim,
    removeDraftAssets,
    ...verifiedAssets.map((asset) =>
      addAsset.bind(
        id,
        asset.file_name,
        asset.object_key,
        asset.platform,
        asset.arch,
        asset.content_type,
        asset.size_bytes,
        asset.sha256,
        asset.expected_sha256,
        asset.object_version,
        asset.is_primary,
        now,
        id,
        publicId,
      ),
    ),
  ]);
  if (result.meta.changes === 0) {
    await cleanup();
    throw conflict("baseline version changed during approval");
  }
  return serialize({ row, assets: verifiedAssets });
}

export async function listDesktopBaselines(db: D1Database, app: string): Promise<ReleaseRecord[]> {
  return (await queryReleases(db, "WHERE r.app_id = ? AND r.is_legacy_baseline = 1", [app])).map(
    serialize,
  );
}

export async function yankRelease(
  db: D1Database,
  app: string,
  releaseId: string,
  legacyBaseline = false,
): Promise<ReleaseRecord> {
  const release = await getReleaseGeneration(db, app, releaseId);
  if (!release) {
    throw new RecordError("release " + releaseId + " not found for app " + app, {
      status: 404,
      code: "not_found",
    });
  }
  if (Boolean(release.row.is_legacy_baseline) !== legacyBaseline) {
    throw new RecordError("release cannot be withdrawn through this route", {
      status: 403,
      code: "forbidden",
    });
  }

  await db
    .prepare(
      "UPDATE releases SET status = 'yanked' WHERE id = ? AND status <> 'yanked' AND public_id IS ?",
    )
    .bind(release.row.id, release.row.public_id)
    .run();
  const current = await getReleaseGeneration(db, app, releaseId);
  if (current?.row.status !== "yanked") throw conflict("release changed during withdrawal");
  return serialize(current);
}

export async function listPublishedReleases(db: D1Database, app: string): Promise<ReleaseRecord[]> {
  return (await queryReleases(db, "WHERE r.app_id = ? AND r.status = 'published'", [app])).map(
    serialize,
  );
}

export type CatalogRecord = ReleaseRecord & { legacyBaseline?: boolean; unavailable?: boolean };

async function baselineAvailable(record: ReleaseWithAssets, bucket?: R2Bucket): Promise<boolean> {
  if (!bucket || record.assets.length === 0) return false;
  const valid = await Promise.all(
    record.assets.map(async (asset) => {
      const object = await bucket.head(asset.object_key);
      return object && object.version === asset.object_version && object.size === asset.size_bytes;
    }),
  );
  return valid.every(Boolean);
}

export async function listAppReleases(
  db: D1Database,
  app: string,
  bucket?: R2Bucket,
): Promise<CatalogRecord[]> {
  const records = await queryReleases(db, "WHERE r.app_id = ?", [app]);
  return Promise.all(
    records.map(async (record) => {
      const published = record.row.status === "published";
      const result: CatalogRecord = serialize({
        ...record,
        assets: published ? record.assets : [],
      });
      if (record.row.is_legacy_baseline) {
        result.legacyBaseline = true;
        result.unavailable = published && !(await baselineAvailable(record, bucket));
      }
      return result;
    }),
  );
}

type NoPublicMatch = { kind: "missing" } | { kind: "blocked" };
type AssetLookup =
  | { kind: "found"; asset: ReleaseAssetRecord; objectVersion?: string }
  | { kind: "draft" }
  | NoPublicMatch;
type StableLookup =
  | { kind: "found"; release: ReleaseRecord; objectVersions?: ReadonlyMap<string, string> }
  | NoPublicMatch;

export async function lookupVersionAsset(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
  version: string,
  fileName: string,
  bucket?: R2Bucket,
): Promise<AssetLookup> {
  const records = await queryReleases(
    db,
    "WHERE r.app_id = ? AND r.category = ? AND r.version = ?",
    [app, category, version],
  );
  if (records.length === 0) return { kind: "missing" };
  // Older databases may contain both channels for this URL. Stable has priority even after withdrawal.
  const record = records.find(({ row }) => row.channel === "stable") ?? records[0];
  if (app === LEGACY_APP_ID && records.every(({ row }) => row.status === "draft"))
    return { kind: "draft" };
  if (
    record.row.is_legacy_baseline &&
    record.row.status === "published" &&
    !(await baselineAvailable(record, bucket))
  )
    return { kind: "blocked" };
  const asset =
    record.row.status === "published" &&
    serialize(record).assets.find((item) => item.fileName === fileName);
  if (!asset) return { kind: "blocked" };
  const objectVersion = record.assets.find((item) => item.file_name === fileName)?.object_version;
  return objectVersion ? { kind: "found", asset, objectVersion } : { kind: "found", asset };
}

export async function lookupStableRelease(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
  bucket?: R2Bucket,
): Promise<StableLookup> {
  // Select release state and assets from the same D1 snapshot during publish or yank.
  const records = await queryReleases(
    db,
    "WHERE r.app_id = ? AND r.category = ? AND r.channel = 'stable' " +
      "AND (r.status = 'published' OR r.published_at IS NOT NULL)",
    [app, category],
  );
  if (!records.length) return { kind: "missing" };
  const current = records
    .filter(({ row }) => row.status === "published")
    .toSorted(
      ({ row: a }, { row: b }) =>
        a.is_legacy_baseline - b.is_legacy_baseline ||
        compareStableChannelVersions(b.version, a.version) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    )[0];
  if (!current) return { kind: "blocked" };
  const release = serialize(current);
  if (!current.row.is_legacy_baseline) return { kind: "found", release };
  if (!(await baselineAvailable(current, bucket))) return { kind: "blocked" };
  const objectVersions = new Map(
    current.assets.map((asset) => [asset.file_name, asset.object_version!]),
  );
  return { kind: "found", release, objectVersions };
}

export async function lookupStableAsset(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
  fileName: string,
  bucket?: R2Bucket,
): Promise<AssetLookup> {
  const selected = await lookupStableRelease(db, app, category, bucket);
  if (selected.kind !== "found") return selected;
  const asset = selected.release.assets.find((item) => item.fileName === fileName);
  if (!asset) return { kind: "blocked" };
  const objectVersion = selected.objectVersions?.get(fileName);
  return objectVersion ? { kind: "found", asset, objectVersion } : { kind: "found", asset };
}
