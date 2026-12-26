import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type { PayrollReportsService } from '../../../domains/store/reports/payroll/payroll-reports.service';
import type { PayrollReportsExportService } from '../../../domains/store/reports/payroll/payroll-reports-export.service';
import type { S3Service } from '../../../common/services/s3.service';
import type {
  CostCenterView,
  CostCentersService,
} from '../../../domains/store/payroll/cost-centers/cost-centers.service';
import {
  CreateCostCenterDto,
  UpdateCostCenterDto,
} from '../../../domains/store/payroll/cost-centers/dto/cost-center.dto';
import {
  COST_CENTER_KIND_LABELS,
  COST_CENTER_KIND_PUC,
  COST_CENTER_KINDS,
  isCostCenterKind,
  normalizeCostCenterCode,
} from '../../../domains/store/payroll/cost-centers/cost-center.shared';
import { readBack } from './read-back';
import {
  PAYROLL_COST_CENTER_REPORT,
  costCenterTotals,
} from '../../../common/reports/payroll-report.shared';
import { toolFailure } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';

/**
 * FV6 · TV6 (R1, R12 · RV1.1) + fix1 (P-FV6.1 = A) — Vex y el centro de
 * costo, dentro de la tienda. Los centros viven en la tabla `cost_centers`
 * de cada tienda (sembrados Administrativo, Ventas y Operativo); cada uno
 * pertenece a un grupo de gasto de la nómina (51/52/72).
 *
 *  - `list_cost_centers` (N0): los centros, su grupo PUC y empleados activos.
 *  - `get_cost_center_report` (N0): la nómina liquidada por centro de costo,
 *    con los mismos ítems de Reportes > Nómina > «Nómina por empleado».
 *  - `export_cost_center_report` (N0): el mismo reporte en Excel, con hoja
 *    «Filtros», sin tarjeta.
 *  - `create_cost_center` / `update_cost_center` (N1, `standard`): vista
 *    previa + confirmación con el servicio de la pantalla (Nómina >
 *    Configuración), que audita el antes y el después. Sin `compensate`:
 *    van de a una, nunca en un lote de varios. No son irreversibles: un
 *    centro se edita o se desactiva.
 *
 * Nada de ids internos en lo que ve la persona (DT-68): el centro se nombra
 * por su código o su nombre.
 */

export interface CostCenterVexToolDeps {
  costCenters: Pick<CostCentersService, 'findAll' | 'findByCode' | 'create' | 'update'>;
  payrollReports: Pick<PayrollReportsService, 'getPayrollByCostCenter'>;
  payrollReportsExport: Pick<PayrollReportsExportService, 'exportByCostCenter'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
}

/** `EmployeesController` (lista de empleados, donde se ve el centro de costo). */
const PERM_EMPLOYEES_READ = 'store:payroll:employees:read';
/** `ReportsController` (`store/reports/payroll/*`). */
const PERM_REPORTS_READ = 'store:payroll:read';
/** `CostCentersController` POST/PATCH (Nómina > Configuración). */
const PERM_SETTINGS_WRITE = 'store:payroll:settings:write';

const LINK_TTL_SECONDS = 15 * 60;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DELIVERY_NOTE =
  'Muestra el archivo con vex_render_file pasando s3_key y filename, que es el file_name de aquí (nunca download_url: vence en 15 minutos). No describas cifras que no leíste; los totales de arriba son los del archivo.';
const LIST_NOTE =
  'Los centros de costo se administran en Nómina > Configuración y se asignan a cada empleado en Nómina > Empleados. Para crear uno usa create_cost_center; para renombrarlo, cambiar su grupo o desactivarlo, update_cost_center. Un centro no se borra: se desactiva.';
const REPORT_NOTE =
  'Cada empleado cuenta en el centro de costo que tiene hoy en Nómina > Empleados; en Asientos y Libro auxiliar, cada línea lleva el centro que tenía el empleado al causar la nómina. Solo entran nóminas aprobadas, enviadas, aceptadas o pagadas, por la fecha de fin del período, igual que Reportes > Nómina.';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const moneyFormat = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});
function money(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? moneyFormat.format(n) : '(vacío)';
}

const guard =
  (
    fn: (args: Record<string, any>, context: ToolExecutionContext) => Promise<Record<string, any>>,
  ) =>
  async (args: Record<string, any>, context: ToolExecutionContext): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'payroll'));
    }
  };

