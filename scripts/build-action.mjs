/**
 * @file build-action.mjs
 * @description 把 CLI 打成单文件 `action/publish.mjs`，供 composite action 直接执行。
 *
 * 为什么打包而不是让 action 现装依赖：action 在别人的 CI 里跑，`pnpm install`
 * 会引入分钟级的额外耗时和网络失败面；单文件产物既快又锁定了实际执行的代码。
 * 契约包通过 `alias` 直接指向 TS 源码，因此本脚本不依赖 workspace 的构建顺序。
 */

import { build } from "esbuild";

const OUT_FILE = "action/publish.mjs";

await build({
  entryPoints: ["packages/client/src/cli.ts"],
  outfile: OUT_FILE,
  bundle: true,
  platform: "node",
  // GitHub 托管 runner 默认 Node 20，产物必须能在那上面跑。
  target: "node20",
  format: "esm",
  legalComments: "none",
  alias: {
    "@inkpoint/downloads-contract": "./packages/contract/src/index.ts",
  },
  banner: {
    js: "// 由 scripts/build-action.mjs 生成，请勿手改。改动后请运行 pnpm build:action。",
  },
  logLevel: "info",
});
