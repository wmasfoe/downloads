# Worker 发布权限与版本预检

应用令牌通过 `Authorization: Bearer dct_…` 提供，数据库保存令牌摘要。每枚令牌绑定一个应用。`ADMIN_TOKEN` 是独立的管理凭证，用于应用注册、应用令牌签发与吊销以及 Inkpoint 桌面回退基线审批。应用权限字段接受逗号或空白分隔的列表，例如 `publish,read`。

| 权限      | 请求                                                                                                                   |
| --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `publish` | `GET /api/publish/:app/preflight`、`POST /api/publish/:app/releases` 和 `POST /api/publish/:app/releases/:id/complete` |
| `read`    | `GET /api/publish/:app/releases/:id`，可读本应用的草稿、发布或撤回详情                                                 |
| `purge`   | `POST /api/publish/:app/purge`，清理本应用的缓存                                                                       |
| `yank`    | `DELETE /api/publish/:app/releases/:id`，撤回本应用发布或草稿                                                          |
| 管理凭证  | `/api/admin/apps`、`/api/admin/apps/:app/tokens`、`/api/admin/apps/inkpoint/desktop-baselines`                         |

新令牌省略 `scopes` 时默认为 `publish`。已有令牌从候选 Worker 生效起按数据库中明确登记的权限执行。原 `publish` 单权限令牌可继续预检、登记和完成。公开入口实时核对 D1。Inkpoint 发布与撤回成功后会清理当前 Worker 实例的 GitHub 清单缓存。完成接口的 `purgedCount` 为 `0`，旧 Cache API 别名由显式 purge 入口清理。匿名目录和公开资产保持公开，凭证保护的 API 返回 `Cache-Control: no-store`。

## 凭证轮换

1. 盘点各应用的 CI、人工检查、缓存维护和紧急撤回入口。用管理凭证在 `GET /api/admin/apps/:app/tokens` 核对权限和使用时间。令牌明文仅在签发时提供一次。
2. 为发布 CI 签发 `publish`。为独立检查、清缓存和撤回分别签发 `read`、`purge`、`yank`；同一个调用方确有多项职责时才组合。将新凭证交给对应运行环境，使用隔离应用验证正向调用、跨应用拒绝和每个多余权限的拒绝。
3. 迁移旧 `POST /api/purge-cache` 脚本，优先使用带 `purge` 的应用入口。保留旧入口时，用专用 `PURGE_TOKEN` 和 `Authorization: Bearer …` 或 `X-Purge-Token`。任何带 `token` 查询参数的请求都被拒绝。轮换曾经出现在请求 URL 的凭证，按运维流程处理可能记录这些 URL 的访问日志。
4. 在切换窗口确认所有调用方已更新，再用 `DELETE /api/admin/apps/:app/tokens/:id` 吊销已替换凭证。用无权限、跨应用和已吊销的合成凭证核对 `401`／`403`。常规 CI 完成发布后核对两域的固定入口，无需为自动缓存失效授予额外权限。

## 发布前置检查

用发布用的应用凭证请求 `GET /api/publish/inkpoint/preflight?category=desktop&version=0.31.1&channel=stable`。三个参数需各出现一次，版本使用无 `v` 的版本号。仅在 HTTP `200` 且返回的 `app`、`category`、`version`、`channel` 均匹配请求、`state` 为 `available` 或 `draft` 时继续。

- `available` 表示当前未占用；`draft` 表示同频道的现有草稿可重试。预检只返回坐标和状态，不签名上传地址或创建草稿。
- `409` 表示坐标被发布记录、撤回记录、其他频道、可信 Inkpoint legacy 元数据、指针或 R2 历史版本对象占用。独立 GitHub Release 先公开时，仅有 GitHub 回源可读的版本仍可登记。实际登记重新判断占用和草稿代次。
- `401`／`403` 是鉴权失败，`400` 是无效参数，`5xx` 表示无法确认状态。发布端遇到任何这类结果都停止本次提交。
