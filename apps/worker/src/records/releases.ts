/**
 * @file releases.ts
 * @description 发布记录读写：登记草稿 → 校验对象已落盘 → 提交为上架。
 *
 * 状态机只有三种：`draft`（已登记、文件可能还没传完）、`published`（对外可见）、
 * `yanked`（已撤回，前端不再展示，但下载地址仍可解析，避免已发出去的链接变 404）。
 * 所有状态迁移都在这一层完成，路由只负责鉴权与载荷校验。
 */

import type {
  AssetArch,
  ReleaseAssetRecord,
  ReleaseCategory,
  ReleaseChannel,
  ReleasePlatform,
  ReleaseRecord,
} from "@inkpoint/downloads-contract";
import type { Env } from "../types.ts";
import { compareSemver } from "../releases/semver.ts";
import type { AssetRow, ReleaseRow } from "./db.ts";
import { RecordError, newId, toReleaseRecord } from "./db.ts";

export interface CreateReleaseAssetInput {
  fileName: string;
  objectKey: string;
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

async function loadAssets(db: D1Database, releaseIds: string[]): Promise<Map<string, AssetRow[]>> {
  const byRelease = new Map<string, AssetRow[]>();
  if (releaseIds.length === 0) return byRelease;

  const placeholders = releaseIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT * FROM release_assets WHERE release_id IN (${placeholders}) ORDER BY file_name ASC`,
    )
    .bind(...releaseIds)
    .all<AssetRow>();

  for (const row of results ?? []) {
    const list = byRelease.get(row.release_id) ?? [];
    list.push(row);
    byRelease.set(row.release_id, list);
  }
  return byRelease;
}

export async function getRelease(
  db: D1Database,
  app: string,
  releaseId: string,
): Promise<ReleaseRecord | null> {
  const row = await db
    .prepare("SELECT * FROM releases WHERE id = ? AND app_id = ?")
    .bind(releaseId, app)
    .first<ReleaseRow>();
  if (!row) return null;

  const assets = (await loadAssets(db, [row.id])).get(row.id) ?? [];
  return toReleaseRecord(row, assets);
}

/**
 * 登记一次发布。
 *
 * 幂等性：同一 (app, version, category, channel) 重复调用会复用同一个草稿并刷新文件清单，
 * 这样 CI 重跑、预签名过期后重试都不需要人工清理半成品。已发布的版本返回 409——
 * 覆盖已上架版本会让线上用户的更新链路指向一个内容不同的包。
 */
export async function upsertDraft(
  db: D1Database,
  input: UpsertDraftInput,
): Promise<UpsertDraftResult> {
  const existing = await db
    .prepare(
      `SELECT * FROM releases
       WHERE app_id = ? AND version = ? AND category = ? AND channel = ?`,
    )
    .bind(input.app, input.version, input.category, input.channel)
    .first<ReleaseRow>();

  if (existing && existing.status !== "draft") {
    throw new RecordError(
      `release ${input.app}@${input.version} (${input.category}/${input.channel}) is already ${existing.status}; bump the version or yank it first`,
      { status: 409, code: "conflict" },
    );
  }

  const now = new Date().toISOString();
  const releaseId = existing?.id ?? newId("rel");

  const statements = [
    existing
      ? db
          .prepare(
            `UPDATE releases
             SET notes = COALESCE(?, notes),
                 release_notes_url = COALESCE(?, release_notes_url),
                 tag_name = COALESCE(?, tag_name)
             WHERE id = ?`,
          )
          .bind(
            input.notes ?? null,
            input.releaseNotesUrl ?? null,
            input.tagName ?? null,
            releaseId,
          )
      : db
          .prepare(
            `INSERT INTO releases
               (id, app_id, version, category, channel, status, tag_name, release_notes_url, notes, created_at)
             VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
          )
          .bind(
            releaseId,
            input.app,
            input.version,
            input.category,
            input.channel,
            input.tagName ?? null,
            input.releaseNotesUrl ?? null,
            input.notes ?? null,
            now,
          ),
  ];

  // 重试时文件集合可能变化：先清掉本次不再上传的旧行，否则提交阶段会因为
  // 「记录里有、R2 里没有」的文件而永远失败。
  const keep = input.assets.map((asset) => asset.fileName);
  statements.push(
    keep.length > 0
      ? db
          .prepare(
            `DELETE FROM release_assets
             WHERE release_id = ? AND file_name NOT IN (${keep.map(() => "?").join(", ")})`,
          )
          .bind(releaseId, ...keep)
      : db.prepare("DELETE FROM release_assets WHERE release_id = ?").bind(releaseId),
  );

  for (const asset of input.assets) {
    statements.push(
      db
        .prepare(
          `INSERT INTO release_assets
             (release_id, file_name, object_key, platform, arch, content_type, size_bytes, sha256, is_primary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
           ON CONFLICT (release_id, file_name) DO UPDATE SET
             object_key = excluded.object_key,
             platform = excluded.platform,
             arch = excluded.arch,
             content_type = excluded.content_type,
             sha256 = excluded.sha256,
             is_primary = excluded.is_primary`,
        )
        .bind(
          releaseId,
          asset.fileName,
          asset.objectKey,
          asset.platform,
          asset.arch,
          asset.contentType,
          asset.sha256 ?? null,
          asset.isPrimary ? 1 : 0,
          now,
        ),
    );
  }

  await db.batch(statements);

  const assets = (await loadAssets(db, [releaseId])).get(releaseId) ?? [];
  const row = await db
    .prepare("SELECT * FROM releases WHERE id = ?")
    .bind(releaseId)
    .first<ReleaseRow>();
  if (!row) throw new Error(`release ${releaseId} disappeared right after upsert`);

  return { release: toReleaseRecord(row, assets), created: !existing };
}

