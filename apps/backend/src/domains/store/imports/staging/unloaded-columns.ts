import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { parseConsentCell } from '../../customers/consent/customer-consent';
import type { ImportRowIssue } from '../contracts/imports-contract';
import { phoneKey } from '../match/import-existing.core';
import { parseNumberCell, parsePhoneCell } from '../normalize/value-parsers';
import { PHONE_TITLE, entryRef } from './staging-layout';
import type { StagingColumnMapEntry } from './staging.types';

/**
 * Columns the importer knows and has no field for.
 *
 * Como dueño que trae su negocio, quiero que lo que mi archivo dice y Vendix no
 * guarda se vea en la fila, para no descubrir después que un proveedor quedó
 * como cliente o que se perdió un celular.
 *
 * «Revisar» already names every column that is not loaded; the row itself says
 * the ones that change what it means. What the person left out stays quiet.
 */

/** The value of the field was taken from another column of the row. */
export const TAKEN_CODE = 'value_from_other_column';
/** The row says something that is not loaded. */
export const NOT_LOADED_CODE = 'column_value_not_loaded';

export interface UnloadedColumn {
  ref: string;
  header: string;
}

/** Columns without a field that no person decided to leave out. */
export const unloadedColumns = (map: readonly StagingColumnMapEntry[]): UnloadedColumn[] =>
  map.flatMap((entry) => {
    const ref = entryRef(entry);
    return !entry.field && ref && entry.header && entry.decided_by !== 'user' ? [{ ref, header: String(entry.header) }] : [];
  });

interface Row {
  target: string | null;
  values: Readonly<Record<string, string>>;
  unloaded: readonly UnloadedColumn[];
}

const PEOPLE: readonly string[] = ['customers', 'suppliers', 'employees'];

const otherPhone = ({ target, values, unloaded }: Row): { header: string; phone: string } | null => {
  if (!target || !PEOPLE.includes(target)) return null;
  for (const { ref, header } of unloaded) {
    const text = values[ref]?.trim();
    if (text && PHONE_TITLE.test(headerKey(header)) && parsePhoneCell(text)) return { header, phone: text };
  }
  return null;
};

/** The row with the phone of «Celular» when the column of the phone is empty in it. `cleared`: the person left it empty. */
export function withOtherPhone(data: Record<string, unknown>, row: Row, cleared: boolean): Record<string, unknown> {
  if (cleared || String(data.phone ?? '').trim()) return data;
  const other = otherPhone(row);
  return other ? { ...data, phone: parsePhoneCell(other.phone) } : data;
}

interface Rule {
  targets: readonly string[];
  title: RegExp;
  /** `text`: the cell as `headerKey` reads it; `raw`: as it is. */
  says: (text: string, data: Readonly<Record<string, unknown>>, raw: string) => string | null;
}

const ALL: readonly string[] = ['products', ...PEOPLE];
const INACTIVE = /^(inactiv[oa]|inactive|desactivad[oa]|deshabilitad[oa]|disabled|archivad[oa]|archived|borrador|draft|descontinuad[oa]|discontinued|retirad[oa]|suspendid[oa]|bloquead[oa])$/;
const NOT_SHOWN = /^(no|n|false|falso|0|-1)$/;
const LEFT_OUT = 'Si no lo quieres, excluye la fila.';

/** Kinds of a mixed list of contacts, and the table each one belongs to. */
const KINDS: readonly { target: string; said: RegExp; table: string }[] = [
  { target: 'customers', said: /\b(clientes?|customers?)\b/, table: 'Clientes' },
  { target: 'suppliers', said: /\b(proveedor(es)?|suppliers?|vendors?)\b/, table: 'Proveedores' },
  { target: 'employees', said: /\b(emplead[oa]s?|employees?|trabajador(es)?)\b/, table: 'Empleados' },
];

