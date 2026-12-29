/**
 * File names of the payroll annex (numerals 3.3 to 3.5): `nie`/`niae`/`z` +
 * NIT without DV (10 digits) + 2-digit year + consecutive (8 hex digits).
 *
 * Not the invoice naming: payroll has no `ppp` software code. The DIAN reads
 * these names by fixed positions, so a wrong length loses the file silently.
 */
export type NominaFileTag = 'nie' | 'niae' | 'z';

export function buildNominaFileName(
  tag: NominaFileTag,
  parts: { nit: string; issue_date: string; consecutive: string },
): string {
  const nit = parts.nit.replace(/\D/g, '');
  const consecutive = Number(parts.consecutive);
  if (!nit || nit.length > 10) {
    throw new Error(`NIT no válido para nombrar la nómina electrónica: «${parts.nit}».`);
  }
  if (
    !Number.isInteger(consecutive) ||
    consecutive < 1 ||
    consecutive > 0xffffffff
  ) {
    throw new Error(
      `El consecutivo de nómina electrónica debe ser un número entero: «${parts.consecutive}».`,
    );
  }
  const body =
    nit.padStart(10, '0') +
    parts.issue_date.slice(2, 4) +
    consecutive.toString(16).toUpperCase().padStart(8, '0');
  return `${tag}${body}.${tag === 'z' ? 'zip' : 'xml'}`;
}
