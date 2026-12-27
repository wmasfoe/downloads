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
packages/contract/      Shared types, platform rules and routes with no Node dependencies
packages/client/        Node publisher, CLI, and browser-compatible read entry
action/                 Committed single-file bundle executed by the composite action
action.yml              The composite action itself
```

`packages/contract` is the single source of truth for the HTTP contract. The Worker and the SDK both
depend on it. `@jiaqili/downloads` and `@jiaqili/downloads-contract` both live in this monorepo and
are currently unpublished on npm.

## Publishing a release

The flow is **register → upload directly to R2 → complete**:

1. `POST /api/publish/:app/releases` records a draft and returns one presigned R2 staging URL per file.
2. The client `PUT`s each file straight to R2, outside the Worker's HTTP request body limit.
3. `POST /api/publish/:app/releases/:id/complete` streams each staged object into a Worker-owned R2
   key and verifies its SHA-256. D1 commits the complete set of new object keys and the published
   status together. A retry of the same completed generation returns its existing record.

### From GitHub Actions

Use an explicit `url` when targeting the new domain and point it directly at the Worker serving the
publish API. The Action default is still `https://download.jiaqi.im`. The sample uses the existing
`@v1` tag with explicit categories and literal paths. For the updated batch inference and glob
handling described below, pin a verified commit containing the updated Action.

```yaml
- name: Publish to the download center
  uses: wmasfoe/downloads@v1
  with:
    app: inkpoint
    version: ${{ steps.version.outputs.version }}
    url: https://downloads.jiaqi.im
    category: desktop
    files: |
      release artifacts/Inkpoint_aarch64.dmg
      release artifacts/Inkpoint_aarch64.app.tar.gz
      release artifacts/Inkpoint_aarch64.app.tar.gz.sig
      release artifacts/Inkpoint_x64-setup.exe
      release artifacts/Inkpoint_x64-setup.exe.sig
      release artifacts/Inkpoint_amd64.AppImage
      release artifacts/Inkpoint_amd64.AppImage.sig
      release artifacts/Inkpoint_amd64.AppImage.zsync
      release artifacts/Inkpoint_amd64.deb
      release artifacts/Inkpoint_amd64.deb.sig
      release artifacts/updater.json
      release artifacts/install.sh
      release artifacts/install.ps1
    token: ${{ secrets.DOWNLOAD_CENTER_TOKEN }}
    release-notes-url: https://github.com/owner/repo/releases/tag/${{ github.ref_name }}
    tag: ${{ github.ref_name }}
```

`files` takes one literal path or Bash glob per line. Leave out shell quotes in the input. For
example, `release artifacts/*.apk` matches APKs in the directory named `release artifacts`. Each
pattern must match at least one file. Platform and architecture are inferred from the final file
name by the contract rules, including `aarch64` as ARM64.

An invocation publishes exactly one category. Unambiguous installers and updater assets determine
the shared category when omitted, and generic files can accompany that batch. With only generic
files, the default is `desktop`; use `category` to choose another. Mixed categories and a category
that conflicts with a recognized artifact are rejected before registration. Call the Action
separately for desktop, Android and iOS. The channel defaults to `stable`; set `channel: beta`
explicitly for a prerelease.

Stage and sign the files in your own build workflow. The example covers a Tauri release for macOS
ARM64, Windows x64 and Linux x64 (AppImage and deb). In `updater.json`, set the release version and
give each supported Tauri platform entry a versioned URL and the complete contents of its paired
`.sig` file. For the four targets above, pair these exact payload filenames with their adjacent
signatures. Use the platform keys configured in your updater.

| Target           | Payload                       | Signature                         |
| :--------------- | :---------------------------- | :-------------------------------- |
| macOS ARM64      | `Inkpoint_aarch64.app.tar.gz` | `Inkpoint_aarch64.app.tar.gz.sig` |
| Windows x64 NSIS | `Inkpoint_x64-setup.exe`      | `Inkpoint_x64-setup.exe.sig`      |
| Linux x64        | `Inkpoint_amd64.AppImage`     | `Inkpoint_amd64.AppImage.sig`     |
| Linux x64 deb    | `Inkpoint_amd64.deb`          | `Inkpoint_amd64.deb.sig`          |

For example, the macOS entry for `0.31.0` uses
`https://downloads.jiaqi.im/inkpoint/desktop/0.31.0/Inkpoint_aarch64.app.tar.gz`. Upload the same
bytes that were signed. Add payload and signature pairs for every additional supported target.
Stage copies of the install scripts with the exact names `install.sh` and `install.ps1`. Release
notes can be passed with `notes` or `notes-file`.

