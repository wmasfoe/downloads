# Inkpoint 分发迁移与回滚

## 新 Worker 部署与域名切换

以下域名切换步骤记录历史迁移顺序。当前 `downloads.jiaqi.im` 和 `download.jiaqi.im` 均为生产 `downloads` 的 Custom Domain。若将来需要分流或回切任一域名，先暂停 [桌面机器发布](desktop-publish-service.md)，重新核对两个公开数据源与预检结果后再恢复发布。

1. 生产交接前核对 Cloudflare 账户、`inkpoint-distribution` 正在服务的 Worker 版本、域名绑定、`inkpoint-releases` 桶和 `inkpoint-download-analytics` 库。记录可回滚的 Worker 版本，确认 D1、R2 快照可恢复，并约定切换和回滚窗口。本次本地验收基线为 downloads `6564210` 和 md-editor `28136e3`。历史 Actions 存在凭证缺失时跳过部署的成功运行，生产部署版本须由运维在 Cloudflare 核实。[历史部署运行](https://github.com/wmasfoe/downloads/actions/runs/46607282966)
2. 按 [Worker 双环境部署](worker-deployment.md) 启用 staging 和 production。合并到 `main` 部署测试 Worker `downloads-staging`。只有推送严格的 `worker-vX.Y.Z` 新标签，且标签提交已经在 `main` 上，才可申请生产部署。完成资源、备份和旧版 D1 兼容性核对后审批。工作流先迁移共享 D1，再部署新 Worker `downloads`。确认它绑定步骤 1 的资源，并保持无自定义域、无公开 `workers.dev` 或版本 URL。旧 Worker 和旧域继续直接服务。
3. 域名和发布端切换单独安排维护窗口。切换前暂停发版和旧发布端，确认候选 Worker 的历史兼容性。先验证 `downloads.jiaqi.im` 的 TLS、路由和相同后端，旧客户端和脚本继续在 `https://download.jiaqi.im` 直接响应。完成新域服务和旧域同源兼容交接后，SDK 生产写入才切到 `https://downloads.jiaqi.im` 的 `inkpoint`。切换前发布管道默认为 legacy。按 [发布权限与版本预检](worker-publish-permissions.md) 验证并轮换凭证。

## 部署预检

1. 在候选 SHA 执行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm lint`，以及 CI 中的 Worker 本地打包和 staging／production `--dry-run`。用本地合成凭证、独立 D1／R2 和临时签名复验双域请求。通过本地同名 `inkpoint` 应用触发与生产相同的桌面检查。
2. 获准后，远端 staging 验收的唯一写目标是 `https://downloads-staging.lijq1103.workers.dev`，应用为 `inkpoint-staging`，使用独立 D1、R2 与临时签名。隔离应用演练 SDK、权限、R2 PUT 和错误重试；生产专用的 `inkpoint` 完整性门槛用本地同名应用验证。核对即将部署的 R2 桶、D1 标识、Migration `0004` 和 `0005` 已应用，确认读写均指向同一环境的资源。
3. 冻结旧 R2 版本落盘写入。导出 D1 与 R2 版本清单，核对拟发坐标在旧 R2 history、version、updater 与版本前缀中未占用，并盘点已有的 D1 published／yanked 桌面记录。对计划参与回滚的已有 stable 验证完整性；遇到无法确认的存量版本，暂停交接。使用发布端同一 `publish` 令牌调用预检，再按同一坐标登记。若 GitHub 已先发且版本未被旧 R2 占用，预检和登记仍能继续；任一 `409` 或 `5xx` 均停止。
4. 切换前决定是否按 [桌面回退基线手册](inkpoint-desktop-baseline.md) 明确批准一个经验证的历史 stable。执行最后一个常规 stable 撤回的两种演练，分别验证无审批时固定入口关闭，以及批准后完整预期快照接管。撤回的版本在两域的 canonical 和旧版直链、history 都须隐藏。

## 历史核对与首发门槛

- 在写入第一条正式发布记录前，导出 `inkpoint/releases.json`、`inkpoint/version.json`、`inkpoint/desktop/updater.json`、`inkpoint/desktop/install.sh`、`inkpoint/desktop/install.ps1`，以及 AI 清单、签名和版本化对象键清单。记录每个关键对象的长度和摘要，保存已发布客户端可访问的 URL、各平台、版本及指针关系。
- 对空库和含旧 `releases`、`release_assets` 及统计记录的库分别预演 D1 迁移。`0004_release_upload_generations.sql` 追加代次字段，`0005_inkpoint_desktop_baselines.sql` 追加基线标记和 R2 对象版本。已发布记录保留原 ID 和对象键。存量草稿必须重新登记以换取新 ID 和暂存上传地址，但已证实被旧 Inkpoint 占用的坐标需要改版，既有草稿依旧只能让出有公开证据的旧资产。切换前暂停旧发布端并等旧上传地址过期，或先确认旧上传权限已撤销。迁移本身不会撤销已经签发的旧上传地址。
- 将旧 HTTP 返回与候选 Worker 的返回按版本、分类、平台和文件逐项比较。检查历史列表和旧版本详情、移动端最后发布版本、二进制直链、各端 latest、安装脚本、插件及历史入口。旧对象能直接下载只证明字节仍可访问。目录和版本 API 仍需核对历史与新记录的合并结果。
- 如果旧桶只保留 `inkpoint/android/latest.apk` 且没有 Android 版本元数据，首个 stable 草稿和 beta 发布期间，两个域的 Android latest 及别名继续返回旧包。首个 stable 发布完成后接管这些入口，撤回最后一个可用 stable 后入口返回 `404`。
- 首次正式试发前在隔离环境验证完整签名套件、实际 R2 PUT、同代重试、撤回、频道隔离和固定 updater、脚本指针的一致性。每次 Inkpoint desktop stable 上线前均验证十个 updater 键、六组带签名的 payload、DMG 与两份安装脚本。用临时签名复验缺 Linux `.sig`、把另一组 payload 的签名放入 sidecar、只登记 DMG、错误版本／域／架构、部分 PUT 和并发完成。用终端客户端信任的公钥对实际成品逐个验签。预发布显式指定 `beta`，并核对其版本化下载与稳定指针。保留 GitHub Release、tap 和 AppImage zsync 的独立发布路径。
- 在两个域预热 history、version、updater、latest 和安装脚本后完成发布，再撤回并重新验证所有入口。公开读取实时核对 D1 状态，绕过旧 Cache API 条目并返回 `no-store`。如需物理清理旧缓存，使用显式 purge 入口。部署切换时在各地区核查实际响应。
- 桌面 updater 保留 `https://raw.githubusercontent.com/wmasfoe/homebrew-tap/main/md-editor-latest.json` 作为独立备用端点。备用清单中的包 URL 应直达可访问的 GitHub Release，并与各平台的签名相配。首端点返回可接受的清单后，缺平台、下载失败或验签失败可能仍停留在首端点。验收需分别模拟首端点不可达、备用源可达，以及首端点已选包的失败场景。[已核对的 tap 清单](https://github.com/wmasfoe/homebrew-tap/blob/8c221516df40e0c9eef7b65d508fa4da273e1961/md-editor-latest.json)

## AI 运行时双域

0.31.1 的迁移策略是固定桌面 updater 主端点 `https://download.jiaqi.im/inkpoint/desktop/updater.json` 和 AI 运行时入口 `https://download.jiaqi.im/inkpoint/ai/runtime/`，继续保留独立的 GitHub tap updater 备用端点。旧客户端对运行时清单、签名和包执行同源限制，旧域应在原路径直接返回既有清单和签名的原始字节。归档保持旧同源路径和不可变字节。两份核查报告确认的是 v0.31.0 与当时的 md-editor `main`，0.31.1 发版验收时仍需检查实际安装包中写入的端点和验签结果。[旧客户端的清单规则](https://github.com/wmasfoe/md-editor/blob/v0.31.0/apps/desktop/src-tauri/src/local_ai_runtime_pack/manifest.rs#L203-L249)

新域滚动切换须满足以下条件。

1. 预先生成新域专用的 `manifest.json`，将四个平台的归档 URL 精确写为 `https://downloads.jiaqi.im/inkpoint/ai/runtime/<runtimeVersion>/<runtimeVersion>-<platform>.tar.gz`。对这些最终字节签名，生成对应的 `manifest.json.sig`。用目标客户端信任的公钥验证签名，并核对归档长度与摘要。
2. 在 `inkpoint-releases` 上传一对不可变对象，键为 `inkpoint/ai/runtime-manifests/downloads.jiaqi.im/<revision>/manifest.json` 和同目录 `manifest.json.sig`，再通过独立的域名迁移变更，在新域使用的 Worker 部署配置中设置 `AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION` 为该 `revision`。修订只允许以小写 ASCII 字母或数字开头，可跟小写 ASCII 字母、数字、点或连字符。每次换清单对使用新修订并保留上一个修订。归档仍从共享的 `inkpoint/ai/runtime/<runtimeVersion>/<archive>` 读取。
3. 配置前，新域运行时路径返回 404。选择修订后，任一清单对象缺失时两条清单端点均返回 404。Worker 检查新清单对存在并透传字节。同源 URL、包摘要与签名有效性由发布侧和实际客户端验证。两条清单 URL 可独立被缓存，切换修订时按域同时清理需要刷新的清单和签名，复核客户端重试和多地区响应。
4. 在两个域对已部署版本实测清单对字节、验签、`HEAD` 元数据、四个平台的归档下载与 `Range` 续传。通过后才让支持新域的新版客户端逐步采用新域。旧域继续服务存量客户端。运行时发布与桌面 updater 的 GitHub/tap 回退是两条独立路径，运行时 Worker 只读 R2。

清单含 `max-age=60` 和 `s-maxage=600`，版本化归档含 `immutable`。切换或回滚前按完整 URL 对两个域的可变入口做缓存失效，包括两个运行时清单端点、history／version、updater、latest 和安装脚本的实际使用别名。用外部请求核对失效，覆盖不同缓存节点。保持同一路径下的不可变归档字节固定。

## 回滚顺序

1. 暂停新发布、部署工作流和域名调整，登记最后一组一致的发布状态。保留新旧版本化对象和 D1 数据。
2. 若仅回退桌面发布，先用 `yank` 撤回出问题的常规 stable。确认固定入口切到上一个仍公开的 D1 stable 或明确批准的完整快照。无合格候选时保持固定入口关闭，直至有已核验的候选。若只回滚新域运行时，选择上一份已验证的新域清单修订，或取消新域配置并维持旧域直服。已迁到新域的客户端仍需要在其固定域上取得匹配的签名清单和归档。
3. 若需要回滚 Worker 代码，先验证目标版本理解已批准基线的选择规则、撤回墓碑及发布权限。旧 Worker 可能忽略新增基线标记，或使撤回的旧对象重新可达。没有兼容的代码版本时保持发布接口暂停，先按同一快照核对旧 Worker 能读取的 R2 键、历史清单、updater、脚本、tap 和运行时签名。保留 D1 的追加字段、已撤回记录和不可变对象，避免用旧历史覆盖撤回状态。桌面 updater 一般只接受更高版本，已升级客户端需要自己的降级流程。
4. 按完整 URL 清理两域相关缓存并逐项验收，确认历史、latest、安装、独立 tap、运行时下载和签名都与预期版本一致，再恢复单一部署来源和发版。

## 验证范围

CI 可从 PR 本地打包 Worker。生产部署工作流要求受保护的标签推送和生产环境审批，缺任一部署凭据或 D1 目标无法核实时会在写入前失败。Cloudflare 实际版本、生产 D1／R2 内容、真实发行包验签和地区网络表现属于独立的切换验收。
