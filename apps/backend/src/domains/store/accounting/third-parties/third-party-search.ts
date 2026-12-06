import { Prisma } from '@prisma/client';
import { computeNitDv, onlyDigits } from '@common/utils/nit.util';
import type { RawQueryClient } from '../source-documents/source-document-resolver.service';

/**
 * FT2 · RT2.2: buscador de terceros por NIT o nombre para los filtros de
 * asientos y el libro auxiliar. Lee las líneas contables (el tercero tal como
 * quedó en el asiento) y los maestros de clientes, proveedores y empleados.
 *
 * Alcance (DT-32): siempre la organización de la petición; desde una tienda,
 * solo lo de esa tienda — clientes con membresía en ella, proveedores de la
 * tienda o compartidos por la organización (`store_id IS NULL`), empleados
 * asignados a ella y líneas visibles para ella. Nunca devuelve ids (DT-68): el
 * tercero se identifica por su NIT o, si no tiene, por su nombre.
 */

/**
 * NIT escrito como sea («900.123.456-7», «900123456») → solo el número, sin
 * DV. Un texto que no tiene forma de NIT (letras) devuelve vacío.
 */
export function thirdPartyTaxDigits(value: string): string {
  const trimmed = value.trim();
  if (!/^[\d.\s-]+$/.test(trimmed)) return '';
  const without_dv = /^[\d.\s]+-\s*\d$/.test(trimmed) ? trimmed.replace(/-\s*\d$/, '') : trimmed;
  return without_dv.replace(/\D/g, '');
}

/**
 * NIT tal como quedó guardado («900123456-7», «900.123.456», «900123456») →
 * número sin DV ni puntos y, si venía, su DV.
 */
export function splitStoredTaxId(tax_id: string | null | undefined): { digits: string; dv: string | null } {
  const text = (tax_id ?? '').trim();
  const dv_match = /^[\d.\s]+-\s*(\d)$/.exec(text);
  return {
    digits: thirdPartyTaxDigits(text) || onlyDigits(text),
    dv: dv_match ? dv_match[1] : null,
  };
}

