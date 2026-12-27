# Inkpoint 桌面机器发布服务

生产机器发布地址为 `https://downloads-publish.lijq1103.workers.dev`。它只接受 Inkpoint desktop 的三个 POST 请求。

| 路径                                           | 请求                                                                   |
| ---------------------------------------------- | ---------------------------------------------------------------------- |
| `/api/publish/inkpoint/desktop-preflight`      | JSON `{ version, channel, probes }`。最多 32 个候选文件名。            |
| `/api/publish/inkpoint/releases`               | 现有 SDK 登记 JSON，最多 64 个资产。省略 `category` 时使用 `desktop`。 |
| `/api/publish/inkpoint/releases/{id}/complete` | 现有 SDK 完成请求。发送当前代次的发布 ID，请求体为空。                 |

三个请求均使用现有的 `Authorization: Bearer …`。JSON 请求体最多 64 KiB。认证和发布事务由生产 `downloads` 处理。SDK 使用登记响应里的预签名地址将安装包直传 R2。安装包、目录和 updater 继续使用已有公开 URL。

桌面预检通过绑定执行原 GET 预检，验证令牌、发布坐标和状态。通过后，它以 `downloads.jiaqi.im` 和 `download.jiaqi.im` 为固定主机名调用原公开路由读取两个发布目录，并从后者读取 updater 和对候选文件发出 HEAD。公开读取不带发布令牌。返回 `{ app, category, version, channel, state, catalog, legacyCatalog, updater, visibleFiles }`。目录和 updater 对象保留原值；去重后，HEAD 为 `200` 的文件进入 `visibleFiles`，`404` 跳过，其他状态使整个请求失败。md-editor 发布端继续校验目录和 updater 的语义、同一 GitHub 标签的资产证据及发布签名。

## 本地构建

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
WRANGLER_SEND_METRICS=false pnpm --filter @inkpoint/downloads-publish-worker run bundle
```

配置位于 [apps/publish-service/wrangler.jsonc](../apps/publish-service/wrangler.jsonc)，dry-run 入口产物位于 `apps/publish-service/dist/index.js`。唯一绑定是 `DOWNLOADS`，指向生产 `downloads` 的 `DesktopPublish` 命名入口。CI 核对绑定类型，运行 workerd 双 Worker 集成测试并执行 dry-run 构建。

## 单独部署

1. 由生产负责人确认两个 Custom Domain 都绑定到同一个生产 `downloads`，且无其他路由覆盖。若任一域名将分流，先暂停机器发布，再重新核对两个公开数据源、updater 及候选文件的可见性，确认预检与公开响应相符后再恢复。
2. 按 [生产 Worker 部署流程](worker-deployment.md) 先部署含 `DesktopPublish` 命名入口的 `downloads`。它会在认领当前代次后、任何发布写入或幂等成功响应前校验 Inkpoint desktop。
3. 由授权运维在同一 Cloudflare 账户手动部署独立服务，核对绑定目标和最终的 workers.dev 地址。现有 GitHub 部署工作流仅部署主 Worker。

   ```bash
   pnpm --filter @inkpoint/downloads-publish-worker exec wrangler deploy --config wrangler.jsonc
   ```

4. 切换发布端前，使用受控的现有令牌做只读预检验收。核对已占用版本被拒绝，并比较一组可用候选坐标的双域目录、旧域 updater 和候选 HEAD。CI 和本地集成测试覆盖登记和完成。回滚时先暂停机器发布，再还原独立服务或 `downloads` 版本。若绑定或其命名入口不可用，机器入口会失败关闭。
