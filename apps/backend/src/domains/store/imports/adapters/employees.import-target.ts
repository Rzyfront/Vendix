import { Logger } from '@nestjs/common';
import { Prisma, app_type_enum } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { StaffProvisioningService } from '../../../../common/services/staff-provisioning.service';
import { localDateString, resolveStoreTimezoneOrDefault } from '../../../../common/utils/store-timezone.util';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkEmployeeItemDto,
  BulkEmployeeItemResultDto,
} from '../../payroll/employees/dto/bulk-employee.dto';
import { EMPLOYEE_DOCUMENT_SEPARATORS, employeeDocumentNumber } from '../../payroll/employees/employee-document.util';
import type { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportProvisioningReceipt,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RevertBlockReason,
  type RevertOutcome,
} from '../contracts/imports-contract';
import type { ImportApplyRowResult } from '../apply/import-apply.types';
import type { ExistingRawClient } from '../match/import-existing.reader';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import { createdInWindow, keepEvidence, pageAttempts, type AdoptedRows, type ImportAdoptionHook, type ImportOriginals, type InterruptedRows } from '../match/import-interrupted';
import {
  cellText,
  isEmailText,
  parseBooleanCell,
  parseDateCell,
  parseNumberCell,
  parsePhoneCell,
} from '../normalize/value-parsers';
import { WHOLE_NAME_TITLES } from '../../bulk-import/services/bulk-column-mapper.service';
import { ODD_NAME_CODE, oddNameWarning, splitNameNotice, splitNamesFirst } from '../../bulk-import/services/surnames-first';
import { documentTypeFromText } from '../../customers/ai-import/customer-ingest.profile';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type CreatedDependentsSpec,
  type ProbeDependent,
  type ProbeEntityTable,
} from '../revert/posterior-activity.probe';
import { USED_IN_OTHER_STORE_KEY } from '../revert/import-revert-words';
import { usedInOtherStore } from '../revert/undo-guard';

/**
 * Employees target of the universal importer (odd/tasks/importador-universal
 * .md §5.3.1 row «Empleados», §9.3 row `provisioned`, §9.4, §11
 * «Aprovisionamiento de accesos»; unit u3-06).
 *
 * - Writes through the SAME writer as the legacy path,
 *   `EmployeesBulkService.uploadEmployees` (C1), always with
 *   `provisioning: 'invite'`: a user the row creates gets a random password
 *   nobody sees, stays `pending_verification` and receives the reset email.
 *   The legacy path keeps its behaviour (D4; its fixed password is R-K19).
 * - `undo: 'best_effort'`: the writer opens its own transactions and does not
 *   accept `ctx.tx`, so the runner records the items after the write (§3.5).
 * - A created row returns `status: 'created'` WITH the provisioning receipt
 *   (user, store membership and roles the row created, never a password):
 *   the runner records it as an item with `action: 'provisioned'`. An updated
 *   row returns `status: 'updated'` and is undone by restoring `before` while
 *   the record still has the imported hash.
 * - Undo only withdraws what the run created: the employee leaves THIS store
 *   (the record is of the organization and keeps its status), a user the run
 *   created is deactivated, and the `store_users` /
 *   `user_roles` rows the run created are deleted. Access the person already
 *   had is never touched (R14). It is blocked by a settled payroll or a login
 *   (or a password reset) after the import, and by later payroll records.
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/** `identification_type_enum` (schema.prisma), the documents of a person. */
const DOCUMENT_TYPES = [
  'CC',
  'CE',
  'TI',
  'RC',
  'PA',
  'PEP',
  'PPT',
  'DIE',
  'NUIP',
  'NIT',
] as const;

/** «Cédula de ciudadanía» and «C.C.» are `CC`; without a type, `CC` too. What is not a type stays as written, to be told. */
const documentTypeOf = (data: Record<string, unknown>): string => {
  const written = text(data.document_type);
  return documentTypeFromText(written) ?? written?.toUpperCase() ?? 'CC';
};

/** Contract types the writer can store (`CONTRACT_TYPE_MAP` of the writer). */
const CONTRACT_TYPES: Readonly<Record<string, string>> = {
  indefinido: 'indefinite',
  'termino indefinido': 'indefinite',
  indefinite: 'indefinite',
  fijo: 'fixed_term',
  'termino fijo': 'fixed_term',
  fixed_term: 'fixed_term',
  'fixed term': 'fixed_term',
  'prestacion de servicios': 'service',
  servicios: 'service',
  service: 'service',
  aprendiz: 'apprentice',
  'contrato de aprendizaje': 'apprentice',
  apprentice: 'apprentice',
  'obra o labor': 'obra_labor',
  'obra labor': 'obra_labor',
  'obra y labor': 'obra_labor',
  'por obra o labor': 'obra_labor',
  'contrato por obra o labor': 'obra_labor',
  'contrato de obra o labor': 'obra_labor',
};

/** Contract types without the minimum wage floor (fees, SENA support). */
const NO_WAGE_FLOOR = new Set(['service', 'apprentice']);

const PAYMENT_FREQUENCIES: Readonly<Record<string, string>> = {
  mensual: 'monthly',
  monthly: 'monthly',
  quincenal: 'biweekly',
  biweekly: 'biweekly',
  semanal: 'weekly',
  weekly: 'weekly',
};

export const EMPLOYEE_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'first_name', label: 'Nombres', type: 'string', required: false, synonyms: ['nombre', 'nombres', 'primer nombre', 'nombre s', 'first name'], max_length: 100 },
  { key: 'last_name', label: 'Apellidos', type: 'string', required: false, synonyms: ['apellido', 'apellidos', 'primer apellido', 'last name'], max_length: 100 },
  { key: 'full_name', label: 'Nombre completo', type: 'string', required: false, synonyms: [...WHOLE_NAME_TITLES, 'nombre completo', 'nombre empleado', 'nombre trabajador', 'nombre colaborador', 'empleado', 'trabajador', 'colaborador', 'full name'], description: 'Si no vienen nombres y apellidos por separado' },
  { key: 'document_type', label: 'Tipo de documento', type: 'enum', required: false, synonyms: ['tipo documento', 'tipo de documento', 'tipo de identificación', 'tipo id', 'document type'], enum_values: [...DOCUMENT_TYPES], examples: ['CC'], description: 'Si falta, cédula de ciudadanía (CC)' },
  { key: 'document_number', label: 'Número de documento', type: 'document', required: true, synonyms: ['documento', 'número documento', 'numero documento', 'cédula', 'cedula', 'cedula ciudadania', 'número cédula', 'numero identificacion', 'cc', 'nit', 'identificación', 'identificacion', 'document number'], max_length: 50 },
  { key: 'hire_date', label: 'Fecha de ingreso', type: 'date', required: false, synonyms: ['fecha ingreso', 'fecha de ingreso', 'fecha contratación', 'fecha contratacion', 'hire date'], description: 'Si falta en un empleado nuevo, se usa la fecha de hoy' },
  { key: 'termination_date', label: 'Fecha de retiro', type: 'date', required: false, synonyms: ['fecha retiro', 'fecha de retiro', 'fecha terminación', 'fecha de terminación', 'termination date'], description: 'No se guarda: la fila avisa si la persona ya no trabaja, porque entraría activa a la nómina' },
  { key: 'employment_status', label: 'Estado', type: 'string', required: false, synonyms: ['estado', 'estado empleado', 'estado del empleado', 'estado laboral', 'activo', 'status'], examples: ['Activo', 'Retirado'], description: 'No se guarda: la fila avisa si la persona ya no trabaja, porque entraría activa a la nómina' },
  { key: 'contract_type', label: 'Tipo de contrato', type: 'string', required: false, synonyms: ['tipo contrato', 'tipo de contrato', 'contrato', 'contract type'], examples: ['Indefinido', 'Término fijo', 'Obra o labor', 'Prestación de servicios', 'Aprendiz'] },
  { key: 'base_salary', label: 'Salario base', type: 'money', required: false, synonyms: ['salario', 'salario base', 'sueldo', 'sueldo básico', 'sueldo actual', 'salario básico', 'salario actual', 'salario mensual', 'básico', 'base salary'], description: 'Obligatorio para empleados nuevos' },
  { key: 'payment_frequency', label: 'Frecuencia de pago', type: 'string', required: false, synonyms: ['frecuencia pago', 'frecuencia de pago', 'periodicidad', 'payment frequency'], examples: ['Mensual', 'Quincenal', 'Semanal'] },
  { key: 'position', label: 'Cargo', type: 'string', required: false, synonyms: ['cargo', 'nombre cargo', 'puesto', 'position'], max_length: 100 },
  { key: 'department', label: 'Área', type: 'string', required: false, synonyms: ['área', 'area', 'departamento', 'department'], max_length: 100 },
  { key: 'bank_name', label: 'Banco', type: 'string', required: false, synonyms: ['banco', 'nombre banco', 'entidad bancaria', 'bank'], max_length: 100 },
  { key: 'bank_account_number', label: 'Número de cuenta', type: 'string', required: false, synonyms: ['número cuenta', 'numero cuenta', 'numero cuenta bancaria', 'cuenta', 'cuenta bancaria', 'account number'], max_length: 50 },
  { key: 'bank_account_type', label: 'Tipo de cuenta', type: 'string', required: false, synonyms: ['tipo cuenta', 'tipo de cuenta', 'account type'], max_length: 20 },
  { key: 'health_provider', label: 'EPS', type: 'string', required: false, synonyms: ['eps', 'nombre eps', 'salud', 'health provider'], max_length: 100 },
  { key: 'pension_fund', label: 'Fondo de pensión', type: 'string', required: false, synonyms: ['fondo pensión', 'fondo pension', 'pensión', 'pension', 'pension fund'], max_length: 100 },
  { key: 'arl_risk_level', label: 'Nivel de riesgo ARL', type: 'integer', required: false, synonyms: ['nivel riesgo arl', 'riesgo arl', 'arl', 'arl risk level'], examples: ['1'] },
  { key: 'severance_fund', label: 'Fondo de cesantías', type: 'string', required: false, synonyms: ['fondo cesantías', 'fondo cesantias', 'cesantías', 'cesantias', 'severance fund'], max_length: 100 },
  { key: 'compensation_fund', label: 'Caja de compensación', type: 'string', required: false, synonyms: ['caja compensación', 'caja compensacion', 'caja', 'compensation fund'], max_length: 100 },
  { key: 'is_user', label: 'Acceso al sistema', type: 'boolean', required: false, synonyms: ['es usuario', '¿es usuario?', 'acceso', 'usuario del sistema', 'is user'], description: 'Sí: se crea su acceso y recibe un correo para crear su contraseña' },
  { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: ['correo', 'email', 'e-mail', 'correo electrónico'], description: 'Obligatorio si tiene acceso al sistema' },
  { key: 'phone', label: 'Teléfono', type: 'phone', required: false, synonyms: ['teléfono', 'telefono', 'celular', 'móvil', 'phone'] },
];

