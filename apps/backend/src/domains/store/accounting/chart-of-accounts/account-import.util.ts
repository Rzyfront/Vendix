import {
  AccountNatureEnum,
  AccountTypeEnum,
  natureForAccount,
} from './dto/create-account.dto';

/**
 * r3 H2 — import of a whole custom chart of accounts (CSV of the fiscal
 * wizard) as ONE validated plan: every row is checked before anything is
 * written, so the plan is never left half imported, and rows whose code the
 * plan already has are skipped, so a retry is idempotent.
 */

export interface ImportAccountRow {
  code: string;
  name: string;
  /** Free text: `asset`, `Activo`, `GASTOS`… or empty (derived from the class). */
  account_type?: string | null;
  parent_code?: string | null;
}

export interface ExistingPlanAccount {
  id: number;
  code: string;
  name: string;
  level: number;
  accepts_entries: boolean;
  account_type: string;
  nature: string;
}

export interface PlannedAccount {
  code: string;
  name: string;
  account_type: AccountTypeEnum;
  nature: AccountNatureEnum;
  /** Code of the parent, in the plan or earlier in this import. */
  parent_code: string | null;
  level: number;
  accepts_entries: boolean;
}

export interface ImportRowError {
  /** 1-based position of the row in the request. */
  row: number;
  code: string;
  message: string;
}

export interface AccountImportPlan {
  /** Accounts to create, parents before children. */
  creates: PlannedAccount[];
  /** Codes the plan already has (left untouched). */
  skipped: string[];
  errors: ImportRowError[];
}

