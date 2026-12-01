/**
 * @file apps.ts
 * @description 应用注册表：多应用下载中心里「谁可以发布」的事实来源。
 *
 * 只允许注册过的应用出现在下载页与统计口径里；未注册的应用即使被发了发布令牌也无从产生记录。
 */

import type { Env } from "../types.ts";
import type { AppRow } from "./db.ts";
import { RecordError } from "./db.ts";

export interface AppRecord {
  id: string;
  displayName: string;
  homepageUrl?: string;
  repository?: string;
  createdAt: string;
}

export function getDb(env: Env): D1Database | undefined {
  return env.DOWNLOAD_ANALYTICS;
}

export function dbOrThrow(env: Env): D1Database {
  const db = getDb(env);
  if (!db) {
    throw new RecordError("download center record store is not configured (D1 binding missing)", {
      status: 503,
      code: "invalid_request",
    });
  }
  return db;
}

function toAppRecord(row: AppRow): AppRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    homepageUrl: row.homepage_url ?? undefined,
    repository: row.repository ?? undefined,
    createdAt: row.created_at,
  };
}

export async function listApps(db: D1Database): Promise<AppRecord[]> {
  const { results } = await db.prepare("SELECT * FROM apps ORDER BY created_at ASC").all<AppRow>();
  return (results ?? []).map(toAppRecord);
}

export async function getApp(db: D1Database, id: string): Promise<AppRecord | null> {
  const row = await db.prepare("SELECT * FROM apps WHERE id = ?").bind(id).first<AppRow>();
  return row ? toAppRecord(row) : null;
}

export interface RegisterAppInput {
  id: string;
  displayName?: string;
  homepageUrl?: string;
  repository?: string;
}

/** 应用 id 会进入 URL 与 R2 对象键，必须收紧到安全字符集。 */
const APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export async function registerApp(db: D1Database, input: RegisterAppInput): Promise<AppRecord> {
  if (!APP_ID_PATTERN.test(input.id)) {
    throw new RecordError(
      "app id must be lowercase alphanumeric with dashes, 1-32 characters (e.g. inkpoint)",
      { status: 400, code: "invalid_request" },
    );
  }

  const existing = await getApp(db, input.id);
  if (existing) return existing;

  const createdAt = new Date().toISOString();
  const record: AppRecord = {
    id: input.id,
    displayName: input.displayName ?? input.id,
    homepageUrl: input.homepageUrl,
    repository: input.repository,
    createdAt,
  };

  await db
    .prepare(
      `INSERT INTO apps (id, display_name, homepage_url, repository, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      record.id,
      record.displayName,
      record.homepageUrl ?? null,
      record.repository ?? null,
      record.createdAt,
    )
    .run();

  knownAppIdsCache = null;
  return record;
}

/**
 * 已注册应用 id 的集合，供下载统计做白名单。
 *
 * 走 isolate 级缓存：这是每个下载请求都会查的东西，逐请求打 D1 会白白消耗读配额，
 * 而应用注册是低频操作，60 秒的滞后完全可以接受。
 */
const KNOWN_APPS_TTL_MS = 60_000;
let knownAppIdsCache: { ids: Set<string>; expiresAt: number } | null = null;

export async function knownAppIds(
  db: D1Database | undefined,
  now = Date.now(),
): Promise<Set<string>> {
  if (!db) return new Set();
  if (knownAppIdsCache && knownAppIdsCache.expiresAt > now) return knownAppIdsCache.ids;

  const { results } = await db.prepare("SELECT id FROM apps").all<{ id: string }>();
  const ids = new Set((results ?? []).map((row) => row.id));
  knownAppIdsCache = { ids, expiresAt: now + KNOWN_APPS_TTL_MS };
  return ids;
}

/** 测试用：清空 isolate 缓存，避免用例之间互相污染。 */
export function resetKnownAppIdsCache(): void {
  knownAppIdsCache = null;
}