/** How the previous systems write whether a person still works there. */
const WORKS: Readonly<Record<string, boolean>> = {
  ...Object.fromEntries(['activo', 'activa', 'vigente', 'vinculado', 'vinculada', 'contratado', 'contratada', 'a', 'si', 'true', '1', 'active'].map((word) => [word, true])),
  ...Object.fromEntries(
    ['inactivo', 'inactiva', 'retirado', 'retirada', 'desvinculado', 'desvinculada', 'terminado', 'terminada', 'liquidado', 'liquidada', 'despedido', 'despedida', 'renuncio', 'renuncia', 'retiro', 'i', 'r', 'no', 'false', '0', 'inactive', 'terminated']
      .map((word) => [word, false]),
  ),
};

/**
 * What the file says of somebody who may not work there anymore. The importer
 * leaves everybody active, and active is in the payroll: the row says so.
 */
function leftWarning(data: Record<string, unknown>, today: string, exists: boolean): ImportRowIssue | null {
  const status = text(data.employment_status);
  const works = status === null ? undefined : WORKS[looseKey(status)];
  // «-», «00/00/0000», «N/A»: there is none.
  const written = text(data.termination_date);
  const date = written === null || /^(?:[\W0_]*|n\/?a|no(?: aplica)?)$/i.test(written) ? null : isoDate(data.termination_date);
  const warn = (field: string, message: string): ImportRowIssue => issue(field, 'stays_active', message, 'warning');
  const end = exists ? 'Seguirá activa en Vendix y entrará en la nómina: si ya no trabaja contigo, retírala desde Nómina' : 'Quedará activa en Vendix y entrará en la nómina: si ya no trabaja contigo, quita la fila';
  if (date !== null && date !== 'invalid') {
    return date <= today
      ? warn('termination_date', `Tu archivo dice que esta persona se retiró el ${date}. ${end}`)
      : warn('termination_date', `Tu archivo dice que esta persona se retira el ${date}, y esa fecha no se guarda. ${end}`);
  }
  if (date === 'invalid') return warn('termination_date', `No se entiende la fecha de retiro «${written}», y no se guarda. ${end}`);
  if (status === null || works === true) return null;
  return warn('employment_status', works === false ? `Tu archivo dice que esta persona está en «${status}». ${end}` : `No se sabe si «${status}» es que ya no trabaja, y ese estado no se guarda. ${end}`);
}

/**
 * Columns of `employees` the writer's update path may change: the only ones
 * `before`, `after` and `after_hash` cover (§4.2 rule 4), and the only ones
 * undo restores.
 */
export const EMPLOYEE_TRACKED_COLUMNS = [
  'first_name',
  'last_name',
  'hire_date',
  'contract_type',
  'base_salary',
  'payment_frequency',
  'position',
  'department',
  'bank_name',
  'bank_account_number',
  'bank_account_type',
  'health_provider',
  'pension_fund',
  'arl_risk_level',
  'severance_fund',
  'compensation_fund',
] as const;

const TRACKED = new Set<string>(EMPLOYEE_TRACKED_COLUMNS);

/** What the item of an employee that came back after an undo covers. */
const REACTIVATED_COLUMNS: readonly string[] = [...EMPLOYEE_TRACKED_COLUMNS, 'status'];

/** The load brought back an employee an undo had taken out of the store: its `before` says «inactive». */
const isReactivation = (item: ImportRunItem): boolean => item.action === 'updated' && item.before?.status === 'inactive';

/** Employees are organization records (multi-store through `employee_stores`). */
export const EMPLOYEE_ENTITY_TABLE: ProbeEntityTable = {
  table: 'employees',
  tenant: 'organization_id',
};

/**
 * Payroll records that make an employee the run created «already used»
 * (§5.3.1 «Posterior»: novedades). A settled payroll is reported first as
 * `payroll_settled` by the u3-01 probe; a payroll still in draft blocks here.
 */
export const EMPLOYEE_DEPENDENTS: readonly ProbeDependent[] = [
  { table: 'payroll_items', column: 'employee_id', tenant: 'none' },
  { table: 'payroll_novelties', column: 'employee_id', tenant: 'organization_id' },
  { table: 'employee_advances', column: 'employee_id', tenant: 'organization_id' },
  { table: 'payroll_settlements', column: 'employee_id', tenant: 'organization_id' },
];

/** What another store of the organization does with an employee: works there, or was paid there. */
const EMPLOYEE_USES: CreatedDependentsSpec = {
  entity_table: EMPLOYEE_ENTITY_TABLE,
  dependents: [
    { table: 'employee_stores', column: 'employee_id', tenant: 'store_id', where: `d."status"::text = 'active'` },
    ...EMPLOYEE_DEPENDENTS,
  ],
};

/** Rows per writer call, as the legacy handler (`employees-bulk-import.handler.ts`). */
const WRITER_CHUNK = 100;

/** Copy keys of the undo outcomes (the history screen builds the text, §4.4). */
export const EMPLOYEE_REVERT_MESSAGE_KEYS = {
  reverted: 'imports.revert.employees.reverted',
  restored: 'imports.revert.employees.restored',
} as const;

/** Resolves the monthly minimum wage in force for a year (`null` = unknown). */
export type MinimumWageResolver = (year: number) => Promise<number | null>;

// ─── Helpers ────────────────────────────────────────────────────────────────

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

function text(value: unknown): string | null {
  const out = cellText(value);
  return out === '' ? null : out;
}

/** Lower case, accent-free, single spaces: the key of the label maps. */
function looseKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function money(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'invalid';
  const parsed = parseNumberCell(cellText(value));
  return parsed === null ? 'invalid' : parsed;
}

function isoDate(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'invalid' : value.toISOString().slice(0, 10);
  }
  const raw = cellText(value);
  const withTime = /^(\d{4}-\d{2}-\d{2})T/.exec(raw);
  return parseDateCell(withTime ? withTime[1] : raw, 'dmy') ?? 'invalid';
}

/** The name the record already has, whichever part goes first. */
const isNameOf = (name: string, { first_name, last_name }: Pick<ExistingEmployee, 'first_name' | 'last_name'>): boolean => {
  const key = looseKey(name.replace(/,/g, ' '));
  return key === looseKey(`${first_name} ${last_name}`) || key === looseKey(`${last_name} ${first_name}`);
};

/** «Ana Ruiz» of somebody whose last name is «Ruiz Gómez» is «Ana»: the last name is kept apart and would come twice. */
function withoutLastName(name: string, lastName: string): string {
  const words = name.trim().split(/\s+/);
  const last = looseKey(lastName).split(' ').filter(Boolean);
  for (let n = Math.min(last.length, words.length - 1); n > 0; n--) {
    if (looseKey(words.slice(-n).join(' ')) === last.slice(0, n).join(' ')) return words.slice(0, -n).join(' ');
  }
  return name;
}

/** Canonical `TYPE:number` key of an employee document. */
function documentKey(type: string, number: string): string {
  return `${type.toUpperCase()}:${employeeDocumentNumber(number)}`;
}

/** JSON-safe value: Decimal and Date through `toJSON`, BigInt as string. */
function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') {
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') return withJson.toJSON();
  }
  return value;
}

/** The writer trims the texts; `hire_date` counts by day and the salary by its amount. */
function sameValue(column: string, asked: unknown, saved: unknown): boolean {
  if (column === 'hire_date') return String(saved).slice(0, 10) === String(asked).slice(0, 10);
  if (column === 'base_salary') return Math.abs(Number(saved) - Number(asked)) <= 0.0051;
  return String(saved ?? '').trim() === String(asked ?? '').trim();
}

const accessEffect = (userId: number) => ({ kind: 'user_provisioning' as const, ref_table: 'users', ref_id: userId });

type RawClient = { $queryRaw<T>(query: Prisma.Sql): Promise<T> };

function rows<T>(db: unknown, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db as RawClient, query);
}

/**
 * Start store and app type a row overwrote on a user it did not create
 * (`BulkEmployeeProvisioningReceipt.defaults_changed`, additive to the
 * contract receipt).
 */
interface ProvisioningDefaultsChanged {
  main_store_id?: { before: number | null; after: number | null };
  app_type?: { before: app_type_enum; after: app_type_enum };
}

export type EmployeeProvisioningReceipt = ImportProvisioningReceipt & {
  defaults_changed?: ProvisioningDefaultsChanged;
};

/** Where the mark of a page keeps how the accounts of its people were (`import_tables.page_mark`, `evidence`). */
const ACCOUNTS = 'employee_accounts';

/** The same right before the last attempt that reached the writer: what changed since the first one is not proved to be of the load. */
const ACCOUNTS_LAST = 'employee_accounts_last';

/** An account the organization already had, before the page. */
type AccountBefore = {
  main_store_id: number | null;
  app_type: app_type_enum | null;
  high_privilege: boolean;
  /**
   * It already had access to THIS store when the first attempt read it, before
   * its writer: that access is not of the load. `false`, or missing in the mark
   * of an older version, proves nothing.
   */
  member_at_start?: boolean;
  /** Which access it was: taken away and given again, it is another one. Missing in the mark of an older version. */
  member_link_id?: number;
};

const APP_TYPES = new Set<string>(Object.values(app_type_enum));

const isStoreRef = (v: unknown): v is number | null =>
  v === null || (Number.isSafeInteger(v) && (v as number) > 0);

const ACCOUNT_BEFORE_UNKNOWN: ImportRowIssue = {
  field: 'is_user',
  code: 'account_before_unknown',
  message:
    'Esta persona ya tenía cuenta y la carga se interrumpió: no se pudo comprobar cuáles eran su tienda de inicio y su tipo de acceso. Si deshaces la importación, revísalos en Usuarios.',
  severity: 'warning',
};

