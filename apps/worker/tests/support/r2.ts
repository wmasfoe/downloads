/**
 * @file r2.ts
 * @description 测试用 R2 替身：只需要 `put` / `head` / `get` 的语义。
 *
 * 关键在于两件事，缺一条都会让测试与线上行为偏离：
 * - `head()` 返回的对象带 `size` 与 `checksums`：`completeRelease` 正是靠它判断
 *   「文件到底传上来了没有」；
 * - `get()` 返回的对象是 `R2ObjectBody` 的形状（`body` 流 + `writeHttpMetadata` +
 *   `httpEtag`）：下载响应正是靠这些拼出 `Content-Disposition` 与 `ETag`。
 */

export interface FakeR2Object {
  key: string;
  bytes: Uint8Array;
  version: string;
  size: number;
  httpEtag: string;
  checksums?: { sha256: ArrayBuffer };
}

export interface FakeR2 {
  objects: Map<string, FakeR2Object>;
  put(key: string, body: string | Uint8Array): Promise<void>;
  head(key: string): Promise<FakeR2Object | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<FakeR2ObjectBody | null>;
}

/** 把 hex 字符串转成 R2 风格的 ArrayBuffer checksum。 */
function hexToArrayBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

function streamOf(bytes: Uint8Array): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

interface FakeR2ObjectBody extends FakeR2Object {
  body: ReadableStream;
  writeHttpMetadata(headers: Headers): void;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

function toObjectBody(object: FakeR2Object): FakeR2ObjectBody {
  return {
    ...object,
    get body() {
      return streamOf(object.bytes);
    },
    writeHttpMetadata(headers: Headers) {
      headers.set("Content-Type", "application/octet-stream");
    },
    async arrayBuffer() {
      return object.bytes.buffer.slice(
        object.bytes.byteOffset,
        object.bytes.byteOffset + object.bytes.byteLength,
      ) as ArrayBuffer;
    },
    async text() {
      return new TextDecoder().decode(object.bytes);
    },
  };
}

export function createFakeR2(): FakeR2 & R2Bucket {
  const objects = new Map<string, FakeR2Object>();
  let uploaded = 0;

  const r2: FakeR2 = {
    objects,
    async put(key, body) {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      objects.set(key, {
        key,
        bytes,
        version: String(++uploaded),
        size: bytes.byteLength,
        httpEtag: `"${bytes.byteLength.toString(16)}"`,
      });
    },
    async head(key) {
      return objects.get(key) ?? null;
    },
    async get(key, options) {
      const object = objects.get(key);
      if (!object) return null;
      const range = options?.range;
      return toObjectBody(
        range
          ? { ...object, bytes: object.bytes.subarray(range.offset, range.offset + range.length) }
          : object,
      );
    },
  };

  return r2 as unknown as FakeR2 & R2Bucket;
}

/** 模拟一次预签名直传把文件写进 R2（并在对象上带 sha256 校验和）。 */
export async function uploadToFakeR2(
  bucket: FakeR2 & R2Bucket,
  key: string,
  body: string,
  sha256?: string,
): Promise<void> {
  await bucket.put(key, new TextEncoder().encode(body));
  if (sha256) {
    const object = bucket.objects.get(key);
    if (object) object.checksums = { sha256: hexToArrayBuffer(sha256) };
  }
}
