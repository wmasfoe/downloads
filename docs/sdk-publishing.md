# SDK publishing

The Node SDK and `downloads-publish` send the same draft registration, presigned uploads and
completion request. Each invocation publishes one app, one version and one category. Use separate
invocations for desktop, Android and iOS. `stable` is the default channel. Select `beta` for a
release that should stay out of the public latest pointers.

## Repository config

Use Node.js 22.18 or newer for TypeScript config and built-in file globbing. Put
`downloads.config.ts` in the directory where the command runs. Node loads it as a regular module.
Use an ESM package (`"type": "module"`) with the default filename, or pass an explicit `.mts` file
from a CommonJS package. See [Node's TypeScript module rules](https://nodejs.org/docs/latest-v22.x/api/typescript.html).

```ts
import { defineConfig } from "@jiaqili/downloads";

export default defineConfig({
  app: "fieldnotes",
  desktop: {
    files: ["release artifacts/desktop/**/*.dmg", "release artifacts/desktop/updater.json"],
  },
  android: { files: ["release artifacts/android/*.apk"] },
  ios: { files: [] },
});
```

Categories are optional. When a command selects an omitted category or one with an empty list,
it fails before making requests. Each pattern must match a file. Paths are relative to the config
directory and can contain spaces. A literal file name takes precedence over interpreting the same
string as a glob. The CLI checks the full selected batch for duplicate names, mixed categories and
files that conflict with the selected category.

- `--config path/to/downloads.config.ts` or Action `config` selects one module, relative to the
  working directory when given a relative path. A missing or invalid explicit config fails even
  when the invocation supplies both app and files.
- The default config is loaded from the current working directory when app or files are omitted.
  Explicit `--app` or Action `app` overrides the config app.
- Explicit `--file` or Action `files` replaces the file list and takes paths relative to the working
  directory. The CLI accepts repeated flags and shell-expanded globs. Action `files` accepts one
  literal path or glob per line, including CRLF input. With explicit files, omitting the category
  preserves inference and the `desktop` fallback for generic filenames.
- When using config files, pass `--category` or Action `category` to select the batch. Always pass
  the release version. CLI `--url` overrides `DOWNLOAD_CENTER_URL`.

Load config only from a trusted release checkout. The config and its imports execute with the job's
permissions. Keep credentials out of the config. A publishing job should receive its app token
through the CI secret store. Keep the Worker URL, config path, notes path and artifact selection
under workflow control. Run publishing on protected release refs and keep secrets out of jobs that
build or execute untrusted pull-request code. Keep shell tracing off for the publish step and keep
presigned upload URLs out of job logs. [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)

## CLI in CI

Install the SDK version that provides repository config with your normal frozen-lockfile install.
Export `DOWNLOAD_CENTER_URL` from the CI job's trusted configuration and inject
`DOWNLOAD_CENTER_TOKEN` as a secret for the publish step. `RELEASE_VERSION` comes from the build.

```sh
./node_modules/.bin/downloads-publish --version "$RELEASE_VERSION" --category android
```

Add `--dry-run` to preview the selected files and their versioned paths. The preview needs the
base URL and local artifacts. It performs no uploads or API requests and needs no token.

## GitHub Action

Set up Node.js 22.18 or newer on the runner's `PATH`, check out the trusted release ref and stage the
files before calling the Action. Replace `PINNED_COMMIT_SHA` with the full reviewed commit SHA for
the v2-ready bundle.

```yaml
- uses: wmasfoe/downloads@PINNED_COMMIT_SHA
  with:
    version: ${{ steps.version.outputs.version }}
    category: android
    config: downloads.config.ts
    url: https://downloads.example.com
    token: ${{ secrets.DOWNLOAD_CENTER_TOKEN }}
```

If the config imports `defineConfig`, install its SDK dependency in the checkout first. The Action
bundle itself has no install step. A config with `export default { app, android: { files: [...] } }`
can run without that import. The `config` input can be omitted for the default working-directory
config. For explicit selection, use `app` and `files` in the `with` block.

```yaml
app: fieldnotes
files: |
  release artifacts/android/*.apk
  release artifacts/android/Build notes.txt
```

## md-editor desktop release

For md-editor's first rollout, use `@jiaqili/downloads@0.1.0` and md-editor's existing updater
manifest generator. Stage its signed payloads, the matching `.sig` files, `updater.json` and
installer scripts in a desktop-only directory. Keep the separately generated GitHub fallback
manifest and its signed GitHub release assets available to existing clients. Use app `inkpoint`
and point `DOWNLOAD_CENTER_URL` at the approved publish endpoint for the release job.

```sh
./node_modules/.bin/downloads-publish \
  --app inkpoint --version "$RELEASE_VERSION" --category desktop \
  --file "release artifacts/desktop/"* --tag "$RELEASE_TAG"
```

The [desktop artifact list in the README](../README.md#from-github-actions) names the installers
and related files. Publish the same bytes that the upstream workflow signed. Verify the packaged
updater's platform keys and the primary and fallback endpoints as part of the consumer rollout.

## Tauri updater manifest

An optional `@jiaqili/downloads/tauri` entry converts upstream-signed file names, signature contents
and platform keys into Tauri's static updater JSON. `fileName` is the final published file name,
and each entry receives a public `/<app>/desktop/<version>/<fileName>` URL. `platforms` lists the
keys that should point to that payload. Several platform aliases can share one file and signature.
The helper uses the signature text as supplied, including its newline, and the application build
owns signing and Tauri's verification configuration. [Tauri static JSON format](https://v2.tauri.app/plugin/updater/#static-json-file)

```js
import { readFile, writeFile } from "node:fs/promises";
import { createTauriManifest } from "@jiaqili/downloads/tauri";

const directory = new URL("./release artifacts/desktop/", import.meta.url);
const fileName = "Fieldnotes universal.app.tar.gz";
const manifest = createTauriManifest({
  app: "fieldnotes",
  baseUrl: "https://downloads.example.com",
  version: "1.2.3",
  artifacts: [
    {
      fileName,
      signature: await readFile(new URL(`${fileName}.sig`, directory), "utf8"),
      platforms: ["darwin-aarch64", "darwin-x86_64"],
    },
  ],
});
await writeFile(new URL("updater.json", directory), JSON.stringify(manifest, null, 2) + "\n");
```

Add entries for the Windows, Linux and any other targets configured by the app. Include the
generated `updater.json` and its signed payloads in the desktop release.

## Token scopes and public reads

On the least-privilege Worker, app tokens grant the following operations explicitly.

| Scope     | Operation                                                 |
| --------- | --------------------------------------------------------- |
| `publish` | Preflight, register and complete releases for the app     |
| `read`    | Inspect a release through the authenticated publish route |
| `yank`    | Withdraw a release                                        |
| `purge`   | Purge the app's edge cache                                |

Use a publish-only token in the release job. Grant inspection or maintenance scopes only to
workflows that perform those operations. Older Workers granted inspection, yank and purge to
tokens with `publish` as well. The permission check follows the Worker version, independently of
which SDK or Action version sends the request. Public release history and version manifests use
anonymous requests through the browser-compatible `@jiaqili/downloads/read` entry.

A release workflow can call `GET /api/publish/:app/preflight` with its `publish` bearer before
registering. Pass the category, unprefixed version and channel, then require a matching coordinate
with state `available` or `draft`. The Worker checks the coordinate again on registration. SDK and
Action dry runs remain local. [Worker permissions and preflight contract](worker-publish-permissions.md)