function plain(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const TYPE_SYNONYMS: Record<string, AccountTypeEnum> = {
  asset: AccountTypeEnum.ASSET,
  assets: AccountTypeEnum.ASSET,
  activo: AccountTypeEnum.ASSET,
  activos: AccountTypeEnum.ASSET,
  liability: AccountTypeEnum.LIABILITY,
  liabilities: AccountTypeEnum.LIABILITY,
  pasivo: AccountTypeEnum.LIABILITY,
  pasivos: AccountTypeEnum.LIABILITY,
  equity: AccountTypeEnum.EQUITY,
  patrimonio: AccountTypeEnum.EQUITY,
  capital: AccountTypeEnum.EQUITY,
  revenue: AccountTypeEnum.REVENUE,
  income: AccountTypeEnum.REVENUE,
  ingreso: AccountTypeEnum.REVENUE,
  ingresos: AccountTypeEnum.REVENUE,
  expense: AccountTypeEnum.EXPENSE,
  expenses: AccountTypeEnum.EXPENSE,
  gasto: AccountTypeEnum.EXPENSE,
  gastos: AccountTypeEnum.EXPENSE,
  costo: AccountTypeEnum.EXPENSE,
  costos: AccountTypeEnum.EXPENSE,
  'costo de ventas': AccountTypeEnum.EXPENSE,
  'costos de ventas': AccountTypeEnum.EXPENSE,
  'costos de produccion': AccountTypeEnum.EXPENSE,
  'costos de produccion o de operacion': AccountTypeEnum.EXPENSE,
};

/**
 * Account type of a PUC code by its class (Decreto 2650 and Vendix PUC):
 * 1 asset, 2 liability, 3 equity, 4 revenue, 5/6/7 expenses and costs.
 * Memorandum classes (8, 9) have no type in Vendix: null.
 */
export function accountTypeForCode(code: string): AccountTypeEnum | null {
  switch (code.trim().charAt(0)) {
    case '1':
      return AccountTypeEnum.ASSET;
    case '2':
      return AccountTypeEnum.LIABILITY;
    case '3':
      return AccountTypeEnum.EQUITY;
    case '4':
      return AccountTypeEnum.REVENUE;
    case '5':
    case '6':
    case '7':
      return AccountTypeEnum.EXPENSE;
    default:
      return null;
  }
}

/**
 * Normalizes a free-text type (any case, Spanish or English); empty → the
 * class of the code. `undefined` when the text is not a known type.
 */
export function normalizeAccountType(
  raw: string | null | undefined,
  code: string,
): AccountTypeEnum | null | undefined {
  const text = plain(raw ?? '');
  if (!text) return accountTypeForCode(code);
  return TYPE_SYNONYMS[text];
}

/**
 * Validates and orders a whole import against the current plan. Pure: the
 * caller writes `creates` in one transaction only when `errors` is empty.
 */
export function planAccountImport(
  rows: readonly ImportAccountRow[],
  existing: readonly ExistingPlanAccount[],
): AccountImportPlan {
  const errors: ImportRowError[] = [];
  const by_code_existing = new Map(existing.map((a) => [a.code, a]));
  const seen = new Map<string, number>();
  const candidates: Array<ImportAccountRow & { row: number; code: string; name: string }> = [];

  rows.forEach((raw, index) => {
    const row = index + 1;
    const code = String(raw.code ?? '').trim();
    const name = String(raw.name ?? '').trim();
    if (!/^\d{1,20}$/.test(code)) {
      errors.push({ row, code, message: `El código «${code}» no es válido: usa solo dígitos (máximo 20).` });
      return;
    }
    if (!name) {
      errors.push({ row, code, message: `La cuenta ${code} no tiene nombre.` });
      return;
    }
    if (name.length > 255) {
      errors.push({ row, code, message: `El nombre de la cuenta ${code} supera 255 caracteres.` });
      return;
    }
    const first = seen.get(code);
    if (first !== undefined) {
      errors.push({ row, code, message: `La cuenta ${code} está repetida en el archivo (también en la fila ${first}).` });
      return;
    }
    seen.set(code, row);
    candidates.push({ ...raw, row, code, name });
  });

  const all_codes = new Set<string>([...by_code_existing.keys(), ...seen.keys()]);
  const longestParent = (code: string): string | null => {
    for (let len = code.length - 1; len >= 1; len--) {
      const prefix = code.slice(0, len);
      if (all_codes.has(prefix)) return prefix;
    }
    return null;
  };
  const hasChildren = (code: string): boolean => {
    for (const other of all_codes) {
      if (other !== code && other.startsWith(code)) return true;
    }
    return false;
  };

  candidates.sort((a, b) => a.code.localeCompare(b.code));
  const planned = new Map<string, PlannedAccount>();
  const creates: PlannedAccount[] = [];
  const skipped: string[] = [];

  for (const c of candidates) {
    if (by_code_existing.has(c.code)) {
      skipped.push(c.code);
      continue;
    }
    const account_type = normalizeAccountType(c.account_type, c.code);
    if (account_type === undefined) {
      errors.push({
        row: c.row,
        code: c.code,
        message: `El tipo «${String(c.account_type).trim()}» de la cuenta ${c.code} no se reconoce: usa activo, pasivo, patrimonio, ingreso o gasto (o deja la columna vacía).`,
      });
      continue;
    }
    if (account_type === null) {
      errors.push({
        row: c.row,
        code: c.code,
        message: `La cuenta ${c.code} es de una clase sin tipo en Vendix (8 o 9, cuentas de orden): indica su tipo o quítala del archivo.`,
      });
      continue;
    }

    const declared_parent = String(c.parent_code ?? '').trim();
    let parent_code: string | null;
    if (declared_parent) {
      if (!c.code.startsWith(declared_parent) || c.code === declared_parent) {
        errors.push({
          row: c.row,
          code: c.code,
          message: `La cuenta ${c.code} no puede estar bajo ${declared_parent}: el código de una subcuenta empieza por el de su cuenta padre.`,
        });
        continue;
      }
      if (!all_codes.has(declared_parent)) {
        errors.push({
          row: c.row,
          code: c.code,
          message: `La cuenta padre ${declared_parent} de ${c.code} no está en el archivo ni en tu plan de cuentas.`,
        });
        continue;
      }
      parent_code = declared_parent;
    } else {
      parent_code = longestParent(c.code);
      if (!parent_code && c.code.length > 1) {
        errors.push({
          row: c.row,
          code: c.code,
          message: `La cuenta ${c.code} no tiene cuenta padre en el archivo ni en tu plan: incluye sus cuentas de agrupación (clase ${c.code.charAt(0)}, grupo y cuenta).`,
        });
        continue;
      }
    }

    const existing_parent = parent_code ? by_code_existing.get(parent_code) : undefined;
    if (existing_parent?.accepts_entries) {
      errors.push({
        row: c.row,
        code: c.code,
        message: `La cuenta padre ${existing_parent.code} (${existing_parent.name}) recibe movimientos: una cuenta auxiliar no puede tener subcuentas.`,
      });
      continue;
    }
    const parent = existing_parent ?? (parent_code ? planned.get(parent_code) : undefined);
    if (parent_code && !parent) {
      // The parent row of the file was rejected: report it on the child too.
      errors.push({
        row: c.row,
        code: c.code,
        message: `La cuenta padre ${parent_code} de ${c.code} tiene un error en el archivo.`,
      });
      continue;
    }

    const account: PlannedAccount = {
      code: c.code,
      name: c.name,
      account_type,
      nature: natureForAccount({ name: c.name, account_type, parent: parent ?? null }),
      parent_code,
      level: parent ? parent.level + 1 : 1,
      accepts_entries: !hasChildren(c.code),
    };
    planned.set(c.code, account);
    creates.push(account);
  }

  errors.sort((a, b) => a.row - b.row);
  return { creates, skipped, errors };
}
