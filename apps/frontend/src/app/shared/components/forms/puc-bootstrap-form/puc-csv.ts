/**
 * r3 H2 — CSV of a custom chart of accounts, as a contador exports it:
 * comma, semicolon or tab separated, names with commas in quotes
 * («"Transporte, fletes y acarreos"»), types in any case or in Spanish, or no
 * type column at all (derived from the PUC class). Every row is validated
 * here, before anything is sent; the backend validates the whole file again
 * and imports it in one transaction (`POST …/chart-of-accounts/import`).
 */

export type PucAccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export interface PucCsvRow {
  code: string;
  name: string;
  account_type: PucAccountType;
  parent_code?: string;
}

export interface PucCsvError {
  /** Line of the file (1 = header). */
  line: number;
  message: string;
}

export interface PucCsvResult {
  rows: PucCsvRow[];
  errors: PucCsvError[];
}

function plain(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s_]+/g, ' ')
    .trim();
}

/** Same synonyms as the backend import (`account-import.util.ts`). */
const TYPE_SYNONYMS: Record<string, PucAccountType> = {
  asset: 'asset',
  assets: 'asset',
  activo: 'asset',
  activos: 'asset',
  liability: 'liability',
  liabilities: 'liability',
  pasivo: 'liability',
  pasivos: 'liability',
  equity: 'equity',
  patrimonio: 'equity',
  capital: 'equity',
  revenue: 'revenue',
  income: 'revenue',
  ingreso: 'revenue',
  ingresos: 'revenue',
  expense: 'expense',
  expenses: 'expense',
  gasto: 'expense',
  gastos: 'expense',
  costo: 'expense',
  costos: 'expense',
  'costo de ventas': 'expense',
  'costos de ventas': 'expense',
  'costos de produccion': 'expense',
  'costos de produccion o de operacion': 'expense',
};

/** Type by PUC class: 1 asset, 2 liability, 3 equity, 4 revenue, 5/6/7 expense. */
export function pucTypeForCode(code: string): PucAccountType | null {
  const by_class: Record<string, PucAccountType> = {
    '1': 'asset',
    '2': 'liability',
    '3': 'equity',
    '4': 'revenue',
    '5': 'expense',
    '6': 'expense',
    '7': 'expense',
  };
  return by_class[code.charAt(0)] ?? null;
}

const HEADER_ALIASES: Record<string, 'code' | 'name' | 'account_type' | 'parent_code'> = {
  code: 'code',
  codigo: 'code',
  cuenta: 'code',
  'codigo cuenta': 'code',
  name: 'name',
  nombre: 'name',
  descripcion: 'name',
  'nombre cuenta': 'name',
  'account type': 'account_type',
  type: 'account_type',
  tipo: 'account_type',
  'tipo cuenta': 'account_type',
  'parent code': 'parent_code',
  parent: 'parent_code',
  padre: 'parent_code',
  'codigo padre': 'parent_code',
  'cuenta padre': 'parent_code',
};

/** Separator of the header line: the one that splits it the most (outside quotes). */
function detectDelimiter(header_line: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of header_line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch]++;
  }
  const [best, count] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return count > 0 ? best : ',';
}

/** RFC 4180 records: quoted fields may hold the separator, `""` and line breaks. */
function readRecords(text: string, delimiter: string): Array<{ line: number; cells: string[] }> {
  const records: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start_line = 1;
  const push_record = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim() !== '')) records.push({ line: start_line, cells });
    cells = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === '\n') line++;
        cell += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      push_record();
      line++;
      start_line = line;
    } else cell += ch;
  }
  push_record();
  return records;
}

export function parsePucCsv(raw_text: string): PucCsvResult {
  const text = raw_text.replace(/^﻿/, '');
  const first_line = text.split(/\r?\n/, 1)[0] ?? '';
  const records = readRecords(text, detectDelimiter(first_line));
  const errors: PucCsvError[] = [];
  if (records.length < 2) {
    return { rows: [], errors: [{ line: 1, message: 'El archivo no tiene cuentas: necesita un encabezado y al menos una fila.' }] };
  }

  const header = records[0].cells.map((h) => HEADER_ALIASES[plain(h)]);
  const idx = (field: 'code' | 'name' | 'account_type' | 'parent_code') => header.indexOf(field);
  if (idx('code') < 0 || idx('name') < 0) {
    return {
      rows: [],
      errors: [{ line: 1, message: 'El encabezado debe tener las columnas code y name (o código y nombre).' }],
    };
  }

  const rows: PucCsvRow[] = [];
  const seen = new Map<string, number>();
  for (const { line, cells } of records.slice(1)) {
    if (cells.length > header.length) {
      errors.push({
        line,
        message: `Tiene ${cells.length} columnas y el encabezado ${header.length}: si un nombre lleva el separador (por ejemplo una coma), escríbelo entre comillas.`,
      });
      continue;
    }
    const at = (i: number) => (i >= 0 ? (cells[i] ?? '').trim() : '');
    const code = at(idx('code'));
    const name = at(idx('name'));
    if (!/^\d{1,20}$/.test(code)) {
      errors.push({ line, message: `El código «${code}» no es válido: usa solo dígitos.` });
      continue;
    }
    if (!name) {
      errors.push({ line, message: `La cuenta ${code} no tiene nombre.` });
      continue;
    }
    const type_text = at(idx('account_type'));
    const account_type = type_text ? TYPE_SYNONYMS[plain(type_text)] : pucTypeForCode(code);
    if (!account_type) {
      errors.push({
        line,
        message: type_text
          ? `El tipo «${type_text}» de la cuenta ${code} no se reconoce: usa activo, pasivo, patrimonio, ingreso o gasto.`
          : `La cuenta ${code} es de una clase sin tipo en Vendix (8 o 9, cuentas de orden): indica su tipo o quítala.`,
      });
      continue;
    }
    const first = seen.get(code);
    if (first !== undefined) {
      errors.push({ line, message: `La cuenta ${code} está repetida (también en la línea ${first}).` });
      continue;
    }
    seen.set(code, line);
    const parent_code = at(idx('parent_code'));
    rows.push({ code, name, account_type, ...(parent_code && { parent_code }) });
  }
  return { rows, errors };
}

/** Row errors the backend import returns in `details.row_errors`. */
export function readImportRowErrors(details: unknown): string[] {
  const list = (details as { row_errors?: unknown } | null)?.row_errors;
  if (!Array.isArray(list)) return [];
  return list
    .map((e) => (e && typeof e === 'object' ? (e as { code?: unknown; message?: unknown }) : null))
    .filter((e): e is { code?: unknown; message?: unknown } => !!e && typeof e.message === 'string')
    .map((e) => String(e.message));
}
