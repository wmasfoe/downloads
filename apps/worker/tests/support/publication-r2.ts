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
    async put(key: string, body: string | Uint8Array | ReadableStream) {
      const bytes =
        body instanceof ReadableStream
          ? new Uint8Array(await new Response(body).arrayBuffer())
          : body;
      await write(key, bytes);
      return { size: bucket.objects.get(key)!.size } as R2Object;
    },
    async delete(keys: string[] | string) {
      for (const key of Array.isArray(keys) ? keys : [keys]) bucket.objects.delete(key);
    },
  });
}

afterEach(() => vi.unstubAllGlobals());
