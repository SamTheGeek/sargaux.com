/** "Safari on iPhone", from a user agent. For recognizing your own devices, nothing more. */
export function deviceName(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  const first = (pairs: [RegExp, string][]) => pairs.find(([pattern]) => pattern.test(userAgent))?.[1];
  const browser = first([
    [/Edg/, 'Edge'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/Chrome|CriOS/, 'Chrome'],
    [/Safari/, 'Safari'],
  ]);
  const device = first([
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Macintosh/, 'Mac'],
    [/Windows/, 'Windows'],
  ]);
  return [browser ?? 'Browser', device && `on ${device}`].filter(Boolean).join(' ');
}
