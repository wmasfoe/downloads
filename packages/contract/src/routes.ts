/**
 * @file routes.ts
 * @description 路由路径构造器：SDK / CLI / Action 与 Worker 共用同一套拼装规则。
 *
 * 路径里带用户可控片段（app、版本号、文件名）时一律 `encodeURIComponent`，
 * 避免文件名里的 `+`、空格或 `#` 把请求打到错误的键上。
 */

const enc = encodeURIComponent;

export const routes = {
  /** 全量历史版本清单 */
  releases: (app: string) => `/api/${enc(app)}/releases`,
  /** 跨端最新版本元数据 */
  versionJson: (app: string) => `/api/${enc(app)}/version.json`,
  /** 某端的版本清单 */
  categoryReleases: (app: string, category: string) => `/api/${enc(app)}/${enc(category)}/releases`,
  /** 桌面端最新安装包直链（`slug` 见 `desktopLatestSlug`） */
  desktopLatest: (app: string, slug: string) => `/${enc(app)}/desktop/${enc(slug)}/latest`,
  /** Android 最新 APK */
  androidLatest: (app: string) => `/${enc(app)}/android/latest`,
  /** iOS 最新未签名 IPA */
  iosLatest: (app: string) => `/${enc(app)}/ios/latest`,
  /** 版本化文件直链，也是 R2 对象键的 URL 形态 */
  asset: (app: string, category: string, version: string, fileName: string) =>
    `/${enc(app)}/${enc(category)}/${enc(version)}/${enc(fileName)}`,
  /** 桌面端自动更新清单 */
  updaterManifest: (app: string) => `/${enc(app)}/desktop/updater.json`,

  /** 登记发布（返回预签名上传地址） */
  publishReleases: (app: string) => `/api/publish/${enc(app)}/releases`,
  /** 查询单个发布记录 */
  publishRelease: (app: string, releaseId: string) =>
    `/api/publish/${enc(app)}/releases/${enc(releaseId)}`,
  /** 提交发布（校验文件已落盘并对外生效） */
  completeRelease: (app: string, releaseId: string) =>
    `/api/publish/${enc(app)}/releases/${enc(releaseId)}/complete`,
  /** 撤回发布 */
  yankRelease: (app: string, releaseId: string) =>
    `/api/publish/${enc(app)}/releases/${enc(releaseId)}`,
  /** 清理某应用的边缘缓存 */
  publishPurge: (app: string) => `/api/publish/${enc(app)}/purge`,

  /** 管理端：注册应用 */
  adminApps: () => `/api/admin/apps`,
  /** 管理端：签发发布令牌 */
  adminTokens: (app: string) => `/api/admin/apps/${enc(app)}/tokens`,
  /** 管理端：吊销发布令牌 */
  adminToken: (app: string, tokenId: string) =>
    `/api/admin/apps/${enc(app)}/tokens/${enc(tokenId)}`,
} as const;

/** 发布令牌前缀：便于在日志与密钥扫描里识别泄漏。 */
export const TOKEN_PREFIX = "dct_";

/** R2 对象键：`{app}/{category}/{version}/{fileName}`，与历史手工上传的目录保持一致。 */
export function buildObjectKey(
  app: string,
  category: string,
  version: string,
  fileName: string,
): string {
  return `${app}/${category}/${version}/${fileName}`;
}
