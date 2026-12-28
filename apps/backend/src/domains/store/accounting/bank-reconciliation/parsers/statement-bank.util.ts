import { OTHER_BANK_CODE, findColombianBank } from '../../../../../common/banks/colombian-banks';

/**
 * QUI-1330 — `tested`: su lectura se comprobó con un extracto real; los demás
 * se leen por el nombre de las columnas.
 */
export interface StatementBank {
  code: string;
  name: string;
  tested: boolean;
}

const TESTED_BANKS: readonly string[] = ['nequi'];

/** El banco que nombra un texto, según la lista única (`common/banks`). */
export function findBank(text: string): StatementBank | null {
  const found = findColombianBank(text);
  if (!found) return null;
  const { code, name } = found;
  return { code, name, tested: TESTED_BANKS.includes(code) };
}

/**
 * El banco de una cuenta de la tienda. Con «Otro» es `null` aunque el texto
 * nombre a un banco conocido: la persona dijo que no es ninguno (QUI-1461).
 */
export function findAccountBank(account: {
  bank_name?: string | null;
  bank_code?: string | null;
}): StatementBank | null {
  return account.bank_code === OTHER_BANK_CODE
    ? null
    : findBank(account.bank_name ?? '');
}

/** Los únicos que se buscan entre los movimientos de un extracto. */
const BODY_BANKS: readonly string[] = [
  'nequi',
  'daviplata',
  'davivienda',
  'bancolombia',
  'bbva',
  'banco_bogota',
];

/**
 * El banco según todo el texto de un extracto, cuando el encabezado no lo dice.
 * Un pago a «Mercado Pago» o una transferencia a otro banco no dice de quién es.
 */
export function findBankInBody(text: string): StatementBank | null {
  const found = findBank(text);
  return found && BODY_BANKS.includes(found.code) ? found : null;
}

/** Compara por los últimos dígitos: el extracto puede tapar los primeros. */
export function compareAccountNumbers(
  printed: string | undefined,
  registered: string,
): 'match' | 'mismatch' | 'unknown' {
  const tail = (value: string) =>
    /(\d+)$/.exec(value.replace(/[\s.-]/g, ''))?.[1] ?? '';
  const left = tail(printed ?? '');
  const right = tail(registered);
  if (left.length < 4 || right.length < 4) return 'unknown';
  const same = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);
  // Uno puede traer los ceros de adelante y el otro no.
  const short = (value: string) => value.replace(/^0+(?=\d{4})/, '');
  return same(left, right) || same(short(left), short(right))
    ? 'match'
    : 'mismatch';
}