/** R2 的 checksum 是 ArrayBuffer，转成小写 hex 才能与客户端计算的 sha256 对齐。 */
function toHex(buffer: ArrayBuffer | undefined): string | undefined {
  if (!buffer) return undefined;
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 提交发布：确认每个文件都真的落在 R2 上，再把版本置为对外可见。
 *
 * 这一步是「预签名直传」的安全边界：客户端可以拿着 URL 什么都不传，
 * 因此只有 R2 里的对象存在才算发布成功，避免清单指向空对象。
 */
export async function completeRelease(
  db: D1Database,
  bucket: R2Bucket,
  app: string,
  releaseId: string,
): Promise<ReleaseRecord> {
  const row = await db
    .prepare("SELECT * FROM releases WHERE id = ? AND app_id = ?")
    .bind(releaseId, app)
    .first<ReleaseRow>();
  if (!row) {
    throw new RecordError(`release ${releaseId} not found for app ${app}`, {
      status: 404,
      code: "not_found",
    });
  }

  const assets = (await loadAssets(db, [row.id])).get(row.id) ?? [];
  if (assets.length === 0) {
    throw new RecordError(`release ${releaseId} has no assets to publish`, {
      status: 400,
      code: "invalid_request",
    });
  }

  // 已完成提交的重复调用直接返回当前状态，保证 CI 重试安全。
  if (row.status !== "draft") {
    return toReleaseRecord(row, assets);
  }

  const missing: string[] = [];
  const updates: D1PreparedStatement[] = [];

  for (const asset of assets) {
    const object = await bucket.head(asset.object_key);
    if (!object) {
      missing.push(asset.file_name);
      continue;
    }

    const checksum = toHex(object.checksums?.sha256) ?? asset.sha256 ?? null;
    updates.push(
      db
        .prepare(
          "UPDATE release_assets SET size_bytes = ?, sha256 = ? WHERE release_id = ? AND file_name = ?",
        )
        .bind(object.size, checksum, row.id, asset.file_name),
    );
  }

  if (missing.length > 0) {
    throw new RecordError(
      `upload incomplete: ${missing.join(", ")} not found in R2 (re-run the upload step)`,
      { status: 400, code: "upload_incomplete" },
    );
  }

  const publishedAt = new Date().toISOString();
  updates.push(
    db
      .prepare(`UPDATE releases SET status = 'published', published_at = ? WHERE id = ?`)
      .bind(publishedAt, row.id),
  );
  await db.batch(updates);

  const refreshed = (await loadAssets(db, [row.id])).get(row.id) ?? [];
  await promotePointerAssets(db, bucket, row.app_id, row.id, row.category, row.channel, refreshed);
  return toReleaseRecord({ ...row, status: "published", published_at: publishedAt }, refreshed);
}

/**
 * 需要「固定地址」的附属文件：Tauri 自动更新清单与一键安装脚本。
 *
 * 客户端与用户手里的是不带版本号的地址（`/<app>/desktop/updater.json`、
 * `/<app>/desktop/install.sh`），而发布产物本身是版本化归档的。提交发布时把最新
 * 稳定版里的这几个文件复制到固定键上，固定地址因此永远指向当前线上版本。
 */
const POINTER_ASSETS: Record<string, string> = {
  "updater.json": "desktop/updater.json",
  "install.sh": "desktop/install.sh",
  "install.ps1": "desktop/install.ps1",
};

async function promotePointerAssets(
  db: D1Database,
  bucket: R2Bucket,
  app: string,
  releaseId: string,
  category: ReleaseCategory,
  channel: ReleaseChannel,
  assets: AssetRow[],
): Promise<void> {
  const pointers = assets.filter((asset) => POINTER_ASSETS[asset.file_name]);
  if (pointers.length === 0) return;

  // 只有「当前最新的稳定版」才配覆盖固定地址：补发一个旧版本不能把线上更新清单改回去。
  const newest = (await listPublishedReleases(db, app))
    .filter((record) => record.category === category && record.channel === "stable")
    .toSorted((a, b) => compareSemver(a.version, b.version))
    .at(-1);
  if (newest?.id !== releaseId) return;

  for (const asset of pointers) {
    const source = await bucket.get(asset.object_key);
    if (!source) continue;
    // 固定地址的文件都很小（清卐几 KB、脚本几十 KB），直接取全量比流转发更省心。
    const body = await source.arrayBuffer();
    await bucket.put(`${app}/${POINTER_ASSETS[asset.file_name]}`, body, {
      httpMetadata: { contentType: asset.content_type },
    });
  }
}

export async function yankRelease(
  db: D1Database,
  app: string,
  releaseId: string,
): Promise<ReleaseRecord> {
  const row = await db
    .prepare("SELECT * FROM releases WHERE id = ? AND app_id = ?")
    .bind(releaseId, app)
    .first<ReleaseRow>();
  if (!row) {
    throw new RecordError(`release ${releaseId} not found for app ${app}`, {
      status: 404,
      code: "not_found",
    });
  }

  if (row.status !== "yanked") {
    await db.prepare("UPDATE releases SET status = 'yanked' WHERE id = ?").bind(row.id).run();
  }

  const assets = (await loadAssets(db, [row.id])).get(row.id) ?? [];
  return toReleaseRecord({ ...row, status: "yanked" }, assets);
}

/** 某应用已上架的全部版本（含 assets），按发布时间倒序。 */
export async function listPublishedReleases(db: D1Database, app: string): Promise<ReleaseRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM releases
       WHERE app_id = ? AND status = 'published'
       ORDER BY published_at DESC`,
    )
    .bind(app)
    .all<ReleaseRow>();

  const rows = results ?? [];
  const assets = await loadAssets(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => toReleaseRecord(row, assets.get(row.id) ?? []));
}

/** 供下载页/路由使用的便捷视图：只看面向用户的安装包。 */
export function primaryAssets(release: ReleaseRecord): ReleaseAssetRecord[] {
  return release.assets.filter((asset) => asset.primary && asset.platform !== "updater");
}

/** 供路由层复用：从环境里取 D1 与 R2，缺失时给出明确错误。 */
export function requireStore(env: Env): { db: D1Database; bucket: R2Bucket } {
  if (!env.DOWNLOAD_ANALYTICS) {
    throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
      status: 503,
      code: "invalid_request",
    });
  }
  if (!env.RELEASE_BUCKET) {
    throw new RecordError("R2 binding RELEASE_BUCKET is missing", {
      status: 503,
      code: "invalid_request",
    });
  }
  return { db: env.DOWNLOAD_ANALYTICS, bucket: env.RELEASE_BUCKET };
}
