import { createHash } from "node:crypto";
import { afterEach, vi } from "vitest";
import { createFakeR2 } from "./r2.ts";

/** The production runtime provides known-length streams and a streaming digest. */
export function createPublicationR2() {
  class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
    constructor(length: number) {
      let bytes = 0;
      super({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > length) throw new Error("stream exceeded expected size");
          controller.enqueue(chunk);
        },
        flush() {
          if (bytes !== length) throw new Error("stream ended before expected size");
        },
      });
    }
  }
  vi.stubGlobal("FixedLengthStream", FixedLengthStream);
  class DigestStream extends WritableStream<Uint8Array> {
    readonly digest: Promise<ArrayBuffer>;

    constructor(algorithm: string) {
      let resolveDigest!: (digest: ArrayBuffer) => void;
      let rejectDigest!: (reason: unknown) => void;
      const digest = new Promise<ArrayBuffer>((resolve, reject) => {
        resolveDigest = resolve;
        rejectDigest = reject;
      });
      const hash = createHash(algorithm);
      super({
        write(chunk) {
          hash.update(chunk);
        },
        close() {
          resolveDigest(Uint8Array.from(hash.digest()).buffer);
        },
        abort(reason) {
          rejectDigest(reason);
        },
      });
      this.digest = digest;
    }
  }
  const cryptoFixture = Object.create(globalThis.crypto) as Crypto;
  Object.defineProperties(cryptoFixture, {
    subtle: { value: globalThis.crypto.subtle },
    getRandomValues: { value: globalThis.crypto.getRandomValues.bind(globalThis.crypto) },
    DigestStream: { value: DigestStream },
  });
  vi.stubGlobal("crypto", cryptoFixture);

  const bucket = createFakeR2();
  const write = bucket.put.bind(bucket);
  return Object.assign(bucket, {
    async put(key: string, body: string | Uint8Array | ReadableStream, options?: R2PutOptions) {
      const bytes =
        body instanceof ReadableStream
          ? new Uint8Array(await new Response(body).arrayBuffer())
          : body;
      const checksum = options?.sha256 ? createHash("sha256").update(bytes).digest() : undefined;
      if (checksum && checksum.toString("hex") !== options?.sha256) {
        throw new Error("put: The SHA-256 checksum did not match (10037)");
      }
      await write(key, bytes);
      const object = bucket.objects.get(key)!;
      if (checksum) object.checksums = { sha256: Uint8Array.from(checksum).buffer };
      return object as unknown as R2Object;
    },
    async delete(keys: string[] | string) {
      for (const key of Array.isArray(keys) ? keys : [keys]) bucket.objects.delete(key);
    },
    async list({ prefix = "", limit = 1000, cursor, delimiter }: R2ListOptions) {
      const offset = Number(cursor ?? 0);
      const names = new Set<string>();
      for (const key of bucket.objects.keys()) {
        if (!key.startsWith(prefix)) continue;
        const index = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
        names.add(index === -1 ? key : key.slice(0, index + delimiter!.length));
      }
      const objects = [];
      const delimitedPrefixes = [];
      for (const key of [...names].toSorted().slice(offset, offset + limit)) {
        if (delimiter && key.endsWith(delimiter)) delimitedPrefixes.push(key);
        else objects.push({ ...bucket.objects.get(key)!, uploaded: new Date(0) });
      }
      const next = offset + limit;
      return { objects, delimitedPrefixes, truncated: next < names.size, cursor: String(next) };
    },
  });
}

afterEach(() => vi.unstubAllGlobals());