const ACCOUNT_CHANGE_UNKNOWN: ImportRowIssue = {
  field: 'is_user',
  code: 'account_change_unknown',
  message:
    'La tienda de inicio o el tipo de acceso de esta persona cambió mientras la carga estaba interrumpida: no se pudo comprobar si lo cambiaste tú o la carga. Si deshaces la importación, ese cambio se queda, aunque se le retire el acceso a esta tienda; revísalo en Usuarios.',
  severity: 'warning',
};

const ACCOUNT_ACCESS_UNKNOWN: ImportRowIssue = {
  field: 'is_user',
  code: 'account_access_unknown',
  message:
    'Esta persona ya tenía cuenta y recibió el acceso a esta tienda durante una carga que se interrumpió: no se pudo comprobar si se lo diste tú o la carga. Si deshaces la importación, ese acceso se retira; si se lo diste tú, vuelve a dárselo en Usuarios.',
  severity: 'warning',
};

/** The account was made by the load and somebody already uses it: nobody can say it was there before. */
const ACCOUNT_IN_USE: ImportRowIssue = {
  ...ACCOUNT_ACCESS_UNKNOWN,
  message:
    'La cuenta de esta persona se creó durante una carga que se interrumpió y ya está en uso. Si deshaces la importación, se le retira el acceso a esta tienda y la cuenta sigue activa; si quieres que siga entrando, vuelve a dárselo en Usuarios.',
};

/** Notices about what the undo does with an account: its preview says them before anything is undone. */
export const EMPLOYEE_UNDO_NOTICES: ReadonlySet<string> = new Set([
  ACCOUNT_BEFORE_UNKNOWN.code,
  ACCOUNT_CHANGE_UNKNOWN.code,
  ACCOUNT_ACCESS_UNKNOWN.code,
]);

/** The load keeps ONE notice per row (`addRowNotices`): with more to say, the first one says it all. */
const oneNotice = (notices: readonly ImportRowIssue[]): { notices?: ImportRowIssue[] } =>
  notices.length > 0 ? { notices: [{ ...notices[0], message: notices.map(({ message }) => message).join(' ') }] } : {};

/** App type the writer gives to who works in the store. */
const WRITER_APP_TYPE: app_type_enum = 'STORE_ADMIN';

/**
 * What the writer changed of an account that was as `before` says: always the
 * start store and the app type, except of an owner or administrator, who only
 * gets the start store when it had none.
 */
function defaultsGiven(before: Partial<AccountBefore> | undefined, storeId: number): ProvisioningDefaultsChanged | undefined {
  if (!before) return undefined;
  const { main_store_id = null, app_type = null, high_privilege = false } = before;
  const out: ProvisioningDefaultsChanged = {};
  if (main_store_id !== storeId && (!high_privilege || main_store_id === null)) out.main_store_id = { before: main_store_id, after: storeId };
  if (!high_privilege && app_type !== null && app_type !== WRITER_APP_TYPE) out.app_type = { before: app_type, after: WRITER_APP_TYPE };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * An account that was as `first` says and, before a later attempt, already had
 * what the writer gives. The writer changes it and then saves the employee, not
 * in one go: without the employee, a cut attempt or a person may have done it.
 */
function changedInBetween(first: Partial<AccountBefore> | undefined, last: Partial<AccountBefore> | undefined, storeId: number): boolean {
  const given = defaultsGiven(first, storeId);
  if (!given || !last) return false;
  return (!!given.main_store_id && last.main_store_id === storeId) || (!!given.app_type && last.app_type === WRITER_APP_TYPE);
}

/** Only what the first attempt read proves it ({@link AccountBefore.member_at_start}). */
const memberAtStart = (first: Partial<AccountBefore> | undefined, linkId: number): boolean =>
  first?.member_at_start === true && (first.member_link_id === undefined || first.member_link_id === linkId);

/** `defaults_changed` when well formed; `undefined` when absent; `null` when malformed. */
function defaultsChanged(value: unknown): ProvisioningDefaultsChanged | undefined | null {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object') return null;
  const d = value as Record<string, unknown>;
  const out: ProvisioningDefaultsChanged = {};
  if (d.main_store_id !== undefined) {
    const m = d.main_store_id as Record<string, unknown> | null;
    if (!m || typeof m !== 'object' || !isStoreRef(m.before) || !isStoreRef(m.after)) return null;
    out.main_store_id = { before: m.before, after: m.after };
  }
  if (d.app_type !== undefined) {
    const a = d.app_type as Record<string, unknown> | null;
    if (
      !a ||
      typeof a !== 'object' ||
      typeof a.before !== 'string' ||
      typeof a.after !== 'string' ||
      !APP_TYPES.has(a.before) ||
      !APP_TYPES.has(a.after)
    ) {
      return null;
    }
    out.app_type = { before: a.before as app_type_enum, after: a.after as app_type_enum };
  }
  return out;
}

/**
 * A provisioning receipt with the shape of the contract, or `null`. Exported
 * for the writer's receipt spec (writer → adapter → undo shape contract).
 */
export function provisioningReceipt(value: unknown): EmployeeProvisioningReceipt | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const userId = r.user_id;
  if (
    !Number.isSafeInteger(r.employee_id) ||
    !(userId === null || Number.isSafeInteger(userId)) ||
    typeof r.user_created !== 'boolean' ||
    typeof r.store_user_created !== 'boolean' ||
    !Array.isArray(r.role_ids_added) ||
    !r.role_ids_added.every((id) => Number.isSafeInteger(id))
  ) {
    return null;
  }
  const defaults = defaultsChanged(r.defaults_changed);
  // A malformed restore block fails the whole receipt: undo leaves the item
  // untouched rather than half-restoring it.
  if (defaults === null) return null;
  return {
    ...(defaults ? { defaults_changed: defaults } : {}),
    employee_id: r.employee_id as number,
    user_id: userId as number | null,
    user_created: r.user_created,
    store_user_created: r.store_user_created,
    role_ids_added: r.role_ids_added as number[],
  };
}

/**
 * An item that carries a provisioning receipt: `provisioned`, or `created`
 * with a receipt (fail safe if the runner records the created row as
 * `created`: the receipt still drives the probe and the undo).
 */
function isProvisioning(item: ImportRunItem): boolean {
  return (
    item.action === 'provisioned' ||
    (item.action === 'created' && provisioningReceipt(item.receipt) !== null)
  );
}

/** Current employee data the update path needs. */
interface ExistingEmployee {
  id: number;
  document_type: string;
  document_number: string;
  in_store: boolean;
  /** Linked to the store but the employee or its link is not active (e.g. after an undo). */
  inactive_in_store?: boolean;
  /** Created by an import of this store whose undo took it out of it: loading it again brings it back. */
  undone: boolean;
  /** It was another store that undid it. */
  undone_elsewhere?: boolean;
  first_name: string;
  last_name: string;
  hire_date: Date;
  contract_type: string;
  base_salary: unknown;
  payment_frequency: string;
  arl_risk_level: number | null;
}

/** Access a cut page gave before writing the employee. */
interface AccessLeft {
  /** `false`: only the link of an account that was already there, which a person may have given too. */
  user_created: boolean;
  /** The page made the account and somebody activated it since: undone like one that was there. */
  in_use: boolean;
  role_ids: number[];
}

interface ParsedEmployee {
  dto: Partial<BulkEmployeeItemDto> & { document_type: string; document_number: string };
  /** Columns of `employees` the row sets. */
  provided: string[];
  issues: ImportRowIssue[];
}

// ─── Adapter ────────────────────────────────────────────────────────────────

export class EmployeesImportTarget implements ImportTargetHandler, ImportAdoptionHook {
  private readonly logger = new Logger(EmployeesImportTarget.name);

  readonly key = 'employees' as const;
  readonly movements: readonly MovementKind[] = ['create', 'update'];
  readonly fields = EMPLOYEE_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = [] as const;
  readonly matchKeys = [['document_type', 'document_number']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.employees.load;
  readonly revertPermission =
    IMPORT_TARGET_PERMISSIONS.employees.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** The writer opens its own transactions (§5.3.1). */
  readonly undo = 'best_effort' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: EmployeesBulkService,
    private readonly minimumWage: MinimumWageResolver = async () => null,
  ) {}

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  // ── Parsing ────────────────────────────────────────────────────────────────

