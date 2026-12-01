# downloads

Multi-app download center: a Cloudflare Worker at [`download.jiaqi.im`](https://download.jiaqi.im), a
publish API, and a GitHub Action that any repository can use to add an app or ship a new version.

It exists to solve three problems that GitHub Releases cannot:

- **Large binaries in mainland China.** Downloads are served from Cloudflare R2 (zero egress fees)
  and cached at the edge, so a 90 MB AppImage does not have to travel through GitHub's asset CDN.
- **One repository, many apps.** Every app gets `/<app>/...`, `/<app>/desktop/updater.json` and
  `/<app>/version.json` without competing for the repository's single "Latest" badge.
- **A stable update channel.** The desktop client's updater endpoint never changes, even when the
  upstream release repository does.

## Layout

```
apps/worker/            Cloudflare Worker: public read API + binaries + publish/admin API
packages/contract/      Shared types, platform rules and route builders (published)
packages/client/        Node SDK + CLI used by the action (published)
action/                 Committed single-file bundle executed by the composite action
action.yml              The composite action itself
```

`packages/contract` is the single source of truth for the HTTP contract. The Worker and the SDK both
depend on it, so changing a field anywhere else is a compile error rather than a production drift.

## Publishing a release

The flow is **register → upload directly to R2 → complete**:

1. `POST /api/publish/:app/releases` records the version and returns one presigned R2 URL per file.
2. The client `PUT`s each file straight to R2. Bytes never pass through the Worker — its inbound
   request limit is 100 MB on Free/Pro zones, and the current AppImage is already 92 MB.
3. `POST /api/publish/:app/releases/:id/complete` verifies every object exists in R2, records its
   real size and checksum, marks the version as published and purges the edge cache.

Because the Worker only handles metadata, publishing cost is independent of artifact size.

### From GitHub Actions

```yaml
- name: Publish to the download center
  uses: wmasfoe/downloads@v1
  with:
    app: inkpoint
    version: ${{ steps.version.outputs.version }}
    files: |
      release-artifacts/*.dmg
      release-artifacts/*.AppImage
      release-artifacts/*.deb
      release-artifacts/*-setup.exe
      dist-desktop/updater.json
      homebrew-tap/install-md-editor.sh
    token: ${{ secrets.DOWNLOAD_CENTER_TOKEN }}
    release-notes-url: https://github.com/owner/repo/releases/tag/${{ github.ref_name }}
    tag: ${{ github.ref_name }}
```

`files` takes one entry per line; each entry is either a literal path or a shell glob. Platform and
architecture are inferred from the file name by the rules in `packages/contract/src/platform.ts`
(`aarch64` counts as ARM64, an unmarked `.dmg` is Apple Silicon, and so on).

The release notes are optional; pass `notes` or `notes-file`.

### From Node

```ts
import { createDownloadCenter } from "@inkpoint/downloads-client";

const center = createDownloadCenter({
  baseUrl: "https://download.jiaqi.im",
  token: process.env.DOWNLOAD_CENTER_TOKEN,
});

await center.publish({
  app: "inkpoint",
  version: "0.21.2",
  files: [{ path: "release/Inkpoint_0.21.2_aarch64.dmg" }],
  notes: "Fixes the save race.",
});
```

`publish()` hashes each file, registers the release, uploads with bounded concurrency, retries
network failures with backoff, and completes the release. `createDownloadCenter()` also exposes the
lower-level calls (`createRelease`, `completeRelease`, `yankRelease`, `purge`, `listReleases`).

## Onboarding a new app

Apps must be registered; an unregistered app id is rejected before authentication.

```bash
CENTER=https://download.jiaqi.im

# 1. Register the app (ADMIN_TOKEN is the Worker secret, not an app token).
curl -fsS -X POST "$CENTER/api/admin/apps" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"id":"otherapp","displayName":"Other App","homepageUrl":"https://editor.jiaqi.im"}'

# 2. Mint a publish token for it. The plaintext is returned once — store it in the repo's secrets.
curl -fsS -X POST "$CENTER/api/admin/apps/otherapp/tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"release-workflow"}'
```

Then add the action step to that repository's release workflow. Nothing else is needed: the app
appears at `/<app>/`, `/<app>/desktop/`, `/api/<app>/releases` and `/api/<app>/version.json`.

## Public routes

| Route                                                       | Returns                                                      |
| :---------------------------------------------------------- | :----------------------------------------------------------- |
| `/<app>/` `/<app>/desktop/` `/<app>/android/` `/<app>/ios/` | Plain HTML index of versions                                 |
| `/<app>/desktop/<slug>/latest`                              | Redirect-free download of the newest build for that platform |
| `/<app>/android/latest`, `/<app>/ios/latest`                | Newest mobile artifact                                       |
| `/<app>/desktop/updater.json`                               | The Tauri update manifest the desktop client reads           |
| `/<app>/desktop/install.sh`, `install.ps1`                  | One-line install scripts                                     |
| `/<app>/<category>/<version>/<file>`                        | A specific file of a specific version                        |
| `/api/<app>/releases`                                       | Full release history (JSON)                                  |
| `/api/<app>/version.json`                                   | Latest version per platform                                  |
| `/gh/<org>/<repo>/releases/download/<tag>/<file>`           | Cached mirror of a GitHub release asset                      |

`slug` is one of `macos`, `macos-x64`, `windows`, `windows-arm64`, `linux`, `linux-arm64`,
`linux-deb`, `linux-deb-arm64`.

The Worker additionally keeps serving the pre-record legacy routes (`/releases`, `/<app>/<version>`,
`/<app>/<version>/<file>`) so links that are already in the wild keep working.

### Pointer assets

`updater.json`, `install.sh` and `install.ps1` are published as normal versioned assets, and on
publish they are copied to `/<app>/desktop/...` — but only when the release is the newest stable of
its category. Backfilling an old version never moves the pointer backwards.

## Publish API

All endpoints are `Cache-Control: no-store`, carry no CORS headers, and require
`Authorization: Bearer dct_...`.

| Route                                                           | Purpose                                                     |
| :-------------------------------------------------------------- | :---------------------------------------------------------- |
| `POST /api/publish/:app/releases`                               | Register (or re-register) a draft and get presigned uploads |
| `POST /api/publish/:app/releases/:id/complete`                  | Verify uploads and publish                                  |
| `DELETE /api/publish/:app/releases/:id`                         | Yank a release (kept resolvable, hidden from listings)      |
| `GET /api/publish/:app/releases/:id`                            | Inspect a release                                           |
| `POST /api/publish/:app/purge`                                  | Purge that app's edge cache                                 |
| `GET/POST /api/admin/apps`                                      | List / register applications (admin token)                  |
| `GET/POST /api/admin/apps/:app/tokens`, `DELETE .../tokens/:id` | Mint / list / revoke publish tokens                         |

Re-registering the same `(app, version, category, channel)` returns the same draft with fresh upload
URLs, so a timed-out CI job can simply retry. Publishing an already published version returns `409`.

## Data model

D1 (`inkpoint-download-analytics`) holds four tables plus the download counters:

- `apps` — the registry.
- `api_tokens` — sha256 of each publish token; plaintext is never stored.
- `releases` — `draft → published → yanked`, unique per `(app, version, category, channel)`.
- `release_assets` — one row per file, with the R2 object key, platform, arch, size and checksum.

Release records are the source of truth for the public listings. When an app has no records yet, the
Worker falls back to the legacy chain (R2 `releases.json` → GitHub Release API → the snapshot in
`apps/worker/src/fallback-releases.json`). That fallback exists only for versions published before
the record store; new code should not add heuristics to it.

## Deploying the Worker

```bash
pnpm install
pnpm build                       # contract + client + the action bundle
pnpm --filter @inkpoint/downloads-worker dev      # local Wrangler dev server
pnpm db:migrate                  # apply D1 migrations to the remote database
pnpm deploy:worker
```

Secrets (see `apps/worker/wrangler.toml` for the full list): `ADMIN_TOKEN`, `HMAC_SALT`,
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, optional `GITHUB_TOKEN`.

`R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` are R2 **API tokens** (S3 credentials), not the
Cloudflare API token used by Wrangler. The Worker needs them because the Workers binding API cannot
sign presigned URLs.

CI runs `pnpm build`, `typecheck`, `test` and `lint`, and fails if `action/publish.mjs` is out of
date with the SDK sources.

## First-time cutover runbook

Order matters: the action needs a Worker that knows `/api/publish/*`, and the Worker needs
credentials before it can sign uploads.

1. **Create the R2 S3 credentials.** In the Cloudflare dashboard, R2 → _Manage R2 API Tokens_ →
   create a token with _Object Read & Write_ on the bucket. You get an Access Key ID, a Secret
   Access Key and the account id — those three are what the Worker signs presigned URLs with.
2. **Set the Worker secrets.**
   ```bash
   cd apps/worker
   npx wrangler secret put ADMIN_TOKEN
   npx wrangler secret put R2_ACCOUNT_ID
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   npx wrangler secret put HMAC_SALT          # if not set already
   ```
3. **Deploy.** `pnpm db:migrate && pnpm deploy:worker` (or let the `Deploy worker` workflow do it
   once `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` exist as repository secrets).
   Until this happens the old Worker keeps serving reads and the publish API is simply absent —
   nothing breaks, new releases just cannot be published.
4. **Register the app and mint a token** (see _Onboarding a new app_ above).
5. **Store the token as `DOWNLOAD_CENTER_TOKEN`** in the app repository's Actions secrets.
6. **Publish one small release** and confirm it appears at `/api/<app>/releases`. This is the only
   step that exercises a real presigned `PUT` against R2; the test suite stops at the signature.
7. Existing versions keep working through the legacy chain, so there is no data migration step —
   the record store simply starts filling from the first publish.

## Releasing the action

Consumers pin `uses: wmasfoe/downloads@v1`, which resolves a **moving major tag** — not `main`.
That way a refactor of this repository never breaks somebody's release pipeline mid-run.

For a backwards-compatible change, move the tag after merging:

```bash
git tag -fa v1 -m "v1: <what changed>"
git push origin v1 --force
```

Breaking changes to the action inputs get a new major (`v2`); keep `v1` available so existing
workflows keep working.

## Publishing the npm packages

The action path does not need npm: it runs the committed bundle. To publish the packages for
programmatic use:

```bash
pnpm build
pnpm --filter @inkpoint/downloads-contract publish --access public
pnpm --filter @inkpoint/downloads-client publish --access public
```

The npm scope (`@inkpoint`) must exist on npmjs.com before the first publish.

## License

GPL-3.0-or-later.
