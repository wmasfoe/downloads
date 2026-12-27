import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const PREFLIGHT = "/api/publish/inkpoint/desktop-preflight";
const RELEASES = "/api/publish/inkpoint/releases";
const VALID = { version: "1.0.0", channel: "stable", probes: [] };
const EXTRA_HEADERS = {
  Cookie: "fixture=fixture",
  Origin: "https://unrelated.example",
  "X-Publish-Override": "android",
  Range: "bytes=0-0",
};
const server = createTestHarness({
  workers: [
    {
      config: {
        name: "fixture-publish",
        main: "src/index.ts",
        compatibility_date: "2026-12-04",
        services: [
          { binding: "DOWNLOADS", service: "fixture-downloads", entrypoint: "DesktopPublish" },
        ],
      },
    },
    {
      config: {
        name: "fixture-downloads",
        main: "tests/downloads-fixture.ts",
        compatibility_date: "2024-09-01",
      },
    },
    {
      config: {
        name: "fixture-unbound",
        main: "src/index.ts",
        compatibility_date: "2026-12-04",
      },
    },
  ],
});
const publish = server.getWorker("fixture-publish");
const unbound = server.getWorker("fixture-unbound");
beforeAll(() => server.listen(), 20_000);
afterAll(() => server.close());

function post(body?: unknown, headers?: Record<string, string>) {
  return {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      ...EXTRA_HEADERS,
      Authorization: "Bearer fixture",
      "Content-Type": "application/json",
      ...headers,
    },
  };
}

it("only accepts the three POST routes with an intact Bearer header", async () => {
  for (const path of [
    "/api/inkpoint/releases",
    "/api/admin/apps",
    "/api/publish/other/releases",
    "/api/publish/inkpoint/preflight",
    "/api/publish/inkpoint/purge",
    RELEASES + "/fake/complete",
    RELEASES + "/",
    RELEASES + "?url=https://example.test",
    PREFLIGHT.replace("inkpoint", "%69nkpoint"),
  ]) {
    const response = await publish.fetch(path, post(VALID));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  for (const method of ["GET", "PUT", "OPTIONS", "DELETE"]) {
    const wrongMethod = await publish.fetch(PREFLIGHT, { method });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("POST");
  }
  for (const Authorization of ["", "Basic fixture", "Bearer", "Bearer one, Bearer two"]) {
    const response = await publish.fetch(PREFLIGHT, post(VALID, { Authorization }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "unauthorized" });
  }
  expect((await unbound.fetch(PREFLIGHT, post(VALID))).status).toBe(503);
  expect((await unbound.fetch(RELEASES, post(VALID))).status).toBe(503);
});

it("checks JSON structure, byte and probe limits, path segments and an empty completion body", async () => {
  const badBodies = [
    null,
    { ...VALID, extra: true },
    { ...VALID, channel: "production" },
    { ...VALID, version: "1.0.0/../" },
    { ...VALID, version: "1.02.0" },
    { ...VALID, version: "1.0.0\n" },
    { ...VALID, probes: ["..", "ok.dmg"] },
    { ...VALID, probes: ["foo%2Fbar.dmg"] },
    { ...VALID, probes: ["https://example.test/anything"] },
    { ...VALID, probes: ["x".repeat(201)] },
    { ...VALID, probes: Array.from({ length: 33 }, () => "test.dmg") },
  ];
  for (const body of badBodies)
    expect((await publish.fetch(PREFLIGHT, post(body))).status).toBe(400);
  expect(
    (await publish.fetch(PREFLIGHT, post(VALID, { "Content-Type": "text/plain" }))).status,
  ).toBe(415);
  expect((await publish.fetch(PREFLIGHT, post(VALID, { "Content-Encoding": "gzip" }))).status).toBe(
    415,
  );
  const malformed = { ...post(), body: "{broken" };
  expect((await publish.fetch(PREFLIGHT, malformed)).status).toBe(400);

  const bytes = new TextEncoder().encode(JSON.stringify({ ...VALID, notes: "あ".repeat(24_000) }));
  async function* largeBody() {
    yield bytes.subarray(0, 60_000);
    yield bytes.subarray(60_000);
  }
  const largeRequest = { ...post(), body: largeBody(), duplex: "half" as const };
  const large = await publish.fetch(PREFLIGHT, largeRequest);
  expect(large.status).toBe(413);

  const complete = `${RELEASES}/rel_${"a".repeat(24)}.gen_${"b".repeat(24)}/complete`;
  expect((await publish.fetch(complete, post({ category: "desktop" }))).status).toBe(400);
  expect((await unbound.fetch(complete, post())).status).toBe(503);

  for (const assets of [
    [],
    [{ fileName: "desktop.dmg", platform: "android" }],
    [{ fileName: "desktop.dmg", objectKey: "unexpected" }],
    [{ fileName: "desktop.dmg" }, { fileName: "desktop.dmg" }],
  ]) {
    expect((await publish.fetch(RELEASES, post({ version: VALID.version, assets }))).status).toBe(
      400,
    );
  }
  const registered = await publish.fetch(
    RELEASES,
    post({ version: VALID.version, assets: [{ fileName: "desktop.dmg" }] }),
  );
  expect(registered.status).toBe(201);
  expect(registered.headers.get("Cache-Control")).toBe("no-store");
  for (const header of ["Location", "Set-Cookie", "X-Publish-Override"]) {
    expect(registered.headers.get(header)).toBeNull();
  }
  expect(await registered.json()).toMatchObject({ release: { category: "desktop" }, uploads: [] });
});

it("keeps the upstream gate, leaves JSON evidence intact and applies only HEAD 200 or 404", async () => {
  const input = { ...VALID, probes: ["missing.dmg", "Inkpoint_a+b.dmg", "Inkpoint_a+b.dmg"] };
  const response = await publish.fetch(PREFLIGHT, post(input));
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({
    app: "inkpoint",
    category: "desktop",
    version: "1.0.0",
    channel: "stable",
    state: "draft",
    catalog: { origin: "https://downloads.jiaqi.im", releases: [{ tagName: "test" }] },
    legacyCatalog: { origin: "https://download.jiaqi.im", releases: [{ tagName: "test" }] },
    updater: { version: "0.9.0", raw: true },
    visibleFiles: ["Inkpoint_a+b.dmg"],
  });
  expect((await publish.fetch(PREFLIGHT, post({ ...input, version: "1.1.0" }))).status).toBe(409);
  expect((await publish.fetch(PREFLIGHT, post({ ...input, version: "1.2.0" }))).status).toBe(502);
  for (const file of ["redirect.dmg", "unavailable.dmg", "partial.dmg"]) {
    const failure = await publish.fetch(PREFLIGHT, post({ ...input, probes: [file] }));
    expect(failure.status).toBe(502);
    expect(await failure.json()).toMatchObject({ code: "upstream_error" });
  }
});