function storeContextError(context: ToolExecutionContext): string | null {
  return context?.organization_id && context?.store_id
    ? null
    : 'Sin tienda en contexto: el centro de costo se consulta desde Vex siempre dentro de una tienda.';
}

function cleanDay(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Rango opcional AAAA-MM-DD; error legible si está mal escrito o invertido. */
function readRange(
  args: Record<string, any>,
): { ok: true; date_from?: string; date_to?: string } | { ok: false; error: string } {
  const date_from = cleanDay(args.date_from);
  const date_to = cleanDay(args.date_to);
  for (const value of [date_from, date_to]) {
    if (value && !ISO_DAY.test(value)) return { ok: false, error: 'Las fechas van como AAAA-MM-DD.' };
  }
  if (date_from && date_to && date_from > date_to) {
    return { ok: false, error: 'La fecha «desde» es posterior a la fecha «hasta».' };
  }
  return { ok: true, date_from, date_to };
}

function periodLabel(date_from?: string, date_to?: string): string {
  if (date_from && date_to) return `${date_from} a ${date_to}`;
  if (date_from) return `Desde ${date_from}`;
  if (date_to) return `Hasta ${date_to}`;
  return 'Todos los períodos';
}

/** Fila legible para el chat: cifras en pesos, con los encabezados de la pantalla. */
function readableRow(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const column of PAYROLL_COST_CENTER_REPORT.columns) {
    const value = row[column.key];
    if (value === undefined) continue;
    out[column.header] = column.type === 'currency' ? money(value) : value;
  }
  return out;
}

const RANGE_PARAMETERS = {
  type: 'object',
  properties: {
    date_from: { type: 'string', description: 'AAAA-MM-DD (opcional), por la fecha de fin del período de la nómina.' },
    date_to: { type: 'string', description: 'AAAA-MM-DD (opcional), por la fecha de fin del período de la nómina.' },
  },
} as const;

const ACTIVE_LABEL = (active: boolean) => (active ? 'Activo' : 'Inactivo');

/** Centro como lo ve la persona: código y nombre, nunca id. */
function readableCenter(center: CostCenterView) {
  return {
    code: center.code,
    name: center.name,
    group: center.kind_label,
    puc_group: center.puc_group,
    status: ACTIVE_LABEL(center.is_active),
    active_employees: center.active_employees,
  };
}

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: 'payroll' };
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function validated<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain);
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  if (!errors.length) return { ok: true, dto };
  const details = errors.flatMap((e) => Object.values(e.constraints ?? {})).join('; ');
  return { ok: false, message: `Los datos no pasaron la validación: ${details}.` };
}

type Change = ToolPreview['changes'][number];

async function planCreate(
  deps: CostCenterVexToolDeps,
  args: Record<string, any>,
  context: ToolExecutionContext,
): Promise<{ ok: true; dto: CreateCostCenterDto; changes: Change[] } | { ok: false; message: string }> {
  const noStore = storeContextError(context);
  if (noStore) return { ok: false, message: noStore };
  const kind = cleanString(args.kind) ?? 'administrative';
  if (!isCostCenterKind(kind)) {
    return { ok: false, message: 'El grupo va como administrative, sales u operational.' };
  }
  const check = validated(CreateCostCenterDto, {
    code: cleanString(args.code),
    name: cleanString(args.name),
    kind,
  });
  if (!check.ok) return check;
  const dto = check.dto;
  const centers = await deps.costCenters.findAll({ include_inactive: true, read_only: true });
  const name = dto.name.trim().toLowerCase();
  const clash = centers.find(
    (c) => c.code === normalizeCostCenterCode(dto.code) || c.name.trim().toLowerCase() === name,
  );
  if (clash) {
    return {
      ok: false,
      message: `Ya existe el centro de costo ${clash.code} «${clash.name}» en esta tienda. Usa otro código y otro nombre, o edítalo con update_cost_center.`,
    };
  }
  return {
    ok: true,
    dto,
    changes: [
      { field: 'code', label: 'Código', from: null, to: normalizeCostCenterCode(dto.code) },
      { field: 'name', label: 'Nombre', from: null, to: dto.name.trim() },
      {
        field: 'kind',
        label: 'Grupo de la nómina',
        from: null,
        to: `${COST_CENTER_KIND_LABELS[kind]} (${COST_CENTER_KIND_PUC[kind]})`,
      },
      { field: 'is_active', label: 'Estado', from: null, to: 'Activo' },
    ],
  };
}

