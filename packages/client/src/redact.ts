export function redactPublishText(value: string, token?: string): string {
  const redacted = token ? value.replaceAll(token, "[redacted]") : value;
  return redacted.replace(
    /(X-Amz-(?:Credential|Security-Token|Signature)=)[^&\s"'<>]+/gi,
    "$1[redacted]",
  );
}
