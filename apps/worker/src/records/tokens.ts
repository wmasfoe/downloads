/**
 * @file tokens.ts
 * @description 发布令牌的签发与校验。库中只保存 sha256，明文只在签发时返回一次。
 *
 * 权限模型刻意保持最小：
 * - `ADMIN_TOKEN`（Worker secret）只用于引导——注册应用、签发/吊销令牌；
 * - 每个应用持有自己的发布令牌，**不能**操作其他应用，也不具备注册应用的权限。
 * 这样某个应用的 CI 凭证泄漏时，影响面被限制在它自己的发布历史里。
 */

import { TOKEN_PREFIX } from "@inkpoint/downloads-contract";
import type { Env } from "../types.ts";
import type { TokenRow } from "./db.ts";
import { newId, RecordError } from "./db.ts";

type Scope = "publish" | "read" | "purge";
const VALID_SCOPES = new Set<string>(["publish", "read", "purge"]);

function parseScopes(scopes: string): Set<string> {
  return new Set(
    scopes
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean),
  );
}

export interface TokenRecord {
  id: string;
  appId: string;
  name?: string;
  scopes: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface MintedToken {
  record: TokenRecord;
  /** 明文令牌，只在此刻返回一次。 */
  token: string;
}

export type AuthResult =
  | { ok: true; tokenId: string }
  | { ok: false; status: number; code: "unauthorized" | "forbidden"; message: string };

/** 32 字节随机数的 base64url，不带 padding。 */
function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `${TOKEN_PREFIX}${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function mintToken(
  db: D1Database,
  appId: string,
  options: { name?: string; scopes?: string } = {},
): Promise<MintedToken> {
  const scopes =
    typeof options.scopes === "string" ? parseScopes(options.scopes) : new Set(["publish"]);
  if (
    (options.scopes !== undefined && typeof options.scopes !== "string") ||
    scopes.size === 0 ||
    [...scopes].some((scope) => !VALID_SCOPES.has(scope))
  ) {
    throw new RecordError("scopes must contain publish, read, or purge", {
      status: 400,
      code: "invalid_request",
    });
  }
  const token = randomToken();
  const record: TokenRecord = {
    id: newId("tok"),
    appId,
    name: options.name,
    scopes: [...scopes].join(","),
    createdAt: new Date().toISOString(),
  };

  await db
    .prepare(
      `INSERT INTO api_tokens (id, app_id, name, token_hash, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      record.id,
      record.appId,
      record.name ?? null,
      await hashToken(token),
      record.scopes,
      record.createdAt,
    )
    .run();

  return { record, token };
}

export async function listTokens(db: D1Database, appId: string): Promise<TokenRecord[]> {
  const { results } = await db
    .prepare(`SELECT * FROM api_tokens WHERE app_id = ? ORDER BY created_at DESC`)
    .bind(appId)
    .all<TokenRow>();
  return (results ?? []).map(toTokenRecord);
}

export async function revokeToken(
  db: D1Database,
  appId: string,
  tokenId: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND app_id = ? AND revoked_at IS NULL`,
    )
    .bind(new Date().toISOString(), tokenId, appId)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

function toTokenRecord(row: TokenRow): TokenRecord {
  return {
    id: row.id,
    appId: row.app_id,
    name: row.name ?? undefined,
    scopes: row.scopes,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
  };
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * 校验发布令牌。令牌必须属于请求路径里的应用：跨应用复用会返回 403 而不是 401，
 * 便于区分「令牌无效」与「令牌有效但没权限」。
 */
export async function authenticatePublish(
  db: D1Database,
  request: Request,
  appId: string,
  scope: Scope,
  ctx?: ExecutionContext,
): Promise<AuthResult> {
  const token = bearerToken(request);
  if (!token || !token.startsWith(TOKEN_PREFIX)) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: `missing or malformed token (expected ${TOKEN_PREFIX}...)`,
    };
  }

  const row = await db
    .prepare("SELECT * FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(await hashToken(token))
    .first<TokenRow>();

  if (!row) {
    return { ok: false, status: 401, code: "unauthorized", message: "token is invalid or revoked" };
  }

  if (row.app_id !== appId) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: `token belongs to app "${row.app_id}", not "${appId}"`,
    };
  }

  const scopes = parseScopes(row.scopes);
  // The original publish token grants all v1 app operations, including inspect and purge.
  if (!scopes.has("publish") && !scopes.has(scope)) {
    return { ok: false, status: 403, code: "forbidden", message: `token requires ${scope} scope` };
  }

  // 记录使用时间是审计信息，不能阻塞发布请求。
  if (ctx) {
    ctx.waitUntil(
      db
        .prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), row.id)
        .run()
        .catch(() => undefined),
    );
  }

  return { ok: true, tokenId: row.id };
}

/** 管理端令牌校验：长度不等时直接失败，等长时逐字节累积差异（避免提前返回的时序泄漏）。 */
export function authenticateAdmin(env: Env, request: Request): boolean {
  if (!env.ADMIN_TOKEN) return false;
  const provided = bearerToken(request) ?? request.headers.get("X-Admin-Token");
  if (!provided) return false;

  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(env.ADMIN_TOKEN);
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
