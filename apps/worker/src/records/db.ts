/**
 * @file db.ts
 * @description D1 行类型与行 → 领域对象的映射，以及发布记录层共用的错误类型。
 *
 * 只在这一层出现列名快照；上层（路由、清单构建）只碰领域对象，
 * 改列名时编译器会把所有读取点标出来。
 */

import type {
  AssetArch,
  ReleaseAssetRecord,
  ReleaseCategory,
  ReleaseChannel,
  ReleasePlatform,
  ReleaseRecord,
} from "@jiaqili/downloads-contract";

export interface AppRow {
  id: string;
  display_name: string;
  homepage_url: string | null;
  repository: string | null;
  created_at: string;
}

export interface TokenRow {
  id: string;
  app_id: string;
  name: string | null;
  token_hash: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface ReleaseRow {
  id: string;
  app_id: string;
  version: string;
  category: ReleaseCategory;
  channel: ReleaseChannel;
  status: "draft" | "published" | "yanked";
  tag_name: string | null;
  release_notes_url: string | null;
  notes: string | null;
  created_at: string;
  published_at: string | null;
}

export interface AssetRow {
  release_id: string;
  file_name: string;
  object_key: string;
  platform: ReleasePlatform;
  arch: AssetArch;
  content_type: string;
  size_bytes: number;
  sha256: string | null;
  is_primary: number;
  created_at: string;
}

/** 发布记录层抛出的、可直接映射为 HTTP 状态码的错误。 */
export class RecordError extends Error {
  readonly status: number;
  readonly code: "conflict" | "forbidden" | "not_found" | "invalid_request" | "upload_incomplete";

  constructor(
    message: string,
    options: {
      status: number;
      code: RecordError["code"];
    },
  ) {
    super(message);
    this.name = "RecordError";
    this.status = options.status;
    this.code = options.code;
  }
}

export function toReleaseRecord(row: ReleaseRow, assets: AssetRow[]): ReleaseRecord {
  return {
    id: row.id,
    app: row.app_id,
    version: row.version,
    category: row.category,
    channel: row.channel,
    status: row.status,
    notes: row.notes ?? undefined,
    releaseNotesUrl: row.release_notes_url ?? undefined,
    tagName: row.tag_name ?? undefined,
    createdAt: row.created_at,
    publishedAt: row.published_at ?? undefined,
    assets: assets.map(toAssetRecord),
  };
}

export function toAssetRecord(row: AssetRow): ReleaseAssetRecord {
  return {
    fileName: row.file_name,
    objectKey: row.object_key,
    platform: row.platform,
    arch: row.arch,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256 ?? undefined,
    primary: row.is_primary === 1,
  };
}

/** 生成短 ID：D1 没有 autoincrement 语义的字符串主键，用加密随机数保证不可猜测。 */
export function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${prefix}_${hex}`;
}
