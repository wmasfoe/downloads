# @inkpoint/downloads-worker

The Cloudflare Worker behind `download.jiaqi.im`. Public routes, the publish API and the data model
are documented in the [repository README](../../README.md); this file only covers what you need when
working inside this package.

## Module map

```
src/
├── index.ts                 # Worker entry (wraps handleRequest with a 500 boundary)
├── router.ts                # Ordered route families; order is behavioural, not alphabetical
├── router/
│   ├── context.ts           # Request context: URL parsing, edge cache, respond(), download counting
│   ├── purge.ts             # The cache URL list shared by the explicit purge endpoints
│   └── routes/
│       ├── publish.ts       # /api/publish/* and /api/admin/* (auth, no caching, no CORS)
│       ├── system.ts        # /api/purge-cache, the HTML app index, the gateway description
│       ├── manifest-api.ts  # /api/:app/*, /gh/*, /:app/desktop/updater.json
│       ├── latest-artifacts.ts # latest aliases, install scripts
│       └── catalog.ts       # HTML index pages and versioned downloads
├── records/                 # D1-backed record store: apps, tokens, releases, presign, projections
├── releases/               # Legacy manifest chain (R2 releases.json → GitHub → snapshot)
├── distribution/           # GitHub asset proxying, R2 response shaping, platform matching
├── portal.ts               # The plain HTML directory pages
└── fallback-releases.json  # Last-resort snapshot, refreshed by scripts/refresh-fallback.mjs
```

Route order matters: `publish.ts` must run before `manifest-api.ts`, otherwise
`/api/publish/...` is parsed as the app named `publish`.

## Bindings

| Binding              | Type | Purpose                                                                  |
| :------------------- | :--- | :----------------------------------------------------------------------- |
| `RELEASE_BUCKET`     | R2   | Binaries and the pointer files (`desktop/updater.json`, install scripts) |
| `DOWNLOAD_ANALYTICS` | D1   | Download counters **and** the record store (apps, tokens, releases)      |

## Tests

`tests/support/d1.ts` runs the real migrations against `node:sqlite`, and `tests/support/r2.ts`
implements the small slice of R2 the code uses (including `R2ObjectBody` shape and checksums). The
record-store tests therefore exercise real SQL — UNIQUE constraints, upserts, `changes` counts —
instead of a hand-written mock.

`tests/publication-workerd.test.ts` exercises the real workerd runtime with local R2 and D1
bindings, including streamed checksum validation, baseline reuse, and legacy cache isolation.

```bash
pnpm --filter @inkpoint/downloads-worker test
```
