# Worker 双环境部署

| GitHub Environment | 触发条件                        | Worker              | D1                            | R2                           | 入口                                      |
| ------------------ | ------------------------------- | ------------------- | ----------------------------- | ---------------------------- | ----------------------------------------- |
| `staging`          | 推送到 `main`                   | `downloads-staging` | `downloads-staging`           | `downloads-staging-releases` | `downloads-staging.lijq1103.workers.dev`  |
| `production`       | 新建 `worker-vX.Y.Z` 标签的推送 | `downloads`         | `inkpoint-download-analytics` | `inkpoint-releases`          | `downloads.jiaqi.im`、`download.jiaqi.im` |

生产的两个 Custom Domain 当前均绑定到同一个 `downloads` Worker。域名在 Cloudflare 单独管理，仓库生成的生产配置保留 `download.jiaqi.im` 作为 `PUBLIC_DOMAIN`，并关闭 `workers.dev` 和版本 URL。部署前在 Cloudflare 核对双域绑定及覆盖路由。独立的 [Inkpoint 桌面机器发布入口](desktop-publish-service.md) 依赖这两个域名继续使用同一生产 Worker。

## 在 GitHub 启用

1. 创建 `staging` 和 `production` 两个 GitHub Environment。在 `staging` 的部署分支和标签规则中只允许 `main` 分支。在 `production` 中只允许 `worker-v*` 标签，配置指定审核者、禁止自审，并关闭管理员绕过保护。保护 `main` 的合并和 CI 检查，禁止强推和删除。
2. 对 `worker-v*` 启用 tag ruleset。把创建权限限给指定发布者，限制更新和删除，并把禁止更新和删除的规则单独设为无绕过。GitHub 会从被推送的 ref 读取工作流，需在启用生产凭据前配置规则和环境审批。审批时核对标签、已合并到 `main` 的提交、staging 验收和备份。
3. 给两个环境分别创建限制在对应 Cloudflare 账户的 API token，授予 Workers Scripts Edit 和 D1 Edit。将下表的值仅存入指定的 GitHub Environment。账户 ID 也通过对应 Environment 读取。CI token 用于 Worker 部署与 D1 迁移。Worker 的 R2 S3 密钥另行配置。Cloudflare 的 Workers 和 D1 编辑权限是账户级。同一账户中的两个 token 可独立轮换，脚本通过固定目标和远端元数据校验防止工作流串用资源。

   | 环境         | Environment secrets                                           | Environment variables                                                                                                                            |
   | ------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `staging`    | `WORKER_STAGING_API_TOKEN`、`WORKER_STAGING_ACCOUNT_ID`       | `STAGING_D1_DATABASE_ID` 填现有 `downloads-staging` 库的 UUID。`STAGING_PUBLIC_DOMAIN` 填 `downloads-staging.lijq1103.workers.dev`，只填主机名。 |
   | `production` | `WORKER_PRODUCTION_API_TOKEN`、`WORKER_PRODUCTION_ACCOUNT_ID` | 生产 D1 UUID 与资源名称沿用仓库既有配置。                                                                                                        |

工作流在无 Cloudflare 凭据的 job 中读取 `main` 的完整 Git 历史，核对事件、标签引用和提交。`X.Y.Z` 为三个无前导零的非负整数。移动标签、SDK 标签、删标、PR、手动 dispatch 和未进入 `main` 的提交均无法进入生产部署 job。受保护的合法 push 使用通过校验的提交 SHA。两套环境共用一个部署并发组，进行中的部署会跑完。GitHub 默认只保留一个等待中的部署 job，后到的可能替换等待中的 job。生产发布者应检查运行状态并按顺序发布。

部署先通过 `pnpm build`、`pnpm typecheck` 和 `pnpm test`，随后才把选中环境的凭据传给部署脚本。脚本按 UUID 做 D1 只读查询并比较 UUID 和库名，对 staging 额外核对账号的 workers.dev 子域。校验失败会在写入前终止。之后用同一份临时 Wrangler 配置做无凭据打包、按 `DOWNLOAD_ANALYTICS` 绑定迁移 D1，再部署 Worker。任一步失败都会停止后续步骤。生产 D1 与旧 Worker 共用，生产 tag 部署时即应用增量迁移。生产改动要保持旧 Worker 可用，备份和兼容性评估在审批前完成。

## 引导新 Worker

1. 在合并启用自动部署前核对 staging 的 Worker、D1、R2 和现有 workers.dev 主机名，完成 staging Environment 配置。首次 staging 部署由 `main` push 引导。使用独立测试应用和数据完成发版、撤回与下载验收。
2. 首次生产部署前记录旧 Worker 版本和域名绑定，核对共享 D1 和 R2，备份 D1（导出并记录 Time Travel 恢复点）和 R2（保存发布指针、签名清单、对象版本或备份及校验摘要）。验证恢复路径和加字段后的旧版本兼容性。由授权发布者给含本工作流的已验收 `main` 提交创建新的 `worker-vX.Y.Z` 标签，再由生产审核者审批。
3. 在 Cloudflare 分别打开 `downloads-staging` 和 `downloads` 的 **Settings → Variables and Secrets**，为各 Worker 设置独立的 `ADMIN_TOKEN`、`HMAC_SALT`、`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY`。S3 token 使用 **Object Read & Write**，资源只选对应的 R2 桶。需要较高 GitHub 拉取配额时配置各自的可选 `GITHUB_TOKEN`。历史生产 Worker 的密钥继续由其自身管理。
4. 通过 staging 入口验证 Worker secret 和对应桶的预签名 PUT。对 `downloads` 核对 Worker 版本和绑定，并在域名切换前用授权的内部入口验收读取和签名。若需要正式试发，按迁移手册保留兼容窗口并提前暂停旧发布端。为每个环境分别签发发布 token，调用时明确指定该环境的 URL。生产测试应使用明确的测试应用及经批准的写入范围。

## 验证与回滚

`apps/worker/wrangler.toml` 使用本地占位资源，供开发、SQLite 迁移和现有 CI dry-run 使用。远端 D1 迁移只由选定环境的部署入口执行。以下本地命令使用示例 staging UUID，并在构建依赖后运行 Wrangler 的两套打包校验。

```bash
pnpm install --frozen-lockfile
pnpm build
STAGING_D1_DATABASE_ID=11111111-aaaa-4aaa-8aaa-111111111111 \
  STAGING_PUBLIC_DOMAIN=downloads-staging.lijq1103.workers.dev \
  pnpm --filter @inkpoint/downloads-worker run deploy staging --dry-run
pnpm --filter @inkpoint/downloads-worker run deploy production --dry-run
pnpm --filter @inkpoint/downloads-worker run db:migrate:local
```

如果 D1 迁移成功而 Worker 部署失败，已提交的增量迁移保留。排查失败后可重跑同一通过审批的部署，Wrangler 会跳过已应用的迁移。生产需要回滚时，先暂停发布和部署，在 Cloudflare 核对 `downloads` 的目标版本后回退 Worker。版本回滚和 D1／R2 恢复是独立动作。只有需要恢复一致数据状态时才按维护窗口和恢复点执行数据回滚，避免覆盖共享库中的后续写入。切换域名后的兼容性和缓存验收见 [Inkpoint 迁移手册](inkpoint-distribution-migration.md)。