async function planUpdate(
  deps: CostCenterVexToolDeps,
  args: Record<string, any>,
  context: ToolExecutionContext,
  read_only: boolean,
): Promise<
  | { ok: true; center: CostCenterView; dto: UpdateCostCenterDto; changes: Change[]; kindChanged: boolean }
  | { ok: false; message: string }
> {
  const noStore = storeContextError(context);
  if (noStore) return { ok: false, message: noStore };
  const ref = cleanString(args.cost_center);
  if (!ref) return { ok: false, message: 'Dime el código o el nombre del centro de costo.' };
  // Al aplicar hacen falta los ids reales: ahí sí se crean los de por defecto.
  const centers = await deps.costCenters.findAll({ include_inactive: true, read_only });
  const center =
    centers.find((c) => c.code === normalizeCostCenterCode(ref)) ??
    centers.find((c) => c.name.trim().toLowerCase() === ref.toLowerCase());
  if (!center) {
    return {
      ok: false,
      message: `No encontré el centro de costo «${ref}» en esta tienda. Los centros son: ${centers.map((c) => `${c.code} ${c.name}`).join(', ') || 'ninguno'}.`,
    };
  }
  const kind = cleanString(args.kind);
  if (kind !== undefined && !isCostCenterKind(kind)) {
    return { ok: false, message: 'El grupo va como administrative, sales u operational.' };
  }
  const plain: Record<string, unknown> = {};
  if (cleanString(args.new_code) !== undefined) plain.code = cleanString(args.new_code);
  if (cleanString(args.new_name) !== undefined) plain.name = cleanString(args.new_name);
  if (kind !== undefined) plain.kind = kind;
  if (typeof args.is_active === 'boolean') plain.is_active = args.is_active;
  const check = validated(UpdateCostCenterDto, plain);
  if (!check.ok) return check;
  const dto = check.dto;

  const changes: Change[] = [];
  if (dto.code !== undefined && dto.code !== center.code) {
    changes.push({ field: 'code', label: 'Código', from: center.code, to: dto.code });
  }
  if (dto.name !== undefined && dto.name !== center.name) {
    changes.push({ field: 'name', label: 'Nombre', from: center.name, to: dto.name });
  }
  if (dto.kind !== undefined && dto.kind !== center.kind) {
    changes.push({
      field: 'kind',
      label: 'Grupo de la nómina',
      from: `${COST_CENTER_KIND_LABELS[center.kind]} (${COST_CENTER_KIND_PUC[center.kind]})`,
      to: `${COST_CENTER_KIND_LABELS[dto.kind]} (${COST_CENTER_KIND_PUC[dto.kind]})`,
    });
  }
  if (dto.is_active !== undefined && dto.is_active !== center.is_active) {
    changes.push({
      field: 'is_active',
      label: 'Estado',
      from: ACTIVE_LABEL(center.is_active),
      to: ACTIVE_LABEL(dto.is_active),
    });
  }
  if (changes.length === 0) {
    return { ok: false, message: `El centro de costo ${center.code} «${center.name}» ya está así: no hay nada que cambiar.` };
  }
  if (dto.is_active === false && center.is_active && center.active_employees > 0) {
    return {
      ok: false,
      message: `${center.name} tiene ${center.active_employees} empleado(s) activo(s). Pásalos a otro centro de costo en Nómina > Empleados antes de desactivarlo.`,
    };
  }
  const others = centers.filter((c) => c.code !== center.code);
  const clash = others.find(
    (c) =>
      (dto.code !== undefined && c.code === dto.code) ||
      (dto.name !== undefined && c.name.trim().toLowerCase() === dto.name.trim().toLowerCase()),
  );
  if (clash) {
    return { ok: false, message: `Ya existe el centro de costo ${clash.code} «${clash.name}» en esta tienda.` };
  }
  return {
    ok: true,
    center,
    dto,
    changes,
    kindChanged: changes.some((c) => c.field === 'kind'),
  };
}

