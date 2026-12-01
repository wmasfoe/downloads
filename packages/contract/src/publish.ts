/**
 * @file publish.ts
 * @description 发布 API 的请求/响应载荷：登记发布 → 拿预签名 URL 直传 R2 → 提交完成。
 *
 * 为什么是三步而不是一个 multipart 表单：Worker 的入站请求体上限是 100MB（Free/Pro 域的
 * Cloudflare 限制），而桌面安装包已经有 92MB 的 AppImage，走 Worker 中转会立刻撞上限。
 * 因此安装包直接从 CI 通过 R2 的 S3 兼容预签名 URL 上传，Worker 只处理元数据，
 * 这也让 Worker 的 CPU 与内存用量与安装包体积无关。
 */

import type { AssetArch, ReleaseCategory, ReleasePlatform, ReleaseChannel } from "./platform.ts";

/** 一次发布里要上传的单个文件。`platform/arch` 可省略，由文件名推断。 */
export interface PublishAssetRequest {
  /** 文件名（也是最终下载地址的最后一段），必须在同一 release 内唯一。 */
  fileName: string;
  /** 覆盖由文件名推断出的平台分类。 */
  platform?: ReleasePlatform;
  /** 覆盖由文件名推断出的架构。 */
  arch?: AssetArch;
  /** 覆盖按扩展名推断的 Content-Type。 */
  contentType?: string;
  /** 客户端计算的 sha256；服务端若能从 R2 对象校验和中读到 sha256，会以其为准。 */
  sha256?: string;
}

/** `POST /api/publish/:app/releases` 的请求体。 */
export interface CreateReleaseRequest {
  version: string;
  category?: ReleaseCategory;
  channel?: ReleaseChannel;
  /** 更新说明（markdown 文本，可省略）。 */
  notes?: string;
  /** 对外更新日志链接，通常是 GitHub Release 页面。 */
  releaseNotesUrl?: string;
  /** 上游 tag 名，仅作记录，用于回溯。 */
  tagName?: string;
  assets: PublishAssetRequest[];
}

/** 单个文件的上传指令。 */
export interface PublishUpload {
  fileName: string;
  /** R2 对象键，例如 `inkpoint/desktop/0.21.2/Inkpoint_0.21.2_aarch64.dmg`。 */
  objectKey: string;
  method: "PUT";
  /** 预签名直传地址（S3 兼容签名，有效期见 `expiresInSeconds`）。 */
  url: string;
  /** 上传时必须附带的请求头。 */
  headers: Record<string, string>;
  expiresInSeconds: number;
}

/** 发布记录的服务端视图。 */
export interface ReleaseRecord {
  id: string;
  app: string;
  version: string;
  category: ReleaseCategory;
  channel: ReleaseChannel;
  status: "draft" | "published" | "yanked";
  notes?: string;
  releaseNotesUrl?: string;
  tagName?: string;
  createdAt: string;
  publishedAt?: string;
  assets: ReleaseAssetRecord[];
}

/** 发布记录里的单个文件。 */
export interface ReleaseAssetRecord {
  fileName: string;
  objectKey: string;
  platform: ReleasePlatform;
  arch: AssetArch;
  contentType: string;
  sizeBytes: number;
  sha256?: string;
  /** 是否为面向用户的安装包（`.sig`/`.zsync`/`.json` 为 false）。 */
  primary: boolean;
}

/** `POST /api/publish/:app/releases` 的响应。 */
export interface CreateReleaseResponse {
  release: ReleaseRecord;
  uploads: PublishUpload[];
}

/** `POST /api/publish/:app/releases/:id/complete` 的响应。 */
export interface CompleteReleaseResponse {
  release: ReleaseRecord;
  /** 提交后对外可见的版本清单（便于 CI 直接断言语义）。 */
  manifest: { version: string; assets: number };
}

/** 发布 API 的错误响应。 */
export interface PublishErrorResponse {
  error: string;
  message?: string;
  /** 可机器判定的错误码，SDK 据此决定是否重试。 */
  code?:
    | "unauthorized"
    | "forbidden"
    | "not_found"
    | "conflict"
    | "invalid_request"
    | "upload_incomplete"
    | "not_configured";
}
