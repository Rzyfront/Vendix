/** El orden importa: Edge y Opera también dicen «Chrome», y Chrome «Safari». */
const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Version\/.*Safari\//, 'Safari'],
];

/** iPhone y iPad dicen «Mac OS X», y Android dice «Linux». */
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'Mac'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

const find = (list: ReadonlyArray<[RegExp, string]>, value: string) =>
  list.find(([pattern]) => pattern.test(value))?.[1];

/**
 * «Chrome en Windows» a partir del User-Agent, o `null` si no se reconoce.
 * Solo devuelve nombres de estas listas, nunca texto que mandó el cliente.
 */
export function describeLoginDevice(userAgent?: string | null): string | null {
  if (!userAgent) return null;
  const browser = find(BROWSERS, userAgent);
  const system = find(SYSTEMS, userAgent);
  if (browser && system) return `${browser} en ${system}`;
  return browser ?? system ?? null;
}
