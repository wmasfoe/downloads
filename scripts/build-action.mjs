/**
 * @file build-action.mjs
 * @description 把 Action 入口和 CLI 共用的发布命令打成单文件 `action/publish.mjs`。
 *
 * 为什么打包而不是让 action 现装依赖：action 在别人的 CI 里跑，`pnpm install`
 * 会引入分钟级的额外耗时和网络失败面；单文件产物既快又锁定了实际执行的代码。
 * 契约包通过 `alias` 直接指向 TS 源码，因此本脚本不依赖 workspace 的构建顺序。
 */

import { build } from "esbuild";

const OUT_FILE = "action/publish.mjs";

await build({
  entryPoints: ["action/run.ts"],
  outfile: OUT_FILE,
  bundle: true,
  platform: "node",
  target: "node22.18",
  format: "esm",
  legalComments: "none",
  alias: {
    "@jiaqili/downloads-contract": "./packages/contract/src/index.ts",
  },
  banner: {
    js: "// 由 scripts/build-action.mjs 生成，请勿手改。改动后请运行 pnpm build:action。",
  },
  logLevel: "info",
});