const RULES: readonly (Rule | ((target: string) => Rule))[] = [
  (target) => ({
    targets: PEOPLE,
    title: /^(tipo|clase|clasificacion)( de)?( contacto| tercero| relacion)?$/,
    says: (text) => {
      const others = KINDS.filter((kind) => kind.target !== target && kind.said.test(text));
      if (others.length === 0) return null;
      const own = KINDS.find((kind) => kind.target === target);
      return own?.said.test(text)
        ? `aquí solo queda en ${own.table}. Súbela también en ${others.map((kind) => kind.table).join(' y ')}.`
        : `esta tabla se carga en ${own?.table}. Si no va ahí, excluye la fila y súbela en ${others.map((kind) => kind.table).join(' o ')}.`;
    },
  }),
  {
    targets: ALL,
    title: /^(estado|status|situacion|estado del? (producto|cliente|proveedor|empleado))$/,
    says: (text) => (INACTIVE.test(text) ? `eso no se carga: si es nuevo, entra activo. ${LEFT_OUT}` : null),
  },
  {
    targets: ALL,
    title: /^(published|publicad[oa]|activ[oa]|active|habilitad[oa]|visible)$/,
    says: (_text, _data, raw) => (NOT_SHOWN.test(raw.toLowerCase()) ? `eso no se carga: si es nuevo, entra activo. ${LEFT_OUT}` : null),
  },
  {
    targets: ['products'],
    title: /^(option ?1 value|variation name|nombre de (la )?variante)$/,
    says: (text) => (/^(default title|regular|normal|unica?|unico)$/.test(text) ? null : 'esa variante no se guarda. Agrégala al nombre del producto si la necesitas.'),
  },
  {
    targets: ['products'],
    title: /\b(compare at price|precio (de )?comparacion|precio (antes|anterior|tachado))\b/,
    says: (text) => ((parseNumberCell(text) ?? 0) > 0 ? 'ese precio anterior no se guarda: el producto entra solo con su precio de venta.' : null),
  },
  {
    targets: ['products'],
    title: /^tax status$/,
    says: (text, data) => (text === 'taxable' && !String(data.tax_category_names ?? '').trim() ? 'lleva impuesto, pero el archivo no dice cuál: un producto nuevo entra sin impuesto.' : null),
  },
  {
    targets: ['customers'],
    title: /\b(accepts? (email |sms )?marketing|acepta (correos|publicidad|promociones|marketing))\b/,
    says: (text) => (parseConsentCell(text) === false ? 'eso no se guarda. Para que quede que no acepta publicidad, elige esta columna como «Permiso para comunicarnos».' : null),
  },
];

/** `row.values`: the cells of the row; `data`: what it loads. */
export function unloadedNotices(row: Row, data: Readonly<Record<string, unknown>>, mapped: { phone?: string; cleared: boolean }): ImportRowIssue[] {
  const { target, values, unloaded } = row;
  if (!target) return [];
  const out: ImportRowIssue[] = [];
  const other = otherPhone(row);
  if (other && !mapped.cleared) {
    if (!mapped.phone) out.push({ field: 'phone', code: TAKEN_CODE, message: `El teléfono lo tomamos de «${other.header}».`, severity: 'warning' });
    else if (phoneKey(other.phone) !== phoneKey(mapped.phone)) {
      out.push({ field: 'phone', code: NOT_LOADED_CODE, message: `«${other.header}» dice «${other.phone}» y no se guarda: queda el teléfono ${mapped.phone}. Cámbialo si prefieres el otro.`, severity: 'warning' });
    }
  }
  const rules = RULES.map((rule) => (typeof rule === 'function' ? rule(target) : rule)).filter((rule) => rule.targets.includes(target));
  for (const { ref, header } of unloaded) {
    const text = values[ref]?.trim();
    if (!text) continue;
    for (const rule of rules) {
      if (!rule.title.test(headerKey(header))) continue;
      const message = rule.says(headerKey(text) || text, data, text);
      if (message) out.push({ code: NOT_LOADED_CODE, message: `«${header}» dice «${text}»: ${message}`, severity: 'warning' });
      break;
    }
  }
  return out;
}
