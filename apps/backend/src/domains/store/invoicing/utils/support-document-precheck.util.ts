import type {
  DianCustomerData,
  DianInvoiceControl,
} from '../providers/dian-direct/interfaces/dian-config.interface';
import type { DianNumberingRange } from '../providers/dian-direct/dian-numbering-range.parser';
import { DIAN_ID_TYPES } from '../providers/dian-direct/constants/dian-document-types';

/** Tabla 16.2.1 del anexo: documentos con los que se declara a un no residente. */
const NON_RESIDENT_ID_CODES = new Set(['21', '22', '41', '42', '47', '50']);

/** DSAJ73: en Colombia el código postal tiene 6 dígitos. */
const COLOMBIA_POSTAL_CODE = /^\d{6}$/;

export const hasColombianPostalCode = (value?: string | null): boolean =>
  COLOMBIA_POSTAL_CODE.test((value ?? '').trim());

/** Procedencia del vendedor cuando quien llama no la declaró (tiendas y API). */
export function isResidentSupportSeller(
  seller: Pick<DianCustomerData, 'document_type'>,
): boolean {
  const type = (seller.document_type ?? '').trim().toUpperCase();
  return !NON_RESIDENT_ID_CODES.has(DIAN_ID_TYPES[type] ?? type);
}

/** DSAJ08a: a un vendedor residente la DIAN le exige el código postal. */
export const lacksSupportPostalCode = (
  seller: Pick<DianCustomerData, 'document_type'>,
  postal_code?: string | null,
): boolean =>
  isResidentSupportSeller(seller) && !hasColombianPostalCode(postal_code);

const same = (a?: string | null, b?: string | null): boolean =>
  (a ?? '').trim().toUpperCase() === (b ?? '').trim().toUpperCase();

const EDIT = 'Corrígela en Resoluciones y vuelve a enviar.';
/** El documento ya tomó número: estos datos de su resolución no se pueden editar. */
const RECREATE =
  'Ese dato ya no se puede cambiar: crea la resolución correcta, descarta o anula este documento y vuelve a hacerlo.';
/** El número de autorización queda fijo en tiendas; en Super Admin se edita. */
const EDIT_OR_RECREATE =
  'Corrígelo en Resoluciones y vuelve a enviar. Si no te deja cambiarlo, crea la resolución correcta, descarta o anula este documento y vuelve a hacerlo.';

export interface NumberingMismatch {
  detail: string;
  fix: string;
}

/**
 * Compara la numeración que se va a declarar con la que la DIAN dice tener
 * autorizada (DSAB05b, DSAB07b, DSAB08b, DSAB11b, DSAB12b: todas rechazo).
 *
 * Devuelve la diferencia y cómo corregirla, o `null` si coincide o si la DIAN no
 * reportó ni ese prefijo ni esa resolución: sin un dato suyo que contradiga el
 * nuestro no se bloquea.
 */
export function describeNumberingMismatch(
  control: DianInvoiceControl,
  ranges: DianNumberingRange[],
): NumberingMismatch | null {
  const with_prefix = ranges.filter((range) =>
    same(range.prefix, control.prefix),
  );
  if (with_prefix.length === 0) {
    // DSAB10b: la misma resolución, autorizada con otro prefijo.
    const prefixes = ranges
      .filter(
        (range) =>
          range.prefix &&
          same(range.resolution_number, control.invoice_authorization),
      )
      .map((range) => range.prefix);
    if (prefixes.length === 0) return null;
    return {
      detail: `el prefijo guardado es ${control.prefix} y la DIAN tiene ${[...new Set(prefixes)].join(', ')}`,
      fix: RECREATE,
    };
  }

  const same_resolution = with_prefix.filter((range) =>
    same(range.resolution_number, control.invoice_authorization),
  );
  if (same_resolution.length === 0) {
    const authorized = with_prefix
      .map((range) => range.resolution_number)
      .filter(Boolean)
      .join(', ');
    if (!authorized) return null;
    return {
      detail: `el número de autorización guardado es ${control.invoice_authorization} y la DIAN tiene ${authorized}`,
      fix: EDIT_OR_RECREATE,
    };
  }

  const START = 'el número inicial';
  const differences = same_resolution.map((range) =>
    (
      [
        [START, control.range_from, range.range_from],
        ['el número final', control.range_to, range.range_to],
        [
          'la fecha de inicio',
          control.authorization_start_date,
          range.valid_from?.slice(0, 10),
        ],
        [
          'la fecha de vencimiento',
          control.authorization_end_date,
          range.valid_to?.slice(0, 10),
        ],
      ] as const
    )
      // Lo que la DIAN no reporta no es una diferencia.
      .filter(
        ([, saved, dian]) => dian != null && String(saved) !== String(dian),
      )
      .map(([label, saved, dian]) => ({
        label,
        text: `${label} ${label.startsWith('la ') ? 'guardada' : 'guardado'} es ${saved} y la DIAN tiene ${dian}`,
      })),
  );
  // Basta con que uno de sus rangos coincida del todo.
  if (differences.some((items) => items.length === 0)) return null;
  return {
    detail: differences[0].map(({ text }) => text).join('; '),
    fix: differences[0].some(({ label }) => label === START) ? RECREATE : EDIT,
  };
}
