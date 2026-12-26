# Inkpoint 分发迁移与回滚

## 新 Worker 部署与域名切换

1. 生产交接前核对 Cloudflare 账户、`inkpoint-distribution` 正在服务的 Worker 版本、域名绑定、`inkpoint-releases` 桶和 `inkpoint-download-analytics` 库。记录可回滚的 Worker 版本，确认 D1、R2 快照可恢复，并约定切换和回滚窗口。核查报告以 downloads `499bf353` 和 md-editor `28136e3` 为基线。历史 Actions 存在凭证缺失时跳过部署的成功运行，生产部署版本须由运维在 Cloudflare 核实。[历史部署运行](https://github.com/wmasfoe/downloads/actions/runs/46607282966)
2. 按 [Worker 双环境部署](worker-deployment.md) 启用 staging 和 production。合并到 `main` 部署测试 Worker `downloads-staging`。只有推送严格的 `worker-vX.Y.Z` 新标签，且标签提交已经在 `main` 上，才可申请生产部署。完成资源、备份和旧版 D1 兼容性核对后审批。工作流先迁移共享 D1，再部署新 Worker `downloads`。确认它绑定步骤 1 的资源，并保持无自定义域、无公开 `workers.dev` 或版本 URL。旧 Worker 和旧域继续直接服务。
3. 域名和发布端切换单独安排维护窗口。切换前暂停发版和旧发布端，确认候选 Worker 的历史兼容性。若接入 `downloads.jiaqi.im`，先由运维验证新域的 TLS、路由和相同后端，保留旧域直接响应。SDK 发布使用明确的目标 URL，避免跨域跳转影响 POST 和授权头。

## 历史核对与首发门槛

- 在写入第一条正式发布记录前，导出 `inkpoint/releases.json`、`inkpoint/version.json`、`inkpoint/desktop/updater.json`、`inkpoint/desktop/install.sh`、`inkpoint/desktop/install.ps1`，以及 AI 清单、签名和版本化对象键清单。记录每个关键对象的长度和摘要，保存已发布客户端可访问的 URL、各平台、版本及指针关系。
- 对空库和含旧 `releases`、`release_assets` 及统计记录的库分别预演 D1 迁移。`0004_release_upload_generations.sql` 为现有表追加字段，已发布记录保留原 ID 和对象键，存量草稿必须重新登记以换取新 ID 和暂存上传地址。切换前暂停旧发布端并等旧上传地址过期，或先确认旧上传权限已撤销。迁移本身不会撤销已经签发的旧上传地址。
- 将旧 HTTP 返回与候选 Worker 的返回按版本、分类、平台和文件逐项比较。检查历史列表和旧版本详情、移动端最后发布版本、二进制直链、各端 latest、安装脚本、插件及历史入口。旧对象能直接下载只证明字节仍可访问。目录和版本 API 仍需核对历史与新记录的合并结果。
- 如果旧桶只保留 `inkpoint/android/latest.apk` 且没有 Android 版本元数据，首个 stable 草稿和 beta 发布期间，两个域的 Android latest 及别名继续返回旧包。首个 stable 发布完成后接管这些入口，撤回最后一个可用 stable 后入口返回 `404`。
- 首次正式试发前在隔离环境验证完整签名套件、真实 R2 PUT、发布重试、撤回、频道隔离和固定 updater、脚本指针的一致性。预发布显式指定 `beta`，并核对其版本化下载与稳定指针。保留 GitHub Release、tap 和 AppImage zsync 的独立发布路径。
- 在两个域预热 history、version、updater、latest 和安装脚本后完成发布，再撤回并重新验证所有入口。公开读取会实时核对 D1 状态，记录驱动响应带 `no-store`。旧缓存条目的清理由两个域的实际请求验证，部署切换时还须在各地区核查缓存。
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
2. 回到已记录的兼容 Worker 版本，保持该版本能读取原 R2 键。如果只回滚新域运行时，选择上一份已验证的新域清单修订，或取消新域配置并维持旧域直服。已迁到新域的客户端仍需要在其固定域上取得匹配的签名清单和归档。
3. 恢复同一发布状态的 R2 history、version、updater、安装脚本、tap 清单和安装包引用，再恢复相匹配的运行时清单及签名原字节。旧 Worker 可以保留新增的 D1 字段。新记录指向 Worker 独享的对象键，如果回滚目标只读旧键，需要先把选定版本的文件和指针写到回滚目标可读的键并核对摘要。桌面 updater 一般只接受更高版本，已升级客户端需要自己的降级流程。
4. 按完整 URL 清理两域相关缓存并逐项验收，确认历史、latest、安装、独立 tap、运行时下载和签名都与预期版本一致，再恢复单一部署来源和发版。

## 验证范围

CI 可从 PR 本地打包 Worker。生产部署工作流要求受保护的标签推送和生产环境审批，缺任一部署凭据或 D1 目标无法核实时会在写入前失败。Cloudflare 实际版本、生产 D1／R2 内容、真实发行包验签和地区网络表现属于独立的切换验收。