  /**
   * Row data → writer payload. `existing` (an update) fills what the row
   * leaves empty with the current values, so the writer's defaults (contract
   * «indefinido», monthly, ARL 1, hire date) never overwrite a real value.
   * One exception, shared with the legacy path (D4): an employee whose ARL is
   * empty gets ARL 1 when the row brings none (the writer sends `|| 1`); the
   * ARL is a tracked column, so undo gives the empty value back.
   */
  private parse(
    data: Record<string, unknown>,
    existing: ExistingEmployee | null,
    /** Today in the store (`YYYY-MM-DD`). */
    today: string,
  ): ParsedEmployee {
    const issues: ImportRowIssue[] = [];
    const provided: string[] = [];
    const set = <K extends keyof BulkEmployeeItemDto>(
      key: K,
      value: BulkEmployeeItemDto[K],
      column?: string,
    ) => {
      dto[key] = value;
      if (column) provided.push(column);
    };

    const rawType = text(data.document_type);
    const documentType = documentTypeOf(data);
    if (!(DOCUMENT_TYPES as readonly string[]).includes(documentType)) {
      issues.push(issue('document_type', 'invalid', `«${rawType}» no es un tipo de documento válido (CC, CE, TI, PA, PEP, PPT…)`));
    }
    const documentNumber = text(data.document_number) ?? '';
    if (!documentNumber) {
      issues.push(issue('document_number', 'required', 'Falta el número de documento del empleado'));
    }
    const dto: ParsedEmployee['dto'] = {
      document_type: documentType,
      document_number: documentNumber,
    };

    let first = text(data.first_name);
    let last = text(data.last_name);
    const full = text(data.full_name);
    // «Nombre: Ana Ruiz», with no column of last names, is the whole name too.
    const whole = first ? (!last && !full && data.last_name === undefined && /\s/.test(first) ? first : null) : full;
    if (whole) {
      const split = (): void => {
        ({ first_name: first, last_name: last } = splitNamesFirst(whole));
        // The payroll document takes them from here.
        const notice = splitNameNotice(whole);
        if (notice) issues.push(issue(full ? 'full_name' : 'first_name', ODD_NAME_CODE, notice, 'warning'));
      };
      if (!existing) split();
      else if (isNameOf(whole, existing)) first = null;
      else {
        first = withoutLastName(whole, existing.last_name);
        if (full && first === whole) split();
      }
    }
    const oddName = oddNameWarning(data);
    if (oddName) issues.push(issue('full_name', ODD_NAME_CODE, oddName, 'warning'));
    if (first) set('first_name', first, 'first_name');
    else if (existing) set('first_name', existing.first_name);
    else issues.push(issue('first_name', 'required', 'Falta el nombre del empleado'));
    if (last) set('last_name', last, 'last_name');
    else if (existing) set('last_name', existing.last_name);
    else if (first) {
      // The writer needs a last name: a placeholder, visible as a warning so
      // the person fixes it in Revisar instead of saving invented data.
      set('last_name', '-', 'last_name');
      issues.push(issue('last_name', 'defaulted', 'Sin apellidos: se guardará «-»; complétalos si los tienes', 'warning'));
    }

    const hire = isoDate(data.hire_date);
    if (hire === 'invalid') {
      issues.push(issue('hire_date', 'invalid', 'La fecha de ingreso no es una fecha válida'));
    } else if (hire) {
      set('hire_date', hire, 'hire_date');
    } else if (existing) {
      set('hire_date', existing.hire_date.toISOString().slice(0, 10));
    } else {
      set('hire_date', today, 'hire_date');
      issues.push(issue('hire_date', 'defaulted', 'Sin fecha de ingreso: se usará la fecha de hoy', 'warning'));
    }

    // Who is already inactive here stays so: that row says it (`inactive_in_store`).
    const left = existing?.inactive_in_store && !existing.undone ? null : leftWarning(data, today, existing !== null && !existing.undone);
    if (left) issues.push(left);

    const rawContract = text(data.contract_type);
    if (rawContract) {
      const contract = CONTRACT_TYPES[looseKey(rawContract)];
      if (contract) set('contract_type', contract, 'contract_type');
      else issues.push(issue('contract_type', 'invalid', `«${rawContract}» no es un tipo de contrato que se pueda cargar (indefinido, término fijo, obra o labor, prestación de servicios o aprendiz)`));
    } else {
      set('contract_type', existing?.contract_type ?? 'indefinite');
    }

    const salary = money(data.base_salary);
    if (salary === 'invalid') {
      issues.push(issue('base_salary', 'invalid', 'El salario base debe ser un valor numérico'));
    } else if (salary === null) {
      if (existing) set('base_salary', Number(String(jsonSafe(existing.base_salary))));
      else issues.push(issue('base_salary', 'required', 'El salario base es obligatorio para un empleado nuevo'));
    } else if (salary <= 0) {
      issues.push(issue('base_salary', 'invalid', 'El salario base debe ser mayor que 0'));
    } else {
      set('base_salary', salary, 'base_salary');
    }

    const rawFrequency = text(data.payment_frequency);
    if (rawFrequency) {
      const frequency = PAYMENT_FREQUENCIES[looseKey(rawFrequency)];
      if (frequency) set('payment_frequency', frequency, 'payment_frequency');
      else issues.push(issue('payment_frequency', 'invalid', `«${rawFrequency}» no es una frecuencia de pago válida (mensual, quincenal o semanal)`));
    } else {
      set('payment_frequency', existing?.payment_frequency ?? 'monthly');
    }

    const rawArl = data.arl_risk_level;
    if (rawArl !== null && rawArl !== undefined && rawArl !== '') {
      const arl = typeof rawArl === 'number' ? rawArl : Number(cellText(rawArl));
      if (!Number.isInteger(arl) || arl < 1 || arl > 5) {
        issues.push(issue('arl_risk_level', 'invalid', 'El nivel de riesgo ARL debe ser un número entero entre 1 y 5'));
      } else {
        set('arl_risk_level', arl, 'arl_risk_level');
      }
    } else if (existing?.arl_risk_level) {
      set('arl_risk_level', existing.arl_risk_level);
    }

    const optionalText: (keyof BulkEmployeeItemDto)[] = [
      'position',
      'department',
      'bank_name',
      'bank_account_number',
      'bank_account_type',
      'health_provider',
      'pension_fund',
      'severance_fund',
      'compensation_fund',
    ];
    for (const key of optionalText) {
      const value = text(data[key]);
      if (value) set(key, value as never, key);
    }

    const rawUser = data.is_user;
    let isUser = false;
    if (rawUser !== null && rawUser !== undefined && rawUser !== '') {
      const parsed =
        typeof rawUser === 'boolean' ? rawUser : parseBooleanCell(cellText(rawUser));
      if (parsed === null) {
        issues.push(issue('is_user', 'invalid', 'Acceso al sistema debe ser «Sí» o «No»'));
      } else {
        isUser = parsed;
      }
    }
    const email = text(data.email);
    if (email && !isEmailText(email)) {
      issues.push(issue('email', 'invalid', `«${email}» no es un correo válido`));
    }
    const phone = text(data.phone);
    if (phone) {
      const parsedPhone = parsePhoneCell(phone);
      if (parsedPhone) dto.phone = parsedPhone;
      else issues.push(issue('phone', 'invalid', `«${phone}» no es un teléfono válido`, 'warning'));
    }
    if (isUser) {
      if (existing) {
        issues.push(issue('is_user', 'access_only_new', existing.undone ? 'El empleado se reactiva, pero su acceso al sistema no: dáselo desde Usuarios' : 'El acceso al sistema solo se crea para empleados nuevos; este empleado ya existe', 'warning'));
      } else if (!email) {
        issues.push(issue('email', 'required', 'Para crear el acceso al sistema se requiere el correo'));
      } else {
        dto.is_user = true;
        dto.email = email.toLowerCase();
      }
    }
    // Only the access keeps them: the record of an employee has no place for either.
    if (!isUser || existing) {
      const why = existing ? 'este empleado ya existe y su ficha no tiene ese dato' : 'la ficha del empleado no tiene ese dato; solo queda en su acceso al sistema';
      if (email) issues.push(issue('email', 'contact_not_saved', `El correo no se guardará: ${why}`, 'warning'));
      if (dto.phone) issues.push(issue('phone', 'contact_not_saved', `El teléfono no se guardará: ${why}`, 'warning'));
    }
    return { dto, provided, issues };
  }

  // ── Revalidation (§4.2) ────────────────────────────────────────────────────

