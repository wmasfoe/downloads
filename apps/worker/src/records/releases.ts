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
} from "@inkpoint/downloads-contract";
import { compareSemver } from "../releases/semver.ts";
import type { AssetRow, ReleaseRow } from "./db.ts";
import { RecordError, newId, toReleaseRecord } from "./db.ts";
import { isStableVersion } from "./manifest.ts";
import { releaseStagingKey } from "./presign.ts";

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

interface GenerationRow extends ReleaseRow {
  public_id: string | null;
  draft_fingerprint: string | null;
}

interface StoredAsset extends AssetRow {
  expected_sha256: string | null;
}

type JoinedRelease = GenerationRow & Omit<StoredAsset, "created_at"> & { asset_created_at: string };
type ReleaseWithAssets = { row: GenerationRow; assets: StoredAsset[] };
type WorkerDigestStream = typeof DigestStream;

const RELEASE_WITH_ASSETS = `
  SELECT r.*, a.release_id, a.file_name, a.object_key, a.platform, a.arch,
         a.content_type, a.size_bytes, a.sha256, a.is_primary, a.expected_sha256,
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
    const rows = await queryReleases(
      db,
      "WHERE r.app_id = ? AND r.category = ? AND r.version = ?",
      [input.app, input.category, input.version],
    );
    if (rows.some(({ row }) => row.channel !== input.channel)) {
      throw conflict("a different channel already owns the public version URL");
    }

    const existing = rows[0];
    if (existing && existing.row.status !== "draft") {
      throw conflict("release is already " + existing.row.status + "; publish a new version");
    }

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

async function copyVerifiedArtifact(
  bucket: R2Bucket,
  asset: StoredAsset,
  source: R2ObjectBody,
  key: string,
): Promise<{ key: string; size: number; sha256: string }> {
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
    (source.checksums?.sha256 && hex(source.checksums.sha256) !== sha256) ||
    (asset.expected_sha256 && asset.expected_sha256 !== sha256)
  ) {
    throw incomplete("upload verification failed for " + asset.file_name);
  }
  return { key, size: copied.size, sha256 };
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
): Promise<ReleaseRecord> {
  const release = await getReleaseGeneration(db, app, releaseId);
  if (!release) {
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
  const attemptedKeys: string[] = [];
  const cleanup = async () => {
    if (attemptedKeys.length > 0) await bucket.delete(attemptedKeys).catch(() => undefined);
  };
  try {
    const missing: string[] = [];
    for (const asset of assets) {
      if (!(await bucket.head(asset.object_key))) missing.push(asset.file_name);
    }
    if (missing.length > 0) throw incomplete("upload incomplete: missing " + missing.join(", "));

    for (const [index, asset] of assets.entries()) {
      const source = await bucket.get(asset.object_key);
      if (!source) throw incomplete("upload incomplete: missing " + asset.file_name);
      const key = keys[index];
      attemptedKeys.push(key);
      const copied = await copyVerifiedArtifact(bucket, asset, source, key);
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

export async function yankRelease(
  db: D1Database,
  app: string,
  releaseId: string,
): Promise<ReleaseRecord> {
  const release = await getReleaseGeneration(db, app, releaseId);
  if (!release) {
    throw new RecordError("release " + releaseId + " not found for app " + app, {
      status: 404,
      code: "not_found",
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

export async function listAppReleases(db: D1Database, app: string): Promise<ReleaseRecord[]> {
  return (await queryReleases(db, "WHERE r.app_id = ?", [app])).map((record) =>
    serialize({ ...record, assets: record.row.status === "published" ? record.assets : [] }),
  );
}

type NoPublicMatch = { kind: "missing" } | { kind: "blocked" };
type AssetLookup = { kind: "found"; asset: ReleaseAssetRecord } | NoPublicMatch;
type StableLookup = { kind: "found"; release: ReleaseRecord } | NoPublicMatch;

export async function lookupVersionAsset(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
  version: string,
  fileName: string,
): Promise<AssetLookup> {
  const records = await queryReleases(
    db,
    "WHERE r.app_id = ? AND r.category = ? AND r.version = ?",
    [app, category, version],
  );
  if (records.length === 0) return { kind: "missing" };
  // Older databases may contain both channels for this URL. Stable has priority even after withdrawal.
  const record = records.find(({ row }) => row.channel === "stable") ?? records[0];
  const asset =
    record.row.status === "published" &&
    serialize(record).assets.find((item) => item.fileName === fileName);
  return asset ? { kind: "found", asset } : { kind: "blocked" };
}

export async function lookupStableRelease(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
): Promise<StableLookup> {
  const { results } = await db
    .prepare(
      `SELECT id, version, status, created_at FROM releases
      WHERE app_id = ? AND category = ? AND channel = 'stable' AND published_at IS NOT NULL`,
    )
    .bind(app, category)
    .all<Pick<ReleaseRow, "id" | "version" | "status" | "created_at">>();
  const records = results.filter((row) => isStableVersion(row.version));
  if (!records.length) return { kind: "missing" };
  const current = records
    .filter((row) => row.status === "published")
    .toSorted(
      (a, b) =>
        compareSemver(b.version, a.version) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    )[0];
  if (!current) return { kind: "blocked" };
  const [withAssets] = await queryReleases(
    db,
    "WHERE r.id = ? AND r.app_id = ? AND r.status = 'published'",
    [current.id, app],
  );
  return withAssets ? { kind: "found", release: serialize(withAssets) } : { kind: "blocked" };
}

export async function lookupStableAsset(
  db: D1Database,
  app: string,
  category: ReleaseCategory,
  fileName: string,
): Promise<AssetLookup> {
  const selected = await lookupStableRelease(db, app, category);
  if (selected.kind !== "found") return selected;
  const asset = selected.release.assets.find((item) => item.fileName === fileName);
  return asset ? { kind: "found", asset } : { kind: "blocked" };
}
