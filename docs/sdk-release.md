# SDK 发布

`@jiaqili/downloads-contract` 和 `@jiaqili/downloads` 通过 Changesets 的 `fixed` 配置同步版本及各自的 `CHANGELOG.md`。改动任一包时运行 `pnpm exec changeset`，选择受影响的包和版本增量，把生成的 Markdown 随功能 PR 提交。只有 SDK 发布计划包含版本变更时，`main` 才会创建或更新 Release PR。该 PR 由 Changesets 生成版本、changelog 和同步后的 pnpm 锁文件。

## 首次引导两个 0.1.0

1. 等包含初始 SDK 的提交进入 `main`，在该提交上确认两个包都仍为 `0.1.0`。由拥有 npm `@jiaqili` scope 和两个包发布权限的维护者执行首次发布。如果某个包已经存在，先核对维护者权限和对应版本，再处理尚未发布的包。首次引导使用维护者本地的 npm 登录和 2FA。[npm scope 与可见性](https://docs.npmjs.com/package-scope-access-level-and-visibility)
2. 从干净的 `main` checkout 使用 `.node-version` 指定的 Node 运行以下命令。发布前确认两个 tarball，先发布契约，再发布依赖同版契约的 SDK。

   ```sh
   pnpm install --frozen-lockfile
   pnpm build:packages
   sdk_tarballs=$(mktemp -d)
   node scripts/sdk-release-artifacts.mjs pack "$sdk_tarballs" 0.1.0
   npm login --registry=https://registry.npmjs.org
   npm publish "$sdk_tarballs/downloads-contract.tgz" --access=public --registry=https://registry.npmjs.org &&
     npm publish "$sdk_tarballs/downloads.tgz" --access=public --registry=https://registry.npmjs.org
   npm view @jiaqili/downloads-contract@0.1.0 version --registry=https://registry.npmjs.org
   npm view @jiaqili/downloads@0.1.0 version --registry=https://registry.npmjs.org
   ```

3. 在 GitHub 仓库中为发布任务创建 `npm-sdk` environment，并把 deployment branches 限为 `main`。在 npmjs.com 的两个包各自的 Settings 中添加 GitHub Actions Trusted Publisher，开启直接 `npm publish` 权限。填入以下值，再安排首次自动发布。npm 要求新配置信任关系在两天内通过第一次成功发布完成绑定。过期时删除并重建该信任关系，再重跑发布任务。[npm Trusted Publishing 设置](https://docs.npmjs.com/trusted-publishers/#configuring-trusted-publishing) · [信任关系有效期](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)

   | npm 字段             | 值                |
   | -------------------- | ----------------- |
   | Organization or user | `wmasfoe`         |
   | Repository           | `downloads`       |
   | Workflow filename    | `sdk-release.yml` |
   | Environment name     | `npm-sdk`         |

   GitHub Actions 中的显示名称是 **SDK release**。发布运行在 GitHub 托管 runner 上，只有 `publish` job 持有 OIDC 权限。npm CLI 由 `.node-version` 固定的 Node 提供，发布凭据由 npm 在运行时通过 OIDC 获取。

## 启用自动 Release PR

当前仓库默认的 `GITHUB_TOKEN` 无法开 PR。由仓库维护者创建一个只安装到 `wmasfoe/downloads` 的 GitHub App，给它 **Contents: Read and write** 和 **Pull requests: Read and write** 两项 repository 权限。在仓库 Actions 中设置变量 `SDK_RELEASE_APP_CLIENT_ID`、`SDK_RELEASE_APP_BOT`（App 的 PR 作者登录名，格式如 `downloads-release[bot]`），以及 secret `SDK_RELEASE_APP_PRIVATE_KEY`。版本任务用它换取该仓库的短期 installation token，由 App 创建和更新 `changeset-release/main` PR。保留该分支给 Changesets，审核并合入该 PR 的工作由维护者完成。

GitHub App 推送和开 PR 会正常触发现有 PR CI。若团队将来改用默认 `GITHUB_TOKEN`，需先由仓库或组织管理员允许 GitHub Actions 创建 PR，并处理 GitHub 对此类 PR 工作流的审批要求。由默认令牌触发的普通 `push` 工作流也会被 GitHub 抑制。当前工作流通过 App 创建 PR，并通过维护者合入产生的 `main` push 启动发布校验。[GitHub 工作流触发规则](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow)

## 验证与重试

发布跟随 `main` 上 Release PR 的合入提交。工作流核对 PR 来源和已配置的 App 作者、合入前后的两个包版本、消费的 changeset 及两份 changelog，再通过冻结锁文件安装、构建、类型检查、测试和 lint。`pnpm pack` 生成并验证两个 tarball，把 `workspace:*` 解析为对同版契约包的精确依赖。发布按契约、SDK 的顺序进行。此流程的 GitHub 产物为 Release PR 和工作流 tarball，Worker 的 `worker-vX.Y.Z` 标签由其独立流程管理。

如果发布中途失败，在原来的 **SDK release** run 修复配置后重跑失败任务。发布器会校验 npm 上已存在版本的 tarball 完整性并跳过匹配的版本，契约成功、SDK 失败时只补发 SDK。如果同版 tarball 内容不同，先检查 npm 包维护权限和原始 run 的产物。发布队列中被后续 run 取代的任务可从原始 run 重跑。若 tarball 已过期但仍在 GitHub 的重跑期限内，重跑整个工作流会从原合入 SHA 重新打包。

本地可运行 `pnpm test:sdk-release` 执行发布门禁、tarball 内容、顺序和重试的测试，发布测试使用模拟 registry 和发布器。