Keep Inkpoint's legacy updater address
`https://download.jiaqi.im/inkpoint/desktop/updater.json` and its independent fallback
`https://raw.githubusercontent.com/wmasfoe/homebrew-tap/main/md-editor-latest.json`. Maintain the
GitHub fallback manifest and the corresponding signed GitHub assets in their own release
workflow. Keep the existing GitHub Release assets used by AppImage zsync.

### From Node

```ts
import { createDownloadCenter } from "@jiaqili/downloads";

const center = createDownloadCenter({
  baseUrl: "https://downloads.jiaqi.im",
  token: process.env.DOWNLOAD_CENTER_TOKEN,
});

await center.publish({
  app: "inkpoint",
  version: "0.21.2",
  files: [{ path: "release/Inkpoint_0.21.2_aarch64.dmg" }],
  notes: "Fixes the save race.",
});
```

`publish()` hashes files, registers the release, uploads with bounded concurrency and completes the
release. It retries network errors, HTTP 429 and 5xx responses with backoff. A rejected or expired
upload signature requires a new registration of the draft. Use `createRelease`, `completeRelease`,
`yankRelease` and `purge` for direct v1 API calls. The Node entry also exposes `listReleases` and
`getVersionManifest`.

`yankRelease()` resolves to the `ReleaseRecord` directly. The HTTP `DELETE` response still uses
`{ release }`. JavaScript callers upgrading from an earlier SDK that returned the HTTP wrapper
should read `result.status` where they previously read `result.release.status`.

Keep the publish token in a CI secret or the environment of a trusted Node process. Browser and
desktop/mobile application bundles should use public reads and signed downloads.

### From the installed CLI

```bash
./node_modules/.bin/downloads-publish \
  --url https://downloads.jiaqi.im --app inkpoint --version 0.31.0 \
  --category android --file "release artifacts"/*.apk --dry-run
```

The shell expands the glob. The CLI also accepts repeated `--file` and its alias `--file-path` for
individual paths. The preview validates the same local files and category used for publication.
Remove `--dry-run` to publish with the `DOWNLOAD_CENTER_TOKEN` environment variable.

### From a website

`@jiaqili/downloads/read` exposes the public version and history endpoints through Fetch.
It has no Node runtime dependency and sends no credentials. The [read example](packages/client/examples/read-releases.mjs)
loads both manifests using the same code as the Node client.

```js
import { createDownloadCenterReader } from "@jiaqili/downloads/read";

const reader = createDownloadCenterReader({ baseUrl: "https://downloads.jiaqi.im" });
const [version, releases] = await Promise.all([
  reader.getVersionManifest("inkpoint"),
  reader.listReleases("inkpoint"),
]);

console.log(version.desktop?.version, releases.releases);
```

Use the manifests for version displays, release lists and download links. The existing HTTP routes
below provide latest binaries and Tauri manifests. Your app's release build and native updater
remain responsible for signing, verification, installation and update-source fallback.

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

Then add the Action step to that repository's release workflow and verify the app's release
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

When Inkpoint has no Android version metadata, its stable Android routes and aliases serve the
historical `inkpoint/android/latest.apk` object until a stable Android release takes over. Stable
drafts and beta releases leave that fixed APK available. If the last eligible stable publication
is withdrawn, the stable Android routes return `404`.

### Pointer assets

`updater.json`, `install.sh` and `install.ps1` are versioned assets. The fixed desktop routes resolve
them from the same stable release as `latest`. The installer routes also accept the historical
filenames `install-md-editor.sh` and `install-md-editor.ps1` within that release. The highest final
version in the stable channel wins. If the stable channel has only prereleases, the highest one by
SemVer wins. Use `beta` for releases that should stay out of the fixed routes.

Yanking the selected release makes the fixed routes resolve the previous eligible publication. If
the selected release omits a file or its object is missing, that route returns `404`. The Worker
resolves release state on each request, and record-backed public responses use `Cache-Control:
no-store` on both distribution domains.

## Publish API

All endpoints are `Cache-Control: no-store`, carry no CORS headers, and require
`Authorization: Bearer dct_...`.

| Route                                                           | Purpose                                                     |
| :-------------------------------------------------------------- | :---------------------------------------------------------- |
| `POST /api/publish/:app/releases`                               | Register (or re-register) a draft and get presigned uploads |
| `POST /api/publish/:app/releases/:id/complete`                  | Verify uploads and publish                                  |
| `DELETE /api/publish/:app/releases/:id`                         | Yank a release and remove it from public listings and URLs  |
| `GET /api/publish/:app/releases/:id`                            | Inspect a release                                           |
| `POST /api/publish/:app/purge`                                  | Purge that app's edge cache                                 |
| `GET/POST /api/admin/apps`                                      | List / register applications (admin token)                  |
| `GET/POST /api/admin/apps/:app/tokens`, `DELETE .../tokens/:id` | Mint / list / revoke publish tokens                         |

