/**
 * @file d1.ts
 * @description 测试用 D1 替身：用 `node:sqlite` 跑真实 SQL，而不是手写 mock。
 *
 * 为什么不用手写 mock：发布记录的正确性几乎全在 SQL 语义里（UNIQUE 冲突、upsert、
 * `IN (?)` 的批量绑定、`changes` 计数）。把这些行为 mock 掉等于在测假实现，
 * 而 `node:sqlite` 是 Node 内置模块，零依赖就能拿到真实 SQLite。
 *
 * 只实现当前代码实际用到的 D1 子集；新增用法时请同步扩展这里，而不是改生产代码去迁就测试。
 */

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { fileURLToPath } from "node:url";

// `sqlite` 目前还不在 Node 的 `builtinModules` 列表里，vite-node 会把它当普通包去解析并失败。
// 用 createRequire + 变量说明符绕开静态解析（类型仍然来自 @types/node）。
const requireBuiltin = createRequire(import.meta.url);
const SQLITE_SPECIFIER = "node:sqlite";
const { DatabaseSync } = requireBuiltin(SQLITE_SPECIFIER) as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

export type SqlValue = string | number | null;

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../migrations");

interface RunResult {
  success: true;
  meta: { changes: number };
}

class FakeStatement {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly sql: string,
    private readonly params: SqlValue[] = [],
  ) {}

  bind(...values: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, values as SqlValue[]);
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    return (column ? row[column] : row) as T;
  }

  async all<T>(): Promise<{ results: T[]; success: true; meta: { changes: number } }> {
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results, success: true, meta: { changes: 0 } };
  }

  async run(): Promise<RunResult> {
    return this.runSync();
  }

  runSync(): RunResult {
    const result = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

class FakeD1 {
  constructor(private readonly db: SqliteDatabase) {}

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this.db, sql);
  }

  async batch(statements: FakeStatement[]): Promise<RunResult[]> {
    this.db.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.runSync());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 直接执行 SQL，供测试预置数据或断言。 */
  exec(sql: string): void {
    this.db.exec(sql);
  }
}

/** 建一个内存库并跑完全部 migration，返回可直接当 `D1Database` 用的实例。 */
export function createTestD1(): D1Database & { exec(sql: string): void } {
  const db = new DatabaseSync(":memory:");

  // 按文件名顺序执行 migration，与 `wrangler d1 migrations apply` 的顺序一致。
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .toSorted();

  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }

  return new FakeD1(db) as unknown as D1Database & { exec(sql: string): void };
}

/** 常用的种子数据：注册一个应用，省得每个用例都写一遍。 */
export function seedApp(db: D1Database & { exec(sql: string): void }, id = "inkpoint"): void {
  db.exec(
    `INSERT INTO apps (id, display_name, created_at) VALUES ('${id}', 'Inkpoint', '2026-01-01T00:00:00Z')`,
  );
}
