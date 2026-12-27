# Inkpoint 桌面回退基线

桌面 stable 的固定入口优先选择仍公开的常规 D1 stable 记录。管理员明确批准后，历史 stable 快照可在没有常规 stable 可选时提供回退。批准本身可使该快照接管固定入口，首次批准安排在维护窗口。未经批准的旧 R2 历史和 GitHub 回源仍可作为历史读源，但在已接管的桌面 stable 全部撤回后不会自动变成当前版本。D1 撤回状态同时约束版本化直链、history 和固定入口。

## 批准前验证

1. 选一个由 Inkpoint 旧公开历史或指针确认的正式桌面版本，在独立目录准备完整快照。保存版本、来源和每个文件的 SHA-256。若同版本已有 D1 发布或撤回记录，改选合格版本。已有单条草稿可由审批事务替换，草稿 ID 及上传代次同时失效。
2. 核对 DMG、`install.sh`、`install.ps1` 和 `updater.json`，以及下表六组 payload 和相邻 `.sig`。每组别名共享该组 payload。清单 URL 和脚本中的 URL 应指向两个正式分发域之一的 `/inkpoint/desktop/<version>/<fileName>`。安装脚本用 md-editor 现有生成器生成，脚本内版本和下载 SHA-256 要匹配快照。

   | Updater 平台键                            | 同批目标                |
   | ----------------------------------------- | ----------------------- |
   | `darwin-aarch64`、`darwin-aarch64-app`    | ARM64 `.app.tar.gz`     |
   | `windows-x86_64`、`windows-x86_64-nsis`   | x64 NSIS 安装器或更新包 |
   | `linux-x86_64`、`linux-x86_64-appimage`   | x64 AppImage            |
   | `linux-aarch64`、`linux-aarch64-appimage` | ARM64 AppImage          |
   | `linux-x86_64-deb`                        | x64 deb                 |
   | `linux-aarch64-deb`                       | ARM64 deb               |

   含 Windows ARM64 的快照还需检查 `windows-aarch64`、`windows-aarch64-nsis`、相邻签名和 PowerShell 的 ARM64 URL 与摘要。

3. 用目标桌面客户端内置的 Tauri 公钥和相同验签实现，逐个验证清单内的签名能验证最终 payload 字节，确认清单与 `.sig` 的去首尾空白文本一致。旧 R2 可能没有独立 Linux `.sig`，应从已核实的发行归档或已验签的归档清单获取匹配签名，并重新对最终字节验签。缺少可信完整套件时停止审批。Worker 会检查同批 `.sig`、拒绝同一个签名分配到不同 payload 字节，并校验 URL、版本、平台及脚本摘要。必须保留发布端和基线预检的公钥验签结果。

## 导入与批准

1. 在拟审批的隔离 R2 环境，用运维授权把已核验的文件放在 `release-baseline-imports/inkpoint/desktop/<version>/<fileName>`。不要覆盖旧分发对象或 `release-objects/` 下的对象。导入目录不可经公开下载路由访问。
2. 用管理员 Bearer 请求 `POST /api/admin/apps/inkpoint/desktop-baselines`，传入 `version` 和包含所有文件的 `assets` 数组。可提供 `tagName`、`releaseNotesUrl` 和 `notes`。选用以下一种模式。

   - **复制**。省略 `mode` 或使用 `"mode":"copy"`。每项传 `{"fileName":"…","sha256":"…"}`。Worker 在流式复制时计算 SHA-256，并与审批前记录的可信摘要比对。
   - **复用**。显式使用 `"mode":"reuse"`。每项传 `{"fileName":"…","sha256":"…","sizeBytes":123,"objectVersion":"…"}`。先按下面的流程从同一 R2 环境独立验字节。Worker 核对 R2 HEAD 的版本、长度和已有的原生 SHA-256，按同一版本读取清单、脚本和签名。D1 按文件固定导入对象的版本，导入对象保留原位。

3. 两种模式均在一个 D1 事务中提交版本与文件。期待 `201` 并记录响应的 `release.id`。若响应中断，用管理员 `GET` 同路径核对结果和摘要。`409` 表示已有发布、撤回或并发变更。复用时如收到 `upload_incomplete`，重新读取并比对相关导入文件的完整字节、版本和可信摘要后才能重试。

## 复用时独立验字节

1. 从可信发行归档和验签记录生成所有文件的清单，记录准确文件名、字节长度和 64 位十六进制 SHA-256。对于已完整导入的 `0.32.1`，核对清单恰好包含获批的 18 个对象。
2. 通过已经核实的环境 HTTPS 域名，对每个文件发送管理员 Bearer `GET /api/admin/apps/inkpoint/desktop-baselines/imports/<version>/<fileName>`。单独进行 URL 路径段编码。凭证从秘密存储注入，在带认证头的请求中关闭重定向，避免把凭证写入 URL、命令历史或验收记录。不要发送 Range，要求 `200`、`Cache-Control: no-store` 和非空 `X-R2-Object-Version`。
3. 对每次响应的完整原始正文流计算 SHA-256 并计数字节；将两者分别与可信清单比较，同时核对 `Content-Length`。审批的 `sha256` 来自可信清单，`objectVersion` 来自这次读取正文的同一响应。任一文件缺失、比对失败或流中断时停止审批。保留可信清单、匹配的长度和对象版本，以及公钥验签证据。
4. 在审批前复核 JSON 的 `mode`、版本和完整文件列表，通过管理员 API 提交。源前缀仍是发布资产的存放位置，纳入与正式发行对象相同的保留策略。

## 检查和撤回

1. 在两个域核对固定 updater、两份脚本、各安装包槽位、version、history、canonical 与旧版直链。对每个实际 payload 检查长度、摘要、签名，以及 `HEAD`／`Range`。有常规 stable 时，先在隔离环境撤回该版本以演练回退。用合成对象修改旧固定 R2 指针，确认批准快照保持一致。缺失、重传或替换快照对象会使该基线退出公开读取。若它是当前候选，固定入口随之关闭。
2. 若批准错误，用管理员请求 `DELETE /api/admin/apps/inkpoint/desktop-baselines/<release.id>`。随后复核直链和 history，并核验剩余稳定入口。撤回保留墓碑，同版本不可重新批准。应用的 `yank` 用于撤回常规发布或草稿。
3. 公开读取实时核对 D1 并返回 `no-store`。完成发布与撤回、基线审批与撤回只清理当前 Worker 实例的 Inkpoint GitHub 清单缓存。如需清理旧 Cache API 别名，可使用已授权的显式 purge 入口。维护期清理旧 CDN 缓存前，先确认两域返回所选版本的完整套件。

## Workers Free 预算

- 复用审批对 18 个对象各执行一次 R2 HEAD，随后为清单、脚本及签名执行至多 9 次 GET，另有历史证据读取和 D1 事务。大文件的 SHA-256 在运维端计算。
- 20 项常规发布的文件传输使用 20 次 R2 GET 和 20 次 R2 PUT，桌面套件验证再读取 10 个小文件。另有 D1 认证和事务、旧发布坐标的 R2 读取及按前缀分页。来自 SDK 的预期 SHA-256 交给 R2 流式验证，旧调用中省略 SHA-256 的文件仍由 Worker 逐块计算。
- 核对 [Workers Free 限额](https://developers.cloudflare.com/workers/platform/limits/) 中的内部子请求预算和每次请求 10 ms CPU 预算。本地 workerd 可验证绑定行为，线上 CPU 配额由 Cloudflare 执行。
