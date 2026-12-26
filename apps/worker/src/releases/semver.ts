function parts(version: string): [string[], string[] | undefined] {
  const clean = version.replace(/^(?:(?:desktop|android|mobile|ios-ipa)-)?v/i, "");
  const [value] = clean.split("+", 1);
  const separator = value.indexOf("-");
  if (separator < 0) return [value.split("."), undefined];
  return [value.slice(0, separator).split("."), value.slice(separator + 1).split(".")];
}

function compareNumber(left: string, right: string): number {
  const a = left.replace(/^0+(?=\d)/, "");
  const b = right.replace(/^0+(?=\d)/, "");
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export function compareSemver(a: string, b: string): number {
  const [left, leftPre] = parts(a);
  const [right, rightPre] = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const order = compareNumber(left[index] ?? "0", right[index] ?? "0");
    if (order) return order;
  }
  if (!leftPre || !rightPre) return Number(!leftPre) - Number(!rightPre);
  for (let index = 0; index < Math.min(leftPre.length, rightPre.length); index++) {
    const leftPart = leftPre[index];
    const rightPart = rightPre[index];
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const order = compareNumber(leftPart, rightPart);
      if (order) return order;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return leftPre.length - rightPre.length;
}

export function isStableVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/.test(version);
}

/** Stable-channel prereleases are eligible until a final version is available. */
export function compareStableChannelVersions(a: string, b: string): number {
  return Number(isStableVersion(a)) - Number(isStableVersion(b)) || compareSemver(a, b);
}