Re-registering an unchanged draft returns the same generation and fresh upload URLs. Changing a
draft issues a new release ID, and the old ID returns `409`. A public `(app, category, version)` URL
belongs to a single publication channel. Registering an already published or yanked version, or
trying to register it in a second channel, returns `409`.

## Data model

D1 (`inkpoint-download-analytics`) holds four tables plus the download counters:

- `apps` — the registry.
- `api_tokens` — sha256 of each publish token; plaintext is never stored.
- `releases` — `draft → published → yanked`, unique per `(app, version, category, channel)`.
- `release_assets` — one row per file, with the R2 object key, platform, arch, size and checksum.

Inkpoint's public history merges published D1 records with its legacy history by category and
version. The Worker may consult the legacy sources for an unclaimed Inkpoint version after a
successful D1 lookup. Draft and yanked versions never expose legacy R2 bytes for the same release
coordinate. New apps start with empty manifests and use their own D1 records for all downloads.

## Deploying the Worker

Merging into `main` runs CI. Production deployment requires a separate manual run of
**Deploy worker** on `main`. The job uses the `production` environment and requires its
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. It serializes deployments, runs the build,
type check and tests, applies D1 migrations, and then deploys the Worker.

Before dispatching the workflow, verify the Cloudflare account, current Worker version, domain
bindings, D1 database and R2 bucket. Record the rollback Worker version, confirm restorable D1 and
R2 backups, and agree on the rollout and rollback window. See the
[Inkpoint migration and rollback guide](docs/inkpoint-distribution-migration.md).

For local development, run `pnpm --filter @inkpoint/downloads-worker dev` after `pnpm install`
and `pnpm build`.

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
3. **Deploy.** Once the production prerequisites above are met, manually run **Deploy worker**
   from `main` during the agreed rollout window. The existing Worker serves traffic until this
   deployment.
4. **Register the app and mint a token** (see _Onboarding a new app_ above).
5. **Store the token as `DOWNLOAD_CENTER_TOKEN`** in the app repository's Actions secrets.
6. **Publish one small release** against the intended R2 endpoint. Exercise the presigned `PUT`,
   finish the release, and confirm both the history entry and downloaded bytes.
7. Before the first record-backed release for an existing app, verify that the version catalog,
   mobile manifests, package URLs and fixed updater and installer addresses retain their legacy
   contents. Plan the historical data migration and rollback with the Worker rollout.

## Releasing the action

`uses: wmasfoe/downloads@v1` continues to resolve to the existing tagged release after a merge.
To use the updated Action before a separate tagged release, pin the full SHA of a verified commit
that contains it. Before switching a production caller, verify the target Worker API and that its
`DOWNLOAD_CENTER_TOKEN` can publish for the intended app.

## SDK npm release

Both packages are prepared for public release at `0.1.0` and are currently unpublished. Build and
pack with pnpm in this checkout so it resolves the SDK's workspace dependency to the contract
version in the tarball.

```bash
pnpm install --frozen-lockfile
pnpm build:packages
PACK_DIR="$(mktemp -d)"
pnpm --filter @jiaqili/downloads-contract pack --out "$PACK_DIR/downloads-contract.tgz"
pnpm --filter @jiaqili/downloads pack --out "$PACK_DIR/downloads.tgz"

# Install in a fresh project outside the workspace.
mkdir "$PACK_DIR/consumer"
(
  cd "$PACK_DIR/consumer" && npm init --yes &&
    npm install --offline --ignore-scripts --no-audit --no-fund \
      "$PACK_DIR/downloads-contract.tgz" "$PACK_DIR/downloads.tgz"
)

npm publish "$PACK_DIR/downloads-contract.tgz" --dry-run --offline --ignore-scripts
npm publish "$PACK_DIR/downloads.tgz" --dry-run --offline --ignore-scripts
```

For an approved public release, publish the same tarballs in order. Wait until `npm view` reports
`0.1.0` before publishing the SDK.

```bash
npm publish "$PACK_DIR/downloads-contract.tgz" --registry https://registry.npmjs.org
npm view @jiaqili/downloads-contract@0.1.0 version --registry https://registry.npmjs.org
npm publish "$PACK_DIR/downloads.tgz" --registry https://registry.npmjs.org
```

Once both are public, consumers can install the SDK with `npm install @jiaqili/downloads`.

## License

GPL-3.0-or-later.
