export const PRIMARY_ORIGIN = "https://downloads.jiaqi.im";
export const LEGACY_ORIGIN = "https://download.jiaqi.im";
export const RELEASES_PATH = "/api/publish/inkpoint/releases";
export const PREFLIGHT_PATH = "/api/publish/inkpoint/preflight";
export const CATALOG_PATH = "/api/inkpoint/releases";
export const UPDATER_PATH = "/inkpoint/desktop/updater.json";
export const COMPLETE_PATH =
  /^\/api\/publish\/inkpoint\/releases\/rel_[a-f0-9]{24}\.gen_[a-f0-9]{24}\/complete$/u;
export const PROBE_PATH = /^\/inkpoint\/desktop\/([^/]+)\/([^/]+)$/u;

export function isDesktopVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const version =
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(
      value,
    );
  return (
    version !== null &&
    version[0] === value &&
    !version[1]?.split(".").some((identifier) => /^0\d+$/u.test(identifier))
  );
}

export function isAssetFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,199}$/u.test(value) &&
    !value.includes("..")
  );
}
