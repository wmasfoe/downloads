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

3. 用目标桌面客户端内置的 Tauri 公钥和相同验签实现，逐个验证清单内的签名能验证最终 payload 字节，确认清单与 `.sig` 的去首尾空白文本一致。旧 R2 可能没有独立 Linux `.sig`，应从已核实的发行归档或已验签的归档清单获取匹配签名，并重新对最终字节验签。缺少可信完整套件时停止审批。Worker 会计算并绑定文件摘要、检查同批 `.sig`、拒绝同一个签名分配到不同 payload 字节，并校验 URL、版本、平台及脚本摘要。对同时被替换且彼此一致的清单签名与 sidecar，字节一致性无法证明公钥验签通过，必须保留发布端和基线预检的验签结果。

## 批准、检查和撤回

1. 在拟审批的隔离 R2 环境，用运维授权把已核验的文件放在 `release-baseline-imports/inkpoint/desktop/<version>/<fileName>`。不要覆盖旧分发对象或 `release-objects/` 下的对象。导入目录不可经公开下载路由访问。
2. 用管理员 Bearer 请求 `POST /api/admin/apps/inkpoint/desktop-baselines`，传入 `version` 和包含所有文件的 `assets` 数组。元素格式为 `{"fileName":"…","sha256":"…"}`，各 `sha256` 是审批前记录的 64 位十六进制摘要。可提供 `tagName`、`releaseNotesUrl` 和 `notes`。Worker 校验复制后的完整套件，在一个 D1 事务中提交版本与文件。期待 `201` 并记录响应的 `release.id`。若响应中断，用管理员 `GET` 同路径核对结果和摘要。`409` 表示已有发布、撤回或并发变更，按返回状态排查，保留撤回记录。
3. 在两个域核对固定 updater、两份脚本、六个安装包槽位、version、history、canonical 与旧版直链。对每个实际 payload 检查长度、摘要、签名，以及 `HEAD`／`Range`。有常规 stable 时，先在隔离环境撤回该版本以演练回退；用合成对象修改旧固定 R2 指针，确认批准快照保持一致。缺失或被替换的快照对象会使该基线退出公开读取；若它是当前候选，固定入口随之关闭。
4. 若批准错误，用管理员请求 `DELETE /api/admin/apps/inkpoint/desktop-baselines/<release.id>`。随后复核直链和 history 不再包含该版本，并核验剩余稳定入口。撤回保留墓碑，同版本不可重新批准。应用的 `yank` 只能撤回常规发布或草稿。维护期清理旧 CDN 缓存前，先确认两域返回所选版本的完整套件。
