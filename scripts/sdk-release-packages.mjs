// Order matters: the SDK tarball depends on this exact version of the contract.
export const sdkPackages = [
  {
    name: "@jiaqili/downloads-contract",
    dir: "packages/contract",
    archive: "downloads-contract.tgz",
  },
  { name: "@jiaqili/downloads", dir: "packages/client", archive: "downloads.tgz" },
];

export function stableVersion(version) {
  return typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version);
}