  async validateRows(
    stagingRows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const tenant = this.requestTenant();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const siblings = await this.siblingRows(subset, scope, tenant.store_id);
    const all = [...subset, ...siblings.rows];

    const keyOf = (row: ImportStagingRow): string | null => {
      const number = text(row.data.document_number);
      if (!number) return null;
      const type = documentTypeOf(row.data);
      return documentKey(type, number);
    };
    const groups = new Map<string, ImportStagingRow[]>();
    for (const row of [...all, ...siblings.context]) {
      if (row.action === 'skip') continue;
      const key = keyOf(row);
      if (key) groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    const existing = await this.existingEmployees(
      all.map((row) => text(row.data.document_number)).filter((n): n is string => n !== null),
      tenant,
    );
    const floor = await this.wageFloor();
    const today = await this.today(tenant.store_id);

    return all.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      const key = keyOf(row);
      const current = key ? existing.get(key) ?? null : null;
      const { dto, issues } = this.parse(row.data, current?.in_store ? current : null, today);

      const twins = key ? (groups.get(key) ?? []).filter((other) => other.id !== row.id) : [];
      if (twins.length > 0) {
        issues.push(issue('document_number', 'duplicate_in_file', `El documento se repite en otra fila del archivo (${twins.map((t) => t.row_ref).join(', ')})`));
      }
      if (current && !current.in_store) {
        issues.push(issue('document_number', 'other_store', 'Este empleado pertenece a otra tienda de la organización; vincúlalo desde Nómina'));
      }
      if (scope.movement === 'update' && !current) {
        issues.push(issue('document_number', 'not_found_for_update', 'No existe un empleado con este documento para actualizar'));
      }
      // What an undo withdrew comes back with the next load, as customers and suppliers do.
      const undone = !!current?.in_store && !!current.undone;
      if (scope.movement === 'create' && current?.in_store && !undone) {
        issues.push(issue('document_number', 'exists_in_store', 'Ya existe un empleado con este documento; para cambiar sus datos usa «Actualizar»'));
      }
      if (undone) {
        issues.push(issue('document_number', 'will_reactivate', current.undone_elsewhere
          ? 'Quedará en tu tienda: otra tienda de tu organización lo importó y lo deshizo, y hoy no está en ninguna. Se guardan los datos de la fila; lo que la fila no trae queda como estaba'
          : 'Se reactivará: este empleado salió de la tienda al deshacer una importación. Se guardan los datos de la fila; lo que la fila no trae queda como estaba', 'warning'));
      } else if (current?.in_store && current.inactive_in_store) {
        issues.push(issue('document_number', 'inactive_in_store', 'Este empleado está inactivo o retirado en la tienda: la carga actualiza sus datos, pero no lo vuelve a activar', 'warning'));
      }
      if (
        floor !== null &&
        typeof dto.base_salary === 'number' &&
        dto.base_salary < floor &&
        !NO_WAGE_FLOOR.has(String(dto.contract_type))
      ) {
        issues.push(issue('base_salary', 'below_minimum_wage', `El salario base es menor que el salario mínimo vigente (${floor}); revisa si es de tiempo parcial`, 'warning'));
      }

      const hasError = issues.some((i) => i.severity === 'error');
      const hasWarning = issues.some((i) => i.severity === 'warning');
      return {
        row_id: row.id,
        status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
        action: hasError ? 'error' : current?.in_store ? 'update' : 'create',
        existing_id: current?.in_store ? current.id : null,
        issues,
      };
    });
  }

  /** The day it is in the store: at night in Colombia it is already tomorrow in UTC. */
  private async today(storeId: number): Promise<string> {
    return localDateString(new Date(), await resolveStoreTimezoneOrDefault(this.prisma, storeId));
  }

  /** Minimum wage of the current year; `null` (no check) when unknown. */
  private async wageFloor(): Promise<number | null> {
    try {
      const value = await this.minimumWage(new Date().getUTCFullYear());
      return typeof value === 'number' && value > 0 ? value : null;
    } catch (error) {
      this.logger.warn(`minimum wage not resolved: ${(error as Error)?.message ?? String(error)}`);
      return null;
    }
  }

  /**
   * Staging rows of the same run and table that share a document number with
   * the subset (before or after the edit): they are revalidated too, so a
   * duplicate cleared by the edit clears on both rows (§4.2). `context` holds
   * the rows that share a number with a sibling (counted only).
   */
  private async siblingRows(
    subset: ImportStagingRow[],
    scope: ImportValidateScope,
    storeId: number,
  ): Promise<{ rows: ImportStagingRow[]; context: ImportStagingRow[] }> {
    if (!/^\d+$/.test(scope.table_id)) return { rows: [], context: [] };
    const store = { store_id: storeId };
    const ids = subset.map((row) => BigInt(row.id));
    const persisted = await rows<{ run_id: number; number: string | null }>(
      this.prisma.withoutScope(),
      importScopedSql`
        SELECT s."run_id", regexp_replace(lower(s."data" ->> 'document_number'), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') AS number
        FROM "import_staging_rows" s
        WHERE s."id" = ANY(${ids}::bigint[]) AND s."table_id" = ${BigInt(scope.table_id)}
          AND ${tenantSql(store, 's')}`,
    );
    if (persisted.length === 0) return { rows: [], context: [] };
    const runId = Number(persisted[0].run_id);
    if (scope.run_id !== undefined && scope.run_id !== runId) return { rows: [], context: [] };
    const numbers = new Set<string>();
    for (const p of persisted) if (p.number) numbers.add(p.number);
    for (const row of subset) {
      const number = text(row.data.document_number);
      if (number) numbers.add(employeeDocumentNumber(number));
    }
    const found = await this.stagingByNumbers([...numbers], ids, runId, BigInt(scope.table_id), storeId);
    const context = await this.stagingByNumbers(
      [...new Set(found.map((r) => employeeDocumentNumber(text(r.data.document_number))).filter(Boolean))],
      [...ids, ...found.map((r) => BigInt(r.id))],
      runId,
      BigInt(scope.table_id),
      storeId,
    );
    return { rows: found, context };
  }

  private async stagingByNumbers(
    numbers: string[],
    excludeIds: bigint[],
    runId: number,
    tableId: bigint,
    storeId: number,
  ): Promise<ImportStagingRow[]> {
    if (numbers.length === 0) return [];
    const found = await rows<{
      id: bigint;
      table_id: bigint;
      row_ref: string;
      row_number: number;
      data: Record<string, unknown> | null;
      action: string;
      status: string;
      existing_id: number | null;
    }>(
      this.prisma.withoutScope(),
      importScopedSql`
        SELECT s."id", s."table_id", s."row_ref", s."row_number", s."data", s."action", s."status", s."existing_id"
        FROM "import_staging_rows" s
        WHERE s."run_id" = ${runId} AND s."table_id" = ${tableId}
          AND ${tenantSql({ store_id: storeId }, 's')}
          AND s."status" <> 'excluded'
          AND NOT (s."id" = ANY(${excludeIds}::bigint[]))
          AND regexp_replace(lower(s."data" ->> 'document_number'), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') = ANY(${numbers}::text[])
        ORDER BY s."row_number"
        LIMIT 1000`,
    );
    return found.map((r) => ({
      id: Number(r.id),
      table_id: String(r.table_id),
      row_ref: String(r.row_ref),
      row_number: Number(r.row_number),
      data: r.data ?? {},
      action: r.action as ImportStagingRow['action'],
      status: r.status as ImportStagingRow['status'],
      existing_id: r.existing_id === null ? null : Number(r.existing_id),
      issues: [],
    }));
  }

  /**
   * Employees of the organization with one of `numbers`, by document key,
   * also when theirs was kept with points, and whether each one is linked to
   * the store. One an undo took out of it, or of another store of the
   * organization (`undone`), and no store has today, counts as of the store: it
   * comes in. Of two alike, the one written like the file, as the writer does. `db` defaults to the
   * unscoped client: the tenant goes explicit in the query.
   */
  private async existingEmployees(
    numbers: string[],
    tenant: { store_id: number; organization_id: number },
    db: unknown = this.prisma.withoutScope(),
  ): Promise<Map<string, ExistingEmployee>> {
    const asked = new Set(numbers.map((n) => n.trim()).filter(Boolean));
    const unique = [...new Set([...asked].map(employeeDocumentNumber))].filter(Boolean);
    if (unique.length === 0) return new Map();
    const own = tenantSql({ store_id: tenant.store_id }, 'gone');
    const linked = Prisma.sql`EXISTS (SELECT 1 FROM "employee_stores" es WHERE es."employee_id" = e."id" AND es."store_id" = ${tenant.store_id})`;
    /** No store has them today. */
    const loose = Prisma.sql`(e."status"::text <> 'terminated' AND NOT EXISTS (SELECT 1 FROM "employee_stores" es WHERE es."employee_id" = e."id" AND es."status"::text = 'active'))`;
    const undoneIn = (owner: Prisma.Sql) => Prisma.sql`EXISTS (SELECT 1 FROM "import_run_items" gone
            WHERE gone."entity" = 'employees' AND gone."entity_id" = e."id" AND ${owner}
              AND gone."action" IN ('created', 'provisioned') AND gone."revert_status" = 'reverted')`;
    const found = await rows<ExistingEmployee>(
      db,
      importScopedSql`
        SELECT e."id", e."document_type", e."document_number", e."first_name", e."last_name",
          e."hire_date", e."contract_type"::text AS contract_type, e."base_salary",
          e."payment_frequency"::text AS payment_frequency, e."arl_risk_level",
          EXISTS (SELECT 1 FROM "employee_stores" es
            WHERE es."employee_id" = e."id" AND es."store_id" = ${tenant.store_id}) AS in_store,
          EXISTS (SELECT 1 FROM "employee_stores" es
            WHERE es."employee_id" = e."id" AND es."store_id" = ${tenant.store_id}
              AND (e."status"::text <> 'active' OR es."status"::text <> 'active')) AS inactive_in_store,
          ${undoneIn(own)} AND ((e."status"::text = 'inactive' AND ${linked}) OR ${loose}) AS undone,
          -- Another store of the organization loaded them and undid it: nobody has them, so they may come in here.
          (${undoneIn(Prisma.sql`gone."organization_id" = ${tenant.organization_id}`)} AND NOT ${undoneIn(own)} AND NOT ${linked} AND ${loose}) AS undone_elsewhere
        FROM "employees" e
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')}
          AND regexp_replace(lower(e."document_number"), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') = ANY(${unique}::text[])
        ORDER BY e."id"`,
    );
    const out = new Map<string, ExistingEmployee>();
    for (const e of found) {
      const key = documentKey(e.document_type || 'CC', e.document_number);
      if (!out.has(key) || asked.has(e.document_number)) out.set(key, { ...e, id: Number(e.id), in_store: e.in_store || e.undone || !!e.undone_elsewhere, undone: e.undone || !!e.undone_elsewhere });
    }
    return out;
  }

  /** Store and organization of the request (API or the worker's `runIsolated`). */
  private requestTenant(): { store_id: number; organization_id: number } {
    const context = RequestContextService.asyncLocalStorage.getStore();
    const storeId = context?.store_id;
    const organizationId = context?.organization_id;
    if (
      !Number.isSafeInteger(storeId) ||
      !Number.isSafeInteger(organizationId) ||
      (storeId as number) <= 0 ||
      (organizationId as number) <= 0
    ) {
      throw new Error('employees import target needs a store and organization in the request context');
    }
    return { store_id: storeId as number, organization_id: organizationId as number };
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Writes one page through the shared writer with `provisioning: 'invite'`
   * and the receipt. Existence is checked again first: a row whose employee
   * appeared (or vanished) since the preview fails instead of turning a
   * creation into an overwrite.
   */
  async applyPage(
    stagingRows: ImportStagingRow[],
    ctx: ApplyCtx,
  ): Promise<ApplyRowResult[]> {
    const { snapshot } = ctx;
    const tenant = this.requestTenant();
    // The writer reads the tenant from the request context: it must be the
    // run's (the worker's `runIsolated(snapshot)`), never another one.
    if (tenant.store_id !== snapshot.store_id || tenant.organization_id !== snapshot.organization_id) {
      throw new Error(`employees import: request context store ${tenant.store_id} is not the run store ${snapshot.store_id}`);
    }
    const existing = await this.existingEmployees(
      stagingRows.map((row) => text(row.data.document_number)).filter((n): n is string => n !== null),
      tenant,
      ctx.tx,
    );
    const today = await this.today(tenant.store_id);

    const results = new Map<number, ApplyRowResult>();
    const pending: { row: ImportStagingRow; dto: BulkEmployeeItemDto }[] = [];
    const undone = new Set<number>();
    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      if (row.action === 'skip' || row.status === 'excluded') {
        results.set(row.id, { row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        results.set(row.id, { row_id: rowId, status: 'error', error: { code: 'invalid_row', message: 'La fila tiene errores; corrígela en Revisar' } });
        continue;
      }
      const number = text(row.data.document_number);
      const type = documentTypeOf(row.data);
      const current = number ? existing.get(documentKey(type, number)) ?? null : null;
      const changed =
        (row.action === 'create' && current !== null) ||
        (row.action === 'update' &&
          (!current || !current.in_store || (row.existing_id != null && row.existing_id !== current.id)));
      if (changed) {
        results.set(row.id, {
          row_id: rowId,
          status: 'error',
          error: { code: 'changed_since_preview', field: 'document_number', message: 'El empleado cambió desde la vista previa; vuelve a revisar la tabla' },
        });
        continue;
      }
      const parsed = this.parse(row.data, current, today);
      const blocking = parsed.issues.find((i) => i.severity === 'error');
      if (blocking) {
        results.set(row.id, { row_id: rowId, status: 'error', error: { code: blocking.code, ...(blocking.field ? { field: blocking.field } : {}), message: blocking.message } });
        continue;
      }
      pending.push({ row, dto: parsed.dto as BulkEmployeeItemDto });
      if (current?.undone) undone.add(current.id);
    }
    const withdrawn = await this.readColumns([...undone], REACTIVATED_COLUMNS, ctx);
    for (const before of Object.values(withdrawn)) before.status = 'inactive';
    await this.linkAgain([...undone], tenant.store_id);

    const attempts = pending.some(({ dto }) => dto.is_user) ? await pageAttempts(pending[0].row.table_id, ctx) : [];
    // Said before the writer touches them: a page that is cut leaves no receipt.
    const { first, doubtful } = await this.keepAccounts(pending, attempts, ctx);
    // Accounts an earlier attempt of the page left without their employee: the
    // writer takes them for people the store already had.
    const left = await this.accessLeft(pending, attempts, first, ctx);

    const user = { id: snapshot.user_id, store_id: snapshot.store_id, organization_id: snapshot.organization_id };
    for (let i = 0; i < pending.length; i += WRITER_CHUNK) {
      const chunk = pending.slice(i, i + WRITER_CHUNK);
      let written: BulkEmployeeItemResultDto[];
      try {
        const res = await this.writer.uploadEmployees(
          { employees: chunk.map((p) => p.dto) },
          user,
          { provisioning: 'invite', receipt: true },
        );
        written = res.results;
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : 'No se pudo registrar el lote de empleados';
        for (const { row } of chunk) {
          results.set(row.id, { row_id: BigInt(row.id), status: 'error', error: { code: 'writer_failed', message } });
        }
        continue;
      }
      chunk.forEach(({ row }, j) => {
        results.set(row.id, this.toApplyResult(row, written[j], left, doubtful));
      });
    }
    await this.reactivate(results, withdrawn, ctx);
    const saved = new Set([...results.values()].flatMap((result) => (result.status === 'updated' ? [result.entity_id] : [])));
    const failed = [...undone].filter((id) => !saved.has(id));
    if (failed.length > 0) {
      await ctx.tx.employee_stores.deleteMany({ where: { employee_id: { in: failed }, store_id: tenant.store_id, status: 'inactive' } });
    }
    return stagingRows.map((row) => results.get(row.id) as ApplyRowResult);
  }

  /**
   * The link with the store an undo deleted, back but inactive until the row is
   * saved: without it the writer, which reads from its own transactions, takes
   * the employee for one of another store.
   */
  private async linkAgain(ids: number[], storeId: number): Promise<void> {
    if (ids.length === 0) return;
    await this.prisma.withoutScope().employee_stores.createMany({
      data: ids.map((employee_id) => ({ employee_id, store_id: storeId, is_primary: true, status: 'inactive' as const })),
      skipDuplicates: true,
    });
  }

  /**
   * Employees an undo had taken out of the store, once the writer saved their
   * rows: it never touches the status. Their item says it, so undoing this
   * load takes them out again.
   */
  private async reactivate(
    results: Map<number, ApplyRowResult>,
    withdrawn: Readonly<Record<number, Record<string, unknown>>>,
    ctx: ApplyCtx,
  ): Promise<void> {
    const { store_id, organization_id } = ctx.snapshot;
    const back = [...results].flatMap(([row, result]) =>
      result.status === 'updated' && typeof result.entity_id === 'number' && withdrawn[result.entity_id] ? [{ row, result, id: result.entity_id }] : [],
    );
    if (back.length === 0) return;
    const ids = back.map(({ id }) => id);
    await ctx.tx.employees.updateMany({ where: { id: { in: ids }, organization_id, status: 'inactive' }, data: { status: 'active' } });
    await ctx.tx.employee_stores.updateMany({ where: { employee_id: { in: ids }, store_id }, data: { status: 'active' } });
    const now = await this.readColumns(ids, REACTIVATED_COLUMNS, ctx);
    for (const { row, result, id } of back) {
      const after = now[id];
      results.set(row, {
        ...result,
        reactivated: true,
        items: [{ entity: this.key, entity_id: id, action: 'updated', before: withdrawn[id], after, after_hash: computeImportAfterHash(after, REACTIVATED_COLUMNS) }],
      } as ImportApplyRowResult);
    }
  }

  private toApplyResult(
    row: ImportStagingRow,
    written: BulkEmployeeItemResultDto | undefined,
    left: ReadonlyMap<number, AccessLeft>,
    doubtful: ReadonlySet<number>,
  ): ImportApplyRowResult {
    const rowId = BigInt(row.id);
    if (!written) {
      return { row_id: rowId, status: 'error', error: { code: 'writer_no_result', message: 'Sin respuesta del servicio de nómina' } };
    }
    if (written.status !== 'success' || !written.employee?.id) {
      const message = written.message || 'No se pudo registrar el empleado';
      // The writer withdraws the access a failed row had already created; when
      // it could not, the owner has to know which person to check.
      if (written.access_withdrawn === false) {
        return {
          row_id: rowId,
          status: 'error',
          error: {
            code: 'access_not_withdrawn',
            message: `${message}. Además no se pudo retirar el acceso que alcanzó a crearse: revisa el usuario de esta persona en Usuarios`,
          },
        };
      }
      return { row_id: rowId, status: 'error', error: { code: 'writer_rejected', message } };
    }
    const employeeId = Number(written.employee.id);
    if (written.action === 'created') {
      const recovered = written.receipt?.user_id != null ? left.get(written.receipt.user_id) : undefined;
      // That access is of this import too: its undo has to take it away. The
      // writer invites only the accounts it creates, so nobody was invited.
      const receipt: EmployeeProvisioningReceipt | undefined =
        written.receipt && recovered
          ? {
              employee_id: written.receipt.employee_id,
              user_id: written.receipt.user_id,
              user_created: recovered.user_created,
              store_user_created: true,
              role_ids_added: [...new Set([...recovered.role_ids, ...written.receipt.role_ids_added])],
              // What this attempt changed of an account that was already there goes back too.
              ...(recovered.user_created
                ? { invitation_requested: false }
                : written.receipt.defaults_changed
                  ? { defaults_changed: written.receipt.defaults_changed }
                  : {}),
            }
          : written.receipt;
      // The receipt only says what this attempt changed: what was already there stays when it is undone.
      const notices: ImportRowIssue[] = [];
      if (receipt?.user_id != null && !receipt.user_created && doubtful.has(receipt.user_id)) notices.push(ACCOUNT_CHANGE_UNKNOWN);
      if (recovered && !recovered.user_created) notices.push(recovered.in_use ? ACCOUNT_IN_USE : ACCOUNT_ACCESS_UNKNOWN);
      return {
        row_id: rowId,
        status: 'created',
        entity_id: employeeId,
        // `invitation_requested: false` stays on the item, so the history shows
        // which new accesses got no reset email (they can ask for one).
        ...(receipt
          ? {
              receipt:
                written.invitation_requested !== undefined
                  ? { ...receipt, invitation_requested: written.invitation_requested }
                  : receipt,
            }
          : {}),
        effects:
          receipt?.user_id != null &&
          (receipt.user_created || receipt.store_user_created || receipt.role_ids_added.length > 0)
            ? [accessEffect(receipt.user_id)]
            : [],
        ...oneNotice(notices),
      };
    }
    return { row_id: rowId, status: 'updated', entity_id: employeeId };
  }

  /**
   * Employees an interrupted page created (§13.4). The document is unique in
   * the organization, so the employee with the document of the row that the
   * page created is its own; the writer saves it with its link to the store in
   * one transaction. The receipt is read back from what is there: only the
   * access the page is known to have given, never the rest.
   */
  async adoptCreated({ unmatched, createdByPage, evidence }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    const { store_id, organization_id } = ctx.snapshot;
    const numbers = unmatched.flatMap((row) => text(row.data.document_number) ?? []);
    const existing = await this.existingEmployees(numbers, { store_id, organization_id }, ctx.tx);
    const own = await createdByPage('employees', [...existing.values()].map((employee) => employee.id));
    const saved = await this.readTracked([...own], [], ctx);
    const today = await this.today(store_id);
    for (const row of unmatched) {
      const number = text(row.data.document_number);
      const current = number ? existing.get(documentKey(documentTypeOf(row.data), number)) : undefined;
      // Of another import or of a person: the writer answers the row as in any load.
      if (!current || !own.delete(current.id)) continue;
      const { dto, provided, issues } = this.parse(row.data, null, today);
      const record = saved[current.id] as Record<string, unknown>;
      // Without a date the writer put the one of that day.
      const columns = provided.filter((column) => column !== 'hire_date' || text(row.data.hire_date) !== null);
      const whole =
        !issues.some((i) => i.severity === 'error') &&
        current.in_store &&
        !current.inactive_in_store &&
        columns.every((column) => sameValue(column, (dto as Record<string, unknown>)[column], record[column]));
      // The employee is there, so the attempt that saved it had changed the account: what it was right before is its own.
      const accounts = { ...evidence?.[ACCOUNTS], ...evidence?.[ACCOUNTS_LAST] };
      const first = evidence?.[ACCOUNTS];
      const receipt = whole ? await this.receiptLeft(current.id, dto.is_user === true, createdByPage, accounts, first, ctx) : null;
      const userId = receipt && !receipt.user_created ? receipt.user_id : null;
      const notices: ImportRowIssue[] = [];
      if (userId !== null) {
        if (!accounts[userId]) {
          if (await this.defaultsMayHaveChanged(userId, ctx)) notices.push(ACCOUNT_BEFORE_UNKNOWN);
        } else if (changedInBetween(first?.[userId], accounts[userId], store_id)) {
          notices.push(ACCOUNT_CHANGE_UNKNOWN);
        }
        if (receipt?.store_user_created) notices.push(ACCOUNT_ACCESS_UNKNOWN);
      }
      const answer: ImportApplyRowResult | null = receipt
        ? {
            row_id: BigInt(row.id),
            status: 'created',
            entity_id: current.id,
            receipt,
            effects: receipt.user_id !== null && (receipt.user_created || receipt.store_user_created) ? [accessEffect(receipt.user_id)] : [],
            ...oneNotice(notices),
          }
        : null;
      out.set(row.id, answer);
    }
    return out;
  }

  /**
   * Access the page gave with an employee, as far as it can be proved: the
   * account and the link with the store by when they were made (never a link
   * the first attempt already found), and the `employee` role of this store
   * only with one of them (`user_roles` keeps no date). `null` = the row asked
   * for an access that is not there.
   */
  private async receiptLeft(
    employeeId: number,
    asked: boolean,
    createdByPage: InterruptedRows['createdByPage'],
    accounts: ImportOriginals[string],
    first: ImportOriginals[string] | undefined,
    ctx: ApplyCtx,
  ): Promise<(EmployeeProvisioningReceipt & { invitation_requested?: boolean }) | null> {
    const { store_id, organization_id } = ctx.snapshot;
    const employee = await ctx.tx.employees.findFirst({ where: { id: employeeId, organization_id }, select: { user_id: true } });
    const userId = employee?.user_id ?? null;
    if (userId === null) {
      return asked ? null : { employee_id: employeeId, user_id: null, user_created: false, store_user_created: false, role_ids_added: [] };
    }
    const link = await ctx.tx.store_users.findFirst({ where: { store_id, user_id: userId }, select: { id: true } });
    const userCreated = (await createdByPage('users', [userId])).has(userId);
    const linkCreated = link !== null && !memberAtStart(first?.[userId], link.id) && (await createdByPage('store_users', [link.id])).has(link.id);
    const roles = userCreated || linkCreated ? await this.storeRoles([userId], ctx) : new Map<number, number[]>();
    const defaults = userCreated ? undefined : defaultsGiven(accounts[userId], store_id);
    return {
      employee_id: employeeId,
      user_id: userId,
      user_created: userCreated,
      store_user_created: linkCreated,
      role_ids_added: roles.get(userId) ?? [],
      ...(defaults ? { defaults_changed: defaults } : {}),
      ...(userCreated ? { invitation_requested: (await ctx.tx.password_reset_tokens.count({ where: { user_id: userId } })) > 0 } : {}),
    };
  }

  /**
   * How the accounts of `pending` the organization already had are before the
   * page and before this attempt, found as the writer does (its document),
   * kept in the mark. Answers how the first attempt that saw each one found
   * it, and the ones that changed since then in a way nobody can tell whose it
   * was ({@link changedInBetween}).
   */
  private async keepAccounts(
    pending: readonly { row: ImportStagingRow; dto: BulkEmployeeItemDto }[],
    attempts: readonly string[],
    ctx: ApplyCtx,
  ): Promise<{ first: ImportOriginals[string]; doubtful: Set<number> }> {
    const { organization_id, store_id } = ctx.snapshot;
    const asked = pending.filter(({ row, dto }) => dto.is_user && row.action === 'create');
    if (asked.length === 0) return { first: {}, doubtful: new Set() };
    const matchedUserIds = await this.userIdsByDocuments(
      organization_id,
      asked.map(({ dto }) => dto.document_number),
      ctx.tx,
    );
    if (matchedUserIds.length === 0) return { first: {}, doubtful: new Set() };
    const found = await ctx.tx.users.findMany({
      where: { organization_id, id: { in: matchedUserIds } },
      select: {
        id: true,
        main_store_id: true,
        user_settings: { select: { app_type: true } },
        user_roles: { select: { roles: { select: { name: true } } } },
        store_users: { where: { store_id }, select: { id: true } },
      },
    });
    if (found.length === 0) return { first: {}, doubtful: new Set() };
    const now = Object.fromEntries(
      found.map((user): [number, AccountBefore] => [
        user.id,
        {
          main_store_id: user.main_store_id,
          app_type: user.user_settings?.app_type ?? null,
          high_privilege: StaffProvisioningService.hasHighPrivilege(user.user_roles.flatMap(({ roles }) => roles?.name ?? [])),
          // Seen for the first time in a later attempt, an earlier one may have given it.
          member_at_start: attempts.length === 1 && user.store_users.length > 0,
          ...(attempts.length === 1 && user.store_users[0] ? { member_link_id: user.store_users[0].id } : {}),
        },
      ]),
    );
    const db = this.prisma.withoutScope() as unknown as ExistingRawClient;
    const { table_id } = asked[0].row;
    const first = await keepEvidence(db, table_id, ACCOUNTS, now, 'first', ctx);
    await keepEvidence(db, table_id, ACCOUNTS_LAST, now, 'last', ctx);
    return { first, doubtful: new Set(found.map(({ id }) => id).filter((id) => changedInBetween(first[id], now[id], store_id))) };
  }

  /**
   * Without what the page said of an account, whether the writer may have
   * changed its start store or its app type: one of them is today what the
   * writer gives.
   */
  private async defaultsMayHaveChanged(userId: number, ctx: ApplyCtx): Promise<boolean> {
    const user = await ctx.tx.users.findFirst({
      where: { id: userId, organization_id: ctx.snapshot.organization_id },
      select: { main_store_id: true, user_settings: { select: { app_type: true } } },
    });
    return user?.main_store_id === ctx.snapshot.store_id || user?.user_settings?.app_type === WRITER_APP_TYPE;
  }

  /** The `employee` role each user has in the store, the only one the writer gives. */
  private async storeRoles(userIds: readonly number[], ctx: ApplyCtx): Promise<Map<number, number[]>> {
    const { store_id, organization_id } = ctx.snapshot;
    const found = await ctx.tx.user_roles.findMany({
      where: { user_id: { in: [...userIds] }, store_id, users: { organization_id }, roles: { name: 'employee' } },
      select: { user_id: true, role_id: true },
    });
    const out = new Map<number, number[]>();
    for (const { user_id, role_id } of found) if (user_id !== null && role_id !== null) out.set(user_id, [...(out.get(user_id) ?? []), role_id]);
    return out;
  }

  /**
   * Access an earlier attempt of the page gave before it was cut, with no
   * employee yet, by user: the account when the page made it (still waiting
   * for the person's first password), or only its link with the store. A link
   * made in that time may be of a person too: only the ones the first attempt
   * already found (`first`) are known not to be of the load.
   */
  private async accessLeft(
    pending: readonly { row: ImportStagingRow; dto: BulkEmployeeItemDto }[],
    attempts: readonly string[],
    first: ImportOriginals[string],
    ctx: ApplyCtx,
  ): Promise<Map<number, AccessLeft>> {
    const asked = pending.filter(({ dto }) => dto.is_user);
    if (asked.length === 0 || attempts.length < 2) return new Map();
    const { store_id, organization_id } = ctx.snapshot;
    const matchedUserIds = await this.userIdsByDocuments(
      organization_id,
      asked.map(({ dto }) => dto.document_number),
      ctx.tx,
    );
    if (matchedUserIds.length === 0) return new Map();
    const found = await ctx.tx.users.findMany({
      where: { organization_id, id: { in: matchedUserIds }, employees_link: { none: {} } },
      select: { id: true, state: true, store_users: { where: { store_id }, select: { id: true } } },
    });
    const made = (entity: 'users' | 'store_users', ids: number[]) =>
      createdInWindow(ctx.tx as unknown as ExistingRawClient, ctx, entity, ids, attempts);
    const accounts = await made('users', found.map((user) => user.id));
    const links = await made('store_users', found.flatMap((user) => user.store_users.flatMap(({ id }) => (memberAtStart(first[user.id], id) ? [] : [id]))));
    const own = (user: (typeof found)[number]) => accounts.has(user.id) && user.state === 'pending_verification';
    const left = found.filter((user) => own(user) || user.store_users.some((link) => links.has(link.id)));
    if (left.length === 0) return new Map();
    const roles = await this.storeRoles(left.map((user) => user.id), ctx);
    return new Map(left.map((user) => [user.id, { user_created: own(user), in_use: accounts.has(user.id) && !own(user), role_ids: roles.get(user.id) ?? [] }]));
  }

  /** User IDs in `organizationId` whose `document_number` matches `docs` ignoring dots/spaces. */
  private async userIdsByDocuments(
    organizationId: number,
    docs: readonly string[],
    tx: ApplyCtx['tx'],
  ): Promise<number[]> {
    const unique = [...new Set(docs.map(employeeDocumentNumber))].filter(Boolean);
    if (unique.length === 0) return [];
    const rows = await tx.$queryRaw<{ id: number }[]>(Prisma.sql`
      SELECT u."id" FROM "users" u
      WHERE u."organization_id" = ${organizationId}
        AND regexp_replace(lower(coalesce(u."document_number", '')), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') = ANY(${unique}::text[])`);
    return rows.map((r) => r.id);
  }

  /** Tracked columns of `ids` before the write, in `ctx.tx` with the organization explicit. */
  snapshotBefore(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, fields, ctx);
  }

  /** Same columns after the write (source of `after` and `after_hash`). */
  captureAfter(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, fields, ctx);
  }

  private async readTracked(
    ids: number[],
    fields: string[],
    ctx: ApplyCtx,
  ): Promise<Record<number, object>> {
    const requested = fields.filter((f) => TRACKED.has(f));
    return this.readColumns(ids, [...new Set(requested.length > 0 ? requested : EMPLOYEE_TRACKED_COLUMNS)], ctx);
  }

  private async readColumns(ids: number[], columns: readonly string[], ctx: ApplyCtx): Promise<Record<number, Record<string, unknown>>> {
    const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id));
    if (unique.length === 0) return {};
    const select: Record<string, true> = { id: true };
    for (const column of columns) select[column] = true;
    const found = (await (ctx.tx as unknown as {
      employees: { findMany(args: object): Promise<Record<string, unknown>[]> };
    }).employees.findMany({
      where: { id: { in: unique }, organization_id: ctx.snapshot.organization_id },
      select,
    })) as Record<string, unknown>[];
    const out: Record<number, Record<string, unknown>> = {};
    for (const record of found) {
      const values: Record<string, unknown> = {};
      for (const column of columns) values[column] = jsonSafe(record[column]);
      out[Number(record.id)] = values;
    }
    return out;
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /**
   * §9.3 rows `provisioned` and `updated`, the window and foreign items.
   * Read only, inside `ctx.tx`; database errors propagate (u3-01).
   */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probe, blocks: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })) };
    }
    const probed = probe.probed(items).filter((item) => item.entity === this.key);
    const provisioning = probed.filter(isProvisioning);
    // The u3-01 probe reads `provisioned` and `created` by action: the same
    // item goes as each one, without changing what is stored.
    const asProvisioned = provisioning.map((item) => ({ ...item, action: 'provisioned' as const }));
    const asCreated = provisioning.map((item) => ({ ...item, action: 'created' as const }));
    const updated = probed.filter((item) => item.action === 'updated');
    // Nothing used it while it was inactive: whatever does now came after this load.
    const broughtBack = updated.filter(isReactivation).map((item) => ({ ...item, action: 'created' as const }));
    const unknown = probed
      .filter((item) => !isProvisioning(item) && item.action !== 'updated')
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const foreign = items
      .filter((item) => item.entity !== this.key)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      foreign,
      unknown,
      probe.windowExpired(items),
      await probe.notFound([...provisioning, ...updated], EMPLOYEE_ENTITY_TABLE),
      await usedInOtherStore(probe, [...asCreated, ...broughtBack], EMPLOYEE_USES),
      await probe.provisioned(asProvisioned),
      await probe.createdDependents([...asCreated, ...broughtBack], {
        entity_table: EMPLOYEE_ENTITY_TABLE,
        dependents: EMPLOYEE_DEPENDENTS,
      }),
      await this.laterAccess(provisioning, probe.run, ctx),
      await this.stillAttends(provisioning, probe.run, ctx),
      // Somebody corrected their salary or retired them: the undo does not take that away.
      await probe.changedAfterImport([...updated, ...asCreated.filter((item) => item.after_hash !== null)], EMPLOYEE_ENTITY_TABLE),
      await this.terminated(provisioning, probe.run, ctx),
    );
    return { probe, blocks };
  }

  /** Employees of the run somebody retired afterwards: an undo would turn «retirado» into «inactivo». */
  private async terminated(items: ImportRunItem[], run: { organization_id: number }, ctx: RevertCtx): Promise<LaterActivity[]> {
    const ids = items.flatMap((item) => (item.entity_id !== null ? [item.entity_id] : []));
    if (ids.length === 0) return [];
    const found = await ctx.tx.employees.findMany({
      where: { id: { in: ids }, organization_id: run.organization_id, status: 'terminated' },
      select: { id: true },
    });
    const gone = new Set(found.map(({ id }) => id));
    return items.filter((item) => gone.has(item.entity_id as number)).map((item) => ({ item_id: item.id, reason: 'changed_after_import' as const }));
  }

  /** Employees of the run that attend bookings: without their access the agenda would go on offering them. */
  private async stillAttends(items: ImportRunItem[], run: { organization_id: number }, ctx: RevertCtx): Promise<LaterActivity[]> {
    const people = items.flatMap((item) => {
      if (item.entity_id === null) return [];
      const receipt = provisioningReceipt(item.receipt);
      // An account from before the run may have attended bookings already.
      const user_id = receipt?.user_created && receipt.employee_id === item.entity_id ? receipt.user_id : null;
      return [{ item_id: item.id, employee_id: item.entity_id, user_id }];
    });
    if (people.length === 0) return [];
    const userIds = people.flatMap(({ user_id }) => (user_id === null ? [] : [user_id]));
    const found = await ctx.tx.service_providers.findMany({
      where: {
        is_active: true,
        store: { organization_id: run.organization_id },
        OR: [{ employee_id: { in: people.map(({ employee_id }) => employee_id) } }, { user_id: { in: userIds } }],
      },
      select: { id: true, employee_id: true, user_id: true },
      orderBy: { id: 'asc' },
    });
    return people.flatMap((person): LaterActivity[] => {
      const provider = found.find((p) => p.employee_id === person.employee_id || (person.user_id !== null && p.user_id === person.user_id));
      return provider ? [{ item_id: person.item_id, reason: 'used_downstream', ref: { ref_table: 'service_providers', ref_id: provider.id } }] : [];
    });
  }

  /**
   * A user the run CREATED had only what the run gave it: any store
   * membership or role outside its receipt was granted after the import (by
   * an admin), and deactivating the user would take that access away too.
   * `used_downstream` with the row as reference. Read only, inside `ctx.tx`,
   * with the organization explicit.
   */
  private async laterAccess(
    items: ImportRunItem[],
    run: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const blocks: LaterActivity[] = [];
    for (const item of items) {
      const receipt = provisioningReceipt(item.receipt);
      // A receipt that is not of the item's employee fails closed in `revert`.
      if (!receipt?.user_created || receipt.user_id === null || receipt.employee_id !== item.entity_id) continue;
      const userId = receipt.user_id;
      const membership = await ctx.tx.store_users.findFirst({
        where: { user_id: userId, store_id: { not: run.store_id }, user: { organization_id: run.organization_id } },
        select: { store_id: true },
        orderBy: { id: 'asc' },
      });
      if (membership) {
        blocks.push({ item_id: item.id, reason: 'used_downstream', message_key: USED_IN_OTHER_STORE_KEY, ref: { ref_table: 'stores', ref_id: membership.store_id } });
        continue;
      }
      const role = await ctx.tx.user_roles.findFirst({
        where: {
          user_id: userId,
          users: { organization_id: run.organization_id },
          OR: [
            { store_id: null },
            { store_id: { not: run.store_id } },
            { role_id: { notIn: receipt.role_ids_added } },
          ],
        },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      if (role) {
        blocks.push({ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'user_roles', ref_id: role.id } });
      }
    }
    return blocks;
  }

  /**
   * One item at a time inside `ctx.tx` (the item's Serializable transaction):
   * the blocks are decided again first, without writing; only a free item is
   * written. Never touches access the person had before the run.
   */
  async revert(
    items: ImportRunItem[],
    _effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((b) => [b.item_id, b]));
    const outcomes: RevertOutcome[] = [];
    for (const item of items) {
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({ item_id: item.id, status: item.revert_status, ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}) });
        continue;
      }
      const block = blocked.get(item.id);
      if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block));
        continue;
      }
      const scope = { store_id: probe.run.store_id, organization_id: probe.run.organization_id };
      outcomes.push(
        isProvisioning(item)
          ? await this.revertProvisioned(item, scope, ctx)
          : await this.revertUpdated(item, scope, ctx),
      );
    }
    return outcomes;
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    { ref, message_key }: Pick<LaterActivity, 'ref' | 'message_key'> = {},
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') {
      return { item_id: item.id, status: 'reverted', reason };
    }
    return { item_id: item.id, status: 'blocked', reason, message_key: message_key ?? `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
  }

  /**
   * §9.4 `provisioned`: takes the employee out of this store (its link; the
   * record is of the organization and its status is never written); deactivates the user only when the run created it, invalidating its
   * pending reset link; deletes the `store_users` / `user_roles` rows the run
   * created; gives an existing user back the start store and app type the
   * run overwrote (`defaults_changed`, compare and set). Every write carries
   * the tenant; a user, store membership or role the run did not create is
   * never deleted nor deactivated.
   */
  private async revertProvisioned(
    item: ImportRunItem,
    scope: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<RevertOutcome> {
    const receipt = provisioningReceipt(item.receipt);
    if (!receipt || receipt.employee_id !== item.entity_id) {
      this.logger.warn(`undo of employees item ${item.id}: receipt missing or not of employee ${item.entity_id}; left untouched`);
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    const tx = ctx.tx;
    const employee = await tx.employees.count({ where: { id: receipt.employee_id, organization_id: scope.organization_id } });
    if (employee === 0) return this.blockedOutcome(item, 'not_found');
    await tx.employee_stores.deleteMany({ where: { employee_id: receipt.employee_id, store_id: scope.store_id } });
    const userId = receipt.user_id;
    if (userId !== null) {
      if (receipt.user_created) {
        const user = await tx.users.updateMany({
          where: { id: userId, organization_id: scope.organization_id },
          data: { state: 'inactive' },
        });
        if (user.count > 0) {
          await tx.password_reset_tokens.updateMany({
            where: { user_id: userId, used: false },
            data: { used: true },
          });
        }
      }
      // A user of another organization never reaches here: the receipt was
      // written by this run, and the deletes below are bound to its store.
      if (receipt.store_user_created) {
        await tx.store_users.deleteMany({
          where: { store_id: scope.store_id, user_id: userId, user: { organization_id: scope.organization_id } },
        });
      }
      if (receipt.role_ids_added.length > 0) {
        await tx.user_roles.deleteMany({
          where: {
            user_id: userId,
            store_id: scope.store_id,
            role_id: { in: receipt.role_ids_added },
            users: { organization_id: scope.organization_id },
          },
        });
      }
      if (!receipt.user_created && receipt.defaults_changed) {
        await this.restoreDefaults(userId, receipt.defaults_changed, scope, ctx);
      }
    }
    return { item_id: item.id, status: 'reverted', message_key: EMPLOYEE_REVERT_MESSAGE_KEYS.reverted };
  }

  /**
   * Gives an existing user back the start store and app type the run
   * overwrote, each only while it still holds the value the run set (compare
   * and set): a change made after the import is never undone. Both writes
   * carry the organization.
   */
  private async restoreDefaults(
    userId: number,
    defaults: ProvisioningDefaultsChanged,
    scope: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<void> {
    const tx = ctx.tx;
    if (defaults.main_store_id) {
      const { before, after } = defaults.main_store_id;
      // The previous start store must still be a store of the organization.
      const restorable =
        before === null ||
        (await tx.stores.count({ where: { id: before, organization_id: scope.organization_id } })) > 0;
      if (restorable) {
        await tx.users.updateMany({
          where: { id: userId, organization_id: scope.organization_id, main_store_id: after },
          data: { main_store_id: before },
        });
      }
    }
    if (defaults.app_type) {
      const { before, after } = defaults.app_type;
      await tx.user_settings.updateMany({
        where: { user_id: userId, app_type: after, user: { organization_id: scope.organization_id } },
        data: { app_type: before },
      });
    }
  }

  /** §9.4 `update`: restores `before`, column by column (hash checked by the probe). */
  private async revertUpdated(
    item: ImportRunItem,
    scope: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<RevertOutcome> {
    if (!item.before) return this.blockedOutcome(item, 'window_expired');
    const data: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(item.before)) {
      if (!TRACKED.has(column)) continue;
      if (column === 'hire_date') data[column] = value === null ? null : new Date(String(value));
      else if (column === 'base_salary') data[column] = value === null ? null : new Prisma.Decimal(String(value));
      else data[column] = value;
    }
    if (Object.keys(data).length === 0) {
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    if (isReactivation(item)) {
      await ctx.tx.employee_stores.deleteMany({
        where: { employee_id: item.entity_id as number, store_id: scope.store_id, employee: { organization_id: scope.organization_id } },
      });
    }
    const { count } = await ctx.tx.employees.updateMany({
      where: { id: item.entity_id as number, organization_id: scope.organization_id },
      data,
    });
    return count > 0
      ? { item_id: item.id, status: 'reverted', message_key: EMPLOYEE_REVERT_MESSAGE_KEYS.restored }
      : this.blockedOutcome(item, 'not_found');
  }
}
