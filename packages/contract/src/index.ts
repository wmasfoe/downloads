/**
 * @file index.ts
 * @description 下载中心对外契约的唯一事实来源：读 API 形状、平台分类、发布 API 载荷与路由。
 *
 * Worker（`apps/worker`）与 SDK / CLI（`packages/client`）都从这里取类型，
 * 任何一侧改契约都必须先改本包，否则 CI 的 `typecheck` 会同时报错。
 */

export * from "./manifest.ts";
export * from "./platform.ts";
export * from "./publish.ts";
export * from "./routes.ts";