/** «900123456» → «900.123.456» (como se escribe a mano). */
function dottedNit(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/**
 * FT2 · RT2.2: líneas que encuentra el buscador de terceros (texto libre, por
 * parte del NIT o del nombre). La lista de asientos filtra exacto con
 * `thirdPartyExactLineWhere`. Tercero buscado por NIT o nombre
 * (nunca por id, DT-68). El NIT se compara sin puntos ni DV.
 */
export function thirdPartyLineWhere(value: string): Prisma.accounting_entry_linesWhereInput {
  const text = value.trim();
  const digits = thirdPartyTaxDigits(text);
  const or: Prisma.accounting_entry_linesWhereInput[] = [
    { third_party_name: { contains: text, mode: 'insensitive' } },
  ];
  if (digits.length >= 3) or.push({ third_party_tax_id: { contains: digits } });
  return { OR: or };
}

/**
 * FT2 · RT4.1: líneas de UN tercero elegido en el buscador. `value` es su NIT
 * (sin DV ni puntos; se acepta también guardado como «NIT-DV») o, si no tiene
 * NIT, su nombre exacto (sin distinguir mayúsculas).
 */
export function thirdPartyExactLineWhere(value: string): Prisma.accounting_entry_linesWhereInput {
  const text = value.trim();
  const digits = thirdPartyTaxDigits(text);
  if (digits.length >= 3) {
    const dotted = dottedNit(digits);
    return {
      OR: [
        { third_party_tax_id: digits },
        { third_party_tax_id: { startsWith: `${digits}-` } },
        ...(dotted !== digits
          ? [{ third_party_tax_id: dotted }, { third_party_tax_id: { startsWith: `${dotted}-` } }]
          : []),
      ],
    };
  }
  return { third_party_name: { equals: text, mode: 'insensitive' } };
}

export type ThirdPartyOrigin = 'accounting' | 'customer' | 'supplier' | 'employee';

export interface ThirdPartySearchScope {
  organization_id: number;
  /** Tienda de la petición; null = toda la organización. */
  store_id: number | null;
}

export interface ThirdPartyResult {
  /** Valor para filtrar: NIT sin DV ni puntos o, sin NIT, el nombre. */
  value: string;
  name: string | null;
  tax_id: string | null;
  dv: string | null;
  document_type: string | null;
  /** Tipo del tercero en español («Cliente», «Proveedor»…). */
  type_label: string;
  /** «ACME S.A.S. · NIT 900123456-7». */
  display: string;
  /** Dónde se encontró: «Contabilidad», «Cliente»… */
  origins: string[];
}

/** Lo mínimo del cliente Prisma que hace falta para leer las líneas. */
export interface ThirdPartyLinesReader {
  accounting_entry_lines: {
    findMany(args: any): Promise<any[]>;
  };
}

export const THIRD_PARTY_TYPE_LABELS: Record<string, string> = {
  customer: 'Cliente',
  supplier: 'Proveedor',
  employee: 'Empleado',
  user: 'Usuario',
  other: 'Otro',
};

const ORIGIN_LABELS: Record<ThirdPartyOrigin, string> = {
  accounting: 'Contabilidad',
  customer: 'Cliente',
  supplier: 'Proveedor',
  employee: 'Empleado',
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** Búsquedas de menos letras devuelven vacío (evita listar a todos). */
export const THIRD_PARTY_MIN_SEARCH = 2;

interface Candidate {
  type: string | null;
  origin: ThirdPartyOrigin;
  name: string | null;
  tax_id: string | null;
  dv: string | null;
  document_type: string | null;
}

/** Clave estable del tercero: el NIT sin DV ni puntos o, sin NIT, el nombre. */
export function thirdPartyKey(tax_id: string | null | undefined, name: string | null | undefined): string {
  const { digits } = splitStoredTaxId(tax_id);
  return digits || (name ?? '').trim();
}

export async function searchThirdParties(
  db: RawQueryClient,
  lines: ThirdPartyLinesReader,
  lines_where: Prisma.accounting_entry_linesWhereInput,
  scope: ThirdPartySearchScope,
  search: string,
  limit?: number,
): Promise<ThirdPartyResult[]> {
  const text = (search ?? '').trim();
  if (text.length < THIRD_PARTY_MIN_SEARCH) return [];
  const take = Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const digits = thirdPartyTaxDigits(text);
  const like = `%${text}%`;
  const digits_like = digits.length >= 3 ? `%${digits}%` : null;

  const line_rows = await lines.accounting_entry_lines.findMany({
    where: { AND: [lines_where, thirdPartyLineWhere(text)] },
    distinct: ['third_party_type', 'third_party_tax_id', 'third_party_name'],
    select: {
      third_party_type: true,
      third_party_name: true,
      third_party_tax_id: true,
      third_party_dv: true,
      third_party_document_type: true,
    },
    take: take * 3,
  });

  const by_tax = (column: string) =>
    digits_like ? Prisma.sql` OR ${Prisma.raw(column)} ILIKE ${digits_like}` : Prisma.empty;
  const store_id = scope.store_id;

  const customers = await db.$queryRaw<Array<Record<string, string | null>>>(Prisma.sql`
    SELECT NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS name,
           u.document_number AS tax_id, u.verification_digit AS dv,
           u.document_type::text AS document_type
      FROM users u
     WHERE u.organization_id = ${scope.organization_id}
       AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                    WHERE ur.user_id = u.id AND r.name = 'customer')
       ${store_id != null
         ? Prisma.sql`AND EXISTS (SELECT 1 FROM store_users su WHERE su.user_id = u.id AND su.store_id = ${store_id})`
         : Prisma.empty}
       AND (CONCAT_WS(' ', u.first_name, u.last_name) ILIKE ${like}${by_tax('u.document_number')})
     LIMIT ${take}`);

  const suppliers = await db.$queryRaw<Array<Record<string, string | null>>>(Prisma.sql`
    SELECT s.name, s.tax_id, s.verification_digit AS dv, s.document_type
      FROM suppliers s
     WHERE s.organization_id = ${scope.organization_id}
       ${store_id != null ? Prisma.sql`AND (s.store_id = ${store_id} OR s.store_id IS NULL)` : Prisma.empty}
       AND (s.name ILIKE ${like}${by_tax('s.tax_id')})
     LIMIT ${take}`);

  const employees = await db.$queryRaw<Array<Record<string, string | null>>>(Prisma.sql`
    SELECT NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS name,
           e.document_number AS tax_id, NULL::text AS dv, e.document_type
      FROM employees e
     WHERE e.organization_id = ${scope.organization_id}
       ${store_id != null
         ? Prisma.sql`AND EXISTS (SELECT 1 FROM employee_stores es WHERE es.employee_id = e.id AND es.store_id = ${store_id})`
         : Prisma.empty}
       AND (CONCAT_WS(' ', e.first_name, e.last_name) ILIKE ${like}${by_tax('e.document_number')})
     LIMIT ${take}`);

  const candidates: Candidate[] = [
    ...line_rows.map((l) => ({
      type: l.third_party_type ?? null,
      origin: 'accounting' as const,
      name: l.third_party_name ?? null,
      tax_id: l.third_party_tax_id ?? null,
      dv: l.third_party_dv ?? null,
      document_type: l.third_party_document_type ?? null,
    })),
    ...customers.map((r) => ({ ...asCandidate(r), type: 'customer', origin: 'customer' as const })),
    ...suppliers.map((r) => ({ ...asCandidate(r), type: 'supplier', origin: 'supplier' as const })),
    ...employees.map((r) => ({ ...asCandidate(r), type: 'employee', origin: 'employee' as const })),
  ];

  const merged = new Map<string, ThirdPartyResult & { _types: Set<string> }>();
  for (const c of candidates) {
    const key = thirdPartyKey(c.tax_id, c.name);
    if (!key) continue;
    const stored = splitStoredTaxId(c.tax_id);
    const digits_key = stored.digits;
    const map_key = digits_key ? `nit:${digits_key}` : `name:${key.toLowerCase()}`;
    const current =
      merged.get(map_key) ??
      ({
        value: key,
        name: null,
        tax_id: digits_key || null,
        dv: null,
        document_type: null,
        type_label: '',
        display: '',
        origins: [],
        _types: new Set<string>(),
      } as ThirdPartyResult & { _types: Set<string> });
    current.name = current.name ?? c.name;
    current.document_type = current.document_type ?? (c.document_type ? String(c.document_type).toUpperCase() : null);
    current.dv = current.dv ?? (c.dv ? String(c.dv).slice(0, 1) : stored.dv);
    if (c.type) current._types.add(c.type);
    const origin = ORIGIN_LABELS[c.origin];
    if (!current.origins.includes(origin)) current.origins.push(origin);
    merged.set(map_key, current);
  }

  return [...merged.values()]
    .map(({ _types, ...r }) => {
      const doc_type = r.document_type ?? 'NIT';
      const dv =
        r.dv ??
        (r.tax_id && doc_type === 'NIT' && r.tax_id.length >= 9 ? computeNitDv(r.tax_id) : null);
      const number = r.tax_id ? (dv ? `${r.tax_id}-${dv}` : r.tax_id) : null;
      const labels = [..._types].map((t) => THIRD_PARTY_TYPE_LABELS[t] ?? 'Otro');
      return {
        ...r,
        dv,
        document_type: r.tax_id ? doc_type : r.document_type,
        type_label: [...new Set(labels)].join(', ') || 'Otro',
        display: [r.name, number ? `${doc_type} ${number}` : null].filter(Boolean).join(' · '),
      };
    })
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '', 'es'))
    .slice(0, take);
}

function asCandidate(row: Record<string, string | null>) {
  return {
    name: row.name ?? null,
    tax_id: row.tax_id ?? null,
    dv: row.dv ?? null,
    document_type: row.document_type ?? null,
  };
}
