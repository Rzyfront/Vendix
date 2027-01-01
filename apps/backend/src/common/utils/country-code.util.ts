/**
 * Código ISO 3166-1 de un país escrito por una persona: «Colombia», «ecuador»,
 * «Estados Unidos» o «CO». Un código de 2 o 3 letras queda como viene, en
 * mayúsculas. `null` = no se reconoce.
 */
const keyOf = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim();

/** Nombres de uso corriente que la lista oficial escribe de otra forma. */
const ALIASES: Readonly<Record<string, string>> = {
  'ee uu': 'US',
  birmania: 'MM',
  eeuu: 'US',
  'estados unidos de america': 'US',
  'united states of america': 'US',
  holanda: 'NL',
  inglaterra: 'GB',
  'republica de colombia': 'CO',
};

let byName: ReadonlyMap<string, string> | undefined;

function countryNames(): ReadonlyMap<string, string> {
  if (byName) return byName;
  const names = new Map<string, string>();
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  for (const language of ['es', 'en']) {
    const display = new Intl.DisplayNames([language], { type: 'region', fallback: 'none' });
    for (const a of letters) {
      for (const b of letters) {
        const code = `${a}${b}`;
        // Códigos retirados (DD, ZR, BU) repiten el nombre de un país de hoy.
        if (Intl.getCanonicalLocales(`und-${code}`)[0] !== `und-${code}`) continue;
        const name = display.of(code);
        // «Zona desconocida», la Unión Europea y Naciones Unidas no son un país.
        if (name && !['ZZ', 'EU', 'EZ', 'UN', 'XA', 'XB'].includes(code) && !names.has(keyOf(name))) names.set(keyOf(name), code);
      }
    }
  }
  for (const [name, code] of Object.entries(ALIASES)) names.set(name, code);
  byName = names;
  return names;
}

export function countryCodeOf(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  if (/^[a-z]{2,3}$/i.test(text)) return text.toUpperCase();
  const key = keyOf(text);
  return key ? (countryNames().get(key) ?? null) : null;
}