export function createCostCenterVexTools(deps: CostCenterVexToolDeps): RegisteredTool[] {
  const readSavedCenter = (id: number) =>
    readBack(
      async () =>
        (await deps.costCenters.findAll({ include_inactive: true, read_only: true })).find(
          (c) => c.id === id,
        ),
      readableCenter,
      'list_cost_centers',
    );

  return [
    // ─── list_cost_centers (N0) ──────────────────────────────────────────
    {
      name: 'list_cost_centers',
      version: '2',
      domain: 'payroll',
      readOnly: true,
      description:
        'Lista cada centro de costo de la tienda con código, nombre, grupo de la nómina y empleados activos. Úsala para «¿qué centros de costo tengo?» o «¿a qué cuenta va la nómina de ventas?». No la uses para ver cuánto costó la nómina en cada uno (get_cost_center_report) ni para crearlos o editarlos (create_cost_center). No tiene requisitos, y en una tienda sin centros muestra los tres de siempre sin guardarlos. Grupos: Administrativo 51, Ventas 52 y Operativo 72. Devuelve por centro código, nombre, grupo, estado y empleados activos, con el total que hay.',
      parameters: {
        type: 'object',
        properties: {
          include_inactive: { type: 'boolean', description: 'Incluir los centros de costo desactivados (por defecto no).' },
          ...pageParameters(50),
        },
      },
      requiredPermissions: [PERM_EMPLOYEES_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const centers = await deps.costCenters.findAll({
          include_inactive: args.include_inactive === true,
          read_only: true,
        });
        const { rows, page } = pageRows(centers, args, 50);
        return {
          cost_centers: rows.map(readableCenter),
          ...page,
          note: LIST_NOTE,
        };
      }),
    },

    // ─── create_cost_center (N1, standard) ───────────────────────────────
    {
      name: 'create_cost_center',
      version: '1',
      domain: 'payroll',
      description:
        'Crea un centro de costo en esta tienda, igual que «Nuevo centro de costo» en Nómina > Configuración. Úsala para «crea un centro de costo de Bodega». No la uses para cambiar uno que ya existe (update_cost_center) ni para asignarlo a un empleado (Nómina > Empleados). Requiere un código corto y un nombre que no se repitan en la tienda. El grupo es administrative (51), sales (52) u operational (72), y por defecto administrative. Pide confirmación, va solo, nunca en un lote, y no se borra: se edita o se desactiva. Devuelve el centro como quedó.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Código corto, único en la tienda (se guarda en mayúsculas).' },
          name: { type: 'string', description: 'Nombre del centro de costo, único en la tienda.' },
          kind: {
            type: 'string',
            enum: [...COST_CENTER_KINDS],
            description: 'administrative 51, sales 52, operational 72 (por defecto administrative).',
          },
        },
        required: ['code', 'name'],
      },
      requiredPermissions: [PERM_SETTINGS_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planCreate(deps, args ?? {}, context);
        if (!plan.ok) return previewError('Crear centro de costo', plan.message);
        return {
          status: 'ok',
          target: `Nuevo centro de costo «${plan.dto.name}»`,
          label: `Crear el centro de costo ${plan.dto.name}`,
          changes: plan.changes,
          message:
            'Queda activo en esta tienda y se puede asignar a los empleados. La nómina de sus empleados se causa en el grupo elegido. Un centro de costo no se borra: se edita o se desactiva.',
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planCreate(deps, args, context);
        if (!plan.ok) return { error: plan.message };
        const saved = await deps.costCenters.create(plan.dto, {
          source: 'ai_agent',
          tool: 'create_cost_center',
        });
        return {
          applied: true,
          action: 'Centro de costo creado',
          cost_center: readableCenter(saved),
          ...(await readSavedCenter(saved.id)),
        };
      }),
    },

    // ─── update_cost_center (N1, standard) ───────────────────────────────
    {
      name: 'update_cost_center',
      version: '1',
      domain: 'payroll',
      description:
        'Edita, desactiva o reactiva un centro de costo de la tienda (Nómina > Configuración). Úsala para «renombra Ventas a Comercial». No la uses para crear uno nuevo (create_cost_center) ni para mover empleados entre centros (Nómina > Empleados). Requiere el código o nombre actual, y para desactivarlo que no tenga empleados activos. Cambia código, nombre, grupo (administrative 51, sales 52, operational 72) o estado, y solo lo que indiques. Muestra el antes y el después, pide confirmación y va solo, nunca en un lote. Devuelve el centro como quedó.',
      parameters: {
        type: 'object',
        properties: {
          cost_center: { type: 'string', description: 'Código o nombre actual del centro de costo.' },
          new_code: { type: 'string', description: 'Código nuevo.' },
          new_name: { type: 'string', description: 'Nombre nuevo.' },
          kind: {
            type: 'string',
            enum: [...COST_CENTER_KINDS],
            description: 'Grupo nuevo: administrative 51, sales 52, operational 72.',
          },
          is_active: { type: 'boolean', description: 'false para desactivarlo, true para reactivarlo.' },
        },
        required: ['cost_center'],
      },
      requiredPermissions: [PERM_SETTINGS_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planUpdate(deps, args ?? {}, context, true);
        if (!plan.ok) return previewError('Editar centro de costo', plan.message);
        return {
          status: 'ok',
          target: `Centro de costo «${plan.center.name}»`,
          label: `Editar el centro de costo ${plan.center.name}`,
          changes: plan.changes,
          message: plan.kindChanged
            ? 'Cambiar el grupo mueve a sus empleados al nuevo grupo: las nóminas que se causen desde ahora van a esa cuenta; los asientos ya causados no cambian.'
            : 'Los asientos ya causados conservan el centro de costo; solo cambia cómo se ve y lo que venga.',
          domain: 'payroll',
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planUpdate(deps, args, context, false);
        if (!plan.ok) return { error: plan.message };
        const saved = await deps.costCenters.update(plan.center.id, plan.dto, {
          source: 'ai_agent',
          tool: 'update_cost_center',
        });
        return {
          applied: true,
          action: 'Centro de costo actualizado',
          cost_center: readableCenter(saved),
          ...(await readSavedCenter(saved.id)),
        };
      }),
    },

    // ─── get_cost_center_report (N0) ─────────────────────────────────────
    {
      name: 'get_cost_center_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Calcula cuánto costó la nómina en cada centro de costo. Úsala para «¿cuánto me cuesta Ventas en nómina?». No la uses para descargar el Excel (export_cost_center_report) ni para ver solo los centros que existen (list_cost_centers). No tiene requisitos, y solo entran nóminas aprobadas, enviadas, aceptadas o pagadas, filtradas por la fecha de fin del período. Devuelve por centro empleados, devengado, deducciones, neto, costos patronales y costo total, con los totales, que coinciden con «Nómina por empleado».',
      parameters: RANGE_PARAMETERS,
      requiredPermissions: [PERM_REPORTS_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const range = readRange(args);
        if (!range.ok) return { error: range.error, next_step: 'Corrige las fechas y vuelve a consultar.' };
        const rows = await deps.payrollReports.getPayrollByCostCenter(range.date_from, range.date_to);
        const totals = costCenterTotals(rows);
        if (!Number(totals.employees)) {
          return {
            report: PAYROLL_COST_CENTER_REPORT.title,
            period: periodLabel(range.date_from, range.date_to),
            empty: true,
            message: 'No hay nóminas aprobadas o pagadas en ese rango.',
          };
        }
        return {
          report: PAYROLL_COST_CENTER_REPORT.title,
          period: periodLabel(range.date_from, range.date_to),
          rows: rows.map(readableRow),
          totals: readableRow(totals),
          note: REPORT_NOTE,
        };
      }),
    },

    // ─── export_cost_center_report (N0, exportación) ─────────────────────
    {
      name: 'export_cost_center_report',
      version: '1',
      domain: 'payroll',
      readOnly: true,
      description:
        'Descarga en Excel el reporte de nómina por centro de costo, sin confirmación. Úsala solo cuando la persona pida descargar o exportar ese reporte. No la uses para responder cifras en el chat (get_cost_center_report) ni para otros reportes de nómina (export_payroll_report). No tiene requisitos, y filtra por la fecha de fin del período. El archivo trae las mismas cifras, una hoja «Filtros» y fila de totales. Devuelve el archivo para mostrar, las filas y los totales.',
      parameters: RANGE_PARAMETERS,
      requiredPermissions: [PERM_REPORTS_READ],
      handler: guard(async (args, context) => {
        const noStore = storeContextError(context);
        if (noStore) return { error: noStore };
        const range = readRange(args);
        if (!range.ok) return { error: range.error, next_step: 'Corrige las fechas y vuelve a consultar.' };
        const file = await deps.payrollReportsExport.exportByCostCenter({
          date_from: range.date_from,
          date_to: range.date_to,
        });
        const key = `vex-exports/stores/${context.store_id}/${randomUUID()}-${file.filename}`;
        await deps.s3.uploadFile(file.buffer, key, XLSX_MIME);
        const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
          downloadName: file.filename,
        });
        return {
          report: PAYROLL_COST_CENTER_REPORT.title,
          format: 'Excel',
          period: periodLabel(range.date_from, range.date_to),
          file_name: file.filename,
          s3_key: key,
          download_url,
          rows: file.row_count ?? null,
          totals: readableRow(file.totals ?? {}),
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },
  ];
}
