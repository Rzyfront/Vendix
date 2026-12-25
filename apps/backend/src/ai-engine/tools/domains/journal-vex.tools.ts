import { randomUUID } from 'node:crypto';
import type {
  RegisteredTool,
  ToolExecutionContext,
} from '../interfaces/tool.interface';
import type { JournalEntriesService } from '../../../domains/store/accounting/journal-entries/journal-entries.service';
import type { AccountingReportsService } from '../../../domains/store/accounting/reports/accounting-reports.service';
import type { S3Service } from '../../../common/services/s3.service';
import {
  ENTRY_STATUS_LABELS,
  ENTRY_TYPE_LABELS,
  SOURCE_DOCUMENT_TYPES,
} from '../../../domains/store/accounting/source-documents/source-document-registry';
import { WITHOUT_SOURCE_LABEL } from '../../../domains/store/accounting/source-documents/source-document-resolver.service';
import { buildReportBuffer } from '../../../common/reports/report-builder';
import type { ReportColumn } from '../../../common/reports/report-column.types';
import { buildReportFilename } from '../../../common/reports/report-response.util';
import { RequestContextService } from '../../../common/context/request-context.service';
import { DEFAULT_STORE_TIMEZONE } from '../../../common/utils/store-timezone.util';
import { toolFailure } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import { givenArg } from '../tool-args.validator';

/**
 * FV2 · TV2 (R1 · RV1.1) — Vex en asientos, trazabilidad y libros auxiliares.
 *
 *  - `trace_journal_entry_origin` (N0): asiento → documento origen con la
 *    trazabilidad de FT1 (`JournalEntriesService.findOne` ya decora el
 *    `source`). No recalcula ni inventa: si no se resuelve, «Sin documento
 *    origen».
 *  - `find_journal_entries_by_source` (N0): documento → sus asientos, con el
 *    mismo panel de FT1 (`findBySource`: venta, costo, pagos, devoluciones y
 *    reversiones).
 *  - `get_subsidiary_ledger` (N0): libro auxiliar por cuenta y/o tercero de
 *    FT2 (`getAuxiliaryLedger`): saldo inicial, movimientos y saldo final.
 *  - `export_journal_entries` / `export_subsidiary_ledger` (N0, exportación):
 *    sin tarjeta ni aviso (R8). XLSX con las columnas RT3, hoja «Filtros» y
 *    totales de la misma fuente que la pantalla. Nunca truncan: si el rango
 *    pasa el tope, se rechaza y se pide acotarlo.
 *
 * Lo que se muestra o exporta va con nombres y números de asiento, nunca ids
 * internos (DT-68).
 */

export interface JournalVexToolDeps {
  journalEntriesService: Pick<
    JournalEntriesService,
    'findAll' | 'findOne' | 'findBySource' | 'searchSourceDocuments'
  >;
  reportsService: Pick<AccountingReportsService, 'getAuxiliaryLedger'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
  /** Zona horaria de la tienda (fallback America/Bogota). */
  storeTimezone: (store_id: number | undefined) => Promise<string>;
}

const PERM_JOURNAL = 'store:accounting:journal_entries:read';
const PERM_REPORTS = 'store:accounting:reports:read';

/** RT3.2: hasta 50.000 líneas se descarga de inmediato; más, se acota. */
export const JOURNAL_EXPORT_LINE_CAP = 50_000;
const EXPORT_PAGE_SIZE = 500;
const LINK_TTL_SECONDS = 900;
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DEFAULT_LEDGER_LINES = 50;
const MAX_LEDGER_LINES = 200;
const MAX_LEDGER_ACCOUNTS = 50;

const DOCUMENT_TYPES = Object.keys(SOURCE_DOCUMENT_TYPES);

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'accounting'));
    }
  };

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
function dateArg(value: unknown, field: string): string | undefined {
  const text = cleanString(value);
  if (!text) return undefined;
  if (!DATE_ONLY.test(text) || Number.isNaN(new Date(text).getTime())) {
    throw new Error(`${field} debe tener el formato AAAA-MM-DD.`);
  }
  return text;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const amount = (value: unknown) => round2(Number(value ?? 0) || 0);

/** Día contable (entry_date se guarda a medianoche UTC del día local). */
const isoDay = (value: unknown): string | null => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

const entryTypeLabel = (value: unknown) =>
  (typeof value === 'string' && ENTRY_TYPE_LABELS[value]) || 'Otro';
const entryStatusLabel = (value: unknown) =>
  (typeof value === 'string' && ENTRY_STATUS_LABELS[value]) || 'Otro';

/** Documento origen tal cual lo resuelve FT1; sin origen → «Sin documento origen». */
function presentSource(source: any) {
  if (!source || source.status === 'without_source') {
    return { display: WITHOUT_SOURCE_LABEL };
  }
  return {
    display: source.display ?? source.label ?? WITHOUT_SOURCE_LABEL,
    ...(source.label ? { document: source.label } : {}),
    ...(source.reference ? { number: source.reference } : {}),
    ...(source.operation ? { operation: source.operation } : {}),
    ...(source.third_party?.name || source.third_party?.tax_id
      ? {
          third_party: [
            source.third_party?.name,
            source.third_party?.tax_id ? `NIT ${source.third_party.tax_id}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
        }
      : {}),
    ...(source.reversal_of_entry_number
      ? { reverses_entry: source.reversal_of_entry_number }
      : {}),
    ...(source.status === 'unavailable'
      ? { note: 'El documento ya no existe o no está disponible.' }
      : {}),
  };
}

/** Columnas RT3 por línea (fecha… tercero, tienda, débito, crédito[, saldo]). */
function lineColumns(withBalance: boolean): ReportColumn[] {
  const columns: ReportColumn[] = [
    { key: 'entry_date', header: 'Fecha', type: 'date-only', width: 12 },
    { key: 'entry_number', header: 'Número de asiento', type: 'text', width: 20 },
    { key: 'entry_type', header: 'Tipo', type: 'text', width: 18 },
    { key: 'status', header: 'Estado', type: 'text', width: 14 },
    { key: 'source_document', header: 'Tipo de documento origen', type: 'text', width: 22 },
    { key: 'source_number', header: 'Número de documento origen', type: 'text', width: 22 },
    { key: 'reference', header: 'Referencia', type: 'text', width: 20 },
    { key: 'account_code', header: 'Código de cuenta', type: 'text', width: 14 },
    { key: 'account_name', header: 'Nombre de cuenta', type: 'text', width: 32 },
    { key: 'third_party_document_type', header: 'Tipo de documento del tercero', type: 'text', width: 14 },
    { key: 'third_party_tax_id', header: 'NIT o documento', type: 'text', width: 16 },
    { key: 'third_party_dv', header: 'DV', type: 'text', width: 6 },
    { key: 'third_party_name', header: 'Tercero', type: 'text', width: 30 },
    { key: 'store_name', header: 'Tienda', type: 'text', width: 22 },
    // FV6 fix1 (P-FV6.2 = A): la columna que FV2 dejó «cuando exista».
    { key: 'cost_center', header: 'Centro de costo', type: 'text', width: 20 },
    { key: 'description', header: 'Descripción', type: 'text', width: 40 },
    { key: 'debit', header: 'Débito', type: 'currency', width: 16 },
    { key: 'credit', header: 'Crédito', type: 'currency', width: 16 },
  ];
  if (withBalance) {
    columns.push({ key: 'balance', header: 'Saldo', type: 'currency', width: 16 });
  }
  return columns;
}

function sourceCells(source: any) {
  if (!source || source.status === 'without_source') {
    return { source_document: WITHOUT_SOURCE_LABEL, source_number: '' };
  }
  return {
    source_document: source.label ?? source.display ?? WITHOUT_SOURCE_LABEL,
    source_number: source.reference ?? '',
  };
}

function thirdPartyCells(line: any) {
  const tax_id: string = line.third_party_tax_id ?? '';
  return {
    third_party_document_type: line.third_party_document_type
      ? String(line.third_party_document_type).toUpperCase()
      : tax_id
        ? 'NIT'
        : '',
    third_party_tax_id: tax_id,
    third_party_dv: line.third_party_dv ?? '',
    third_party_name: line.third_party_name ?? '',
  };
}

function localNow(tz: string): string {
  try {
    return new Intl.DateTimeFormat('es-CO', {
      timeZone: tz,
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

export function createJournalVexTools(
  deps: JournalVexToolDeps,
): RegisteredTool[] {
  /** Asiento por número (como lo nombra la persona) o por id. */
  async function findEntry(args: Record<string, any>): Promise<any | null> {
    const number = cleanString(args.entry_number);
    if (number) {
      const page: any = await deps.journalEntriesService.findAll({
        search: number,
        limit: 20,
        page: 1,
      } as any);
      const match = (page?.data ?? []).find(
        (e: any) =>
          String(e.entry_number ?? '').toUpperCase() === number.toUpperCase(),
      );
      return match ? deps.journalEntriesService.findOne(match.id) : null;
    }
    const id = toPositiveInt(args.entry_id);
    if (!id) {
      throw new Error(
        'Indica el número del asiento (p. ej. AE-2026-000123) tal como lo ve la persona.',
      );
    }
    try {
      return await deps.journalEntriesService.findOne(id);
    } catch {
      return null;
    }
  }

  async function uploadWorkbook(
    buffer: Buffer,
    base: string,
    tz: string,
    context: ToolExecutionContext,
  ) {
    const file_name = buildReportFilename(base, { tz });
    const key = `vex-exports/stores/${context.store_id ?? 0}/${randomUUID()}-${file_name}`;
    await deps.s3.uploadFile(buffer, key, XLSX_MIME);
    const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
      downloadName: file_name,
    });
    return { file_name, s3_key: key, download_url };
  }

  const DELIVERY_NOTE =
    'Muestra el archivo con vex_render_file pasando s3_key y filename, que es el file_name de aquí (nunca download_url: vence en 15 minutos). No describas cifras que no leíste; los totales de arriba son los del archivo.';

  return [
    // ─── trace_journal_entry_origin (N0) ─────────────────────────────
    {
      name: 'trace_journal_entry_origin',
      version: '1',
      domain: 'accounting',
      readOnly: true,
      mergedInto: {
        tool: 'get_journal_entry',
        preset: { view: 'origin' },
        when: (args) =>
          args.view === 'origin' ||
          // Asking for the detail of an entry_id wins over the number next to it.
          (givenArg(args.entry_number) &&
            !(args.view === 'detail' && givenArg(args.entry_id))),
      },
      description:
        'Muestra de qué documento salió un asiento contable. Úsala para «¿de dónde salió el asiento AE-2026-000123?» o «¿qué venta generó este asiento?». No la uses para ver todos los asientos de un documento (find_journal_entries_by_source) ni para listar los últimos asientos (get_recent_journal_entries). Requiere el número del asiento tal como lo ve la persona. Devuelve el asiento y su origen (documento, operación, tercero y qué asiento revierte); si no tiene documento responde «Sin documento origen»: nunca lo deduzcas por tu cuenta.',
      parameters: {
        type: 'object',
        properties: {
          entry_number: {
            type: 'string',
            description: 'Número del asiento (p. ej. "AE-2026-000123").',
          },
          entry_id: {
            type: 'number',
            description:
              'Número interno del asiento; solo si no tienes entry_number. Nunca se lo muestres a la persona.',
          },
        },
      },
      requiredPermissions: [PERM_JOURNAL],
      handler: guard(async (args) => {
        const entry = await findEntry(args);
        if (!entry) {
          return {
            error: cleanString(args.entry_number)
              ? `No encontré el asiento ${cleanString(args.entry_number)} en esta tienda.`
              : 'No encontré ese asiento en esta tienda.',
            next_step:
              'Búscalo con get_recent_journal_entries y repite con su número exacto.',
          };
        }
        return {
          entry: {
            number: entry.entry_number,
            date: isoDay(entry.entry_date),
            type: entry.entry_type_label ?? entryTypeLabel(entry.entry_type),
            status: entry.status_label ?? entryStatusLabel(entry.status),
            description: entry.description ?? null,
            period: entry.fiscal_period?.name ?? null,
            total_debit: amount(entry.total_debit),
            total_credit: amount(entry.total_credit),
          },
          origin: presentSource(entry.source),
          next_step:
            'Presenta el origen tal cual. Para ver todos los asientos del mismo documento usa find_journal_entries_by_source.',
        };
      }),
    },

    // ─── find_journal_entries_by_source (N0) ─────────────────────────
    {
      name: 'find_journal_entries_by_source',
      version: '1',
      domain: 'accounting',
      readOnly: true,
      description:
        'Muestra los asientos que generó un documento (venta, costo, pagos, devoluciones y sus reversiones). Úsala para «¿qué asientos dejó la factura FE-1045?» o «muéstrame la contabilidad de la orden ORD-0001». No la uses para los últimos asientos en general (get_recent_journal_entries) ni para el movimiento de una cuenta (get_subsidiary_ledger). Requiere el tipo y el número del documento. Devuelve los asientos (50 por defecto, máximo 100) y los totales del documento; si coinciden varios documentos, las opciones para preguntar cuál. Ejemplo: document_type="invoice", document_number="FE-1045".',
      parameters: {
        type: 'object',
        properties: {
          document_type: {
            type: 'string',
            enum: DOCUMENT_TYPES,
            description:
              'Tipo de documento: invoice (factura), order (orden), payment (pago), expense (gasto), purchase_order (compra), payroll_run (nómina), payroll_settlement (liquidación), refund (devolución), return_order (orden de devolución), fixed_asset (activo fijo), inventory_adjustment (ajuste de inventario).',
          },
          document_number: {
            type: 'string',
            description: 'Número del documento (p. ej. "FE-1045").',
          },
          ...pageParameters(50),
        },
        required: ['document_type', 'document_number'],
      },
      requiredPermissions: [PERM_JOURNAL],
      handler: guard(async (args) => {
        const document_type = cleanString(args.document_type);
        const number = cleanString(args.document_number);
        if (!document_type || !DOCUMENT_TYPES.includes(document_type)) {
          return {
            error: 'Tipo de documento no reconocido.',
            next_step: 'Usa uno de los valores de la lista de document_type.',
          };
        }
        if (!number) {
          return {
            error: 'Falta el número del documento.',
            next_step: 'Pregúntale el número a la persona.',
          };
        }
        const type_label = SOURCE_DOCUMENT_TYPES[document_type as keyof typeof SOURCE_DOCUMENT_TYPES].label;
        const found: any[] = await deps.journalEntriesService.searchSourceDocuments({
          document_type,
          search: number,
          limit: 10,
          reference_only: true,
        } as any);
        const exact = found.filter(
          (d) => String(d.reference ?? '').toUpperCase() === number.toUpperCase(),
        );
        const candidates = exact.length ? exact : found;
        if (candidates.length === 0) {
          return {
            error: `No encontré ${type_label.toLowerCase()} con el número ${number} en esta tienda.`,
            next_step: 'Confirma el número con la persona.',
          };
        }
        if (candidates.length > 1) {
          return {
            ambiguous: true,
            message: `Hay varios documentos de tipo ${type_label.toLowerCase()} que coinciden con «${number}». Pregúntale a la persona cuál es.`,
            options: candidates.map((d) => ({
              document: d.display,
              date: isoDay(d.document_date),
            })),
          };
        }
        const document = candidates[0];
        const result: any = await deps.journalEntriesService.findBySource({
          document_type,
          document_id: document.document_id,
        } as any);
        const entries = (result?.entries ?? []).map((e: any) => ({
          number: e.entry_number,
          date: isoDay(e.entry_date),
          type: e.entry_type_label ?? entryTypeLabel(e.entry_type),
          status: e.status_label ?? entryStatusLabel(e.status),
          ...(e.source?.operation ? { operation: e.source.operation } : {}),
          ...(e.source?.reversal_of_entry_number
            ? { reverses_entry: e.source.reversal_of_entry_number }
            : {}),
          description: e.description ?? null,
          total_debit: amount(e.total_debit),
          total_credit: amount(e.total_credit),
        }));
        const paged = pageRows<(typeof entries)[number]>(entries, args, 50);
        return {
          document: result?.document?.display ?? document.display,
          entries: paged.rows,
          ...paged.page,
          totals: {
            count: result?.totals?.count ?? entries.length,
            total_debit: amount(result?.totals?.total_debit),
            total_credit: amount(result?.totals?.total_credit),
          },
          next_step: entries.length
            ? 'Presenta los asientos y totales tal cual, sin recalcularlos.'
            : 'El documento existe pero no tiene asientos contables: díselo a la persona.',
        };
      }),
    },

    // ─── get_subsidiary_ledger (N0) ──────────────────────────────────
    {
      name: 'get_subsidiary_ledger',
      version: '1',
      domain: 'accounting',
      readOnly: true,
      description:
        'Muestra el libro auxiliar por cuenta (con sus subcuentas), tercero o centro de costo, igual que la pantalla «Libro auxiliar». Úsala para «¿qué movimientos tiene la cuenta 1305?» o «muéstrame el auxiliar del NIT 900123456»; con view=balances, para «¿cuánto tengo en bancos?» o «¿quién me debe en la 1305?». No la uses para saldos de todas las cuentas (get_trial_balance), para descargarlo en Excel (export_subsidiary_ledger) ni para los asientos de un documento (find_journal_entries_by_source). Requiere al menos la cuenta (búscala con find_puc_account), el tercero o el centro de costo. Devuelve saldo inicial, movimientos con su documento y saldo final; con balances, el total, el saldo de cada subcuenta directa y sus movimientos recientes con tercero. Los saldos se presentan tal cual, sin recalcularlos.',
      parameters: {
        type: 'object',
        properties: {
          account_code: {
            type: 'string',
            description: 'Código PUC (p. ej. "1305"); incluye sus subcuentas.',
          },
          third_party: {
            type: 'string',
            description: 'NIT (sin puntos ni DV) o nombre exacto del tercero.',
          },
          cost_center: {
            type: 'string',
            description: 'Código del centro de costo de la tienda (p. ej. "VEN"; los ves con list_cost_centers).',
          },
          date_from: { type: 'string', description: 'Desde, AAAA-MM-DD.' },
          date_to: { type: 'string', description: 'Hasta, AAAA-MM-DD.' },
          max_lines: {
            type: 'number',
            description: `Movimientos a mostrar. En el chat de Vendix: por defecto ${DEFAULT_LEDGER_LINES}, máximo ${MAX_LEDGER_LINES}; una conexión externa los trae todos si no lo envía. Los saldos siempre son los del rango completo.`,
          },
          view: {
            type: 'string',
            enum: ['lines', 'balances'],
            description:
              'lines (por defecto): libro auxiliar. balances: saldo de una cuenta y sus subcuentas; exige account_code y no usa tercero ni centro de costo.',
          },
          max_movements: {
            type: 'number',
            description:
              'Con balances: movimientos recientes a traer (por defecto 15, máximo 50).',
          },
        },
      },
      requiredPermissions: [PERM_REPORTS],
      handler: guard(async (args) => {
        const query = {
          account_code: cleanString(args.account_code),
          third_party: cleanString(args.third_party),
          cost_center: cleanString(args.cost_center)?.toUpperCase(),
          date_from: dateArg(args.date_from, 'date_from'),
          date_to: dateArg(args.date_to, 'date_to'),
        };
        if (!query.account_code && !query.third_party && !query.cost_center) {
          return {
            error: 'Elige una cuenta, un tercero o un centro de costo para ver el libro auxiliar.',
            next_step: 'Pregúntale a la persona cuál quiere ver.',
          };
        }
        // Una IA externa sigue la lista por páginas: aquí no se le corta nada.
        const external =
          RequestContextService.getContext()?.external_ai === true;
        const max = external
          ? (toPositiveInt(args.max_lines) ?? Number.MAX_SAFE_INTEGER)
          : Math.min(
              toPositiveInt(args.max_lines) ?? DEFAULT_LEDGER_LINES,
              MAX_LEDGER_LINES,
            );
        const max_accounts = external
          ? Number.MAX_SAFE_INTEGER
          : MAX_LEDGER_ACCOUNTS;
        const ledger: any = await deps.reportsService.getAuxiliaryLedger(
          query as any,
        );
        let budget = max;
        let total_lines = 0;
        const all_accounts: any[] = ledger.accounts ?? [];
        for (const section of all_accounts) total_lines += section.lines.length;
        const accounts = all_accounts.slice(0, max_accounts).map((section: any) => {
          const shown = section.lines.slice(0, Math.max(budget, 0));
          budget -= shown.length;
          return {
            account: `${section.account_code} ${section.account_name}`,
            nature: section.nature_label,
            opening_balance: section.opening_balance,
            total_debit: section.total_debit,
            total_credit: section.total_credit,
            closing_balance: section.closing_balance,
            movements: shown.map((line: any) => ({
              date: isoDay(line.entry_date),
              entry_number: line.entry_number,
              origin: presentSource(line.source).display,
              third_party: line.third_party_display ?? null,
              store: line.store_name ?? null,
              cost_center: line.cost_center_name ?? null,
              description: line.line_description ?? line.entry_description ?? null,
              debit: line.debit_amount,
              credit: line.credit_amount,
              balance: line.running_balance,
            })),
          };
        });
        const shown_lines = max - Math.max(budget, 0);
        return {
          account: ledger.account
            ? `${ledger.account.code} ${ledger.account.name}`
            : null,
          third_party: ledger.third_party?.display ?? null,
          cost_center: ledger.cost_center?.name ?? null,
          date_from: ledger.date_from,
          date_to: ledger.date_to,
          accounts,
          ...(all_accounts.length > max_accounts
            ? {
                accounts_total: all_accounts.length,
                has_more: true,
                aviso: `Se muestran ${MAX_LEDGER_ACCOUNTS} de ${all_accounts.length} cuentas; los totales son de todas. El detalle completo sale con export_subsidiary_ledger.`,
              }
            : {}),
          totals: ledger.totals,
          ...(ledger.privacy_note ? { privacy_note: ledger.privacy_note } : {}),
          // Con una IA externa, cuántos viajan lo dice cada página.
          ...(external && total_lines <= shown_lines
            ? {}
            : { movements_shown: Math.min(shown_lines, total_lines) }),
          movements_total: total_lines,
          ...(ledger.lines_truncated
            ? {
                movements_limit_note: `El rango tiene más de ${Number(ledger.line_limit).toLocaleString('es-CO')} movimientos: el conteo de movimientos está topado, los saldos son los del rango completo. Para el detalle, acota las fechas.`,
              }
            : {}),
          next_step:
            total_lines > shown_lines
              ? `Mostré ${Math.min(shown_lines, total_lines)} de ${total_lines} movimientos; los saldos son los del rango completo. ${external ? 'Para verlos todos, repite sin max_lines.' : 'Ofrece export_subsidiary_ledger para el detalle.'}`
              : 'Presenta saldos y movimientos tal cual, sin recalcularlos.',
        };
      }),
    },

    // ─── export_journal_entries (N0, exportación) ────────────────────
    {
      name: 'export_journal_entries',
      version: '1',
      domain: 'accounting',
      readOnly: true,
      description:
        'Genera un Excel de asientos, una fila por línea, con los filtros de la pantalla «Asientos». Úsala solo cuando la persona pide descargar o exportar, como «expórtame los asientos de marzo»; no pide confirmación. No la uses para consultar en el chat (get_recent_journal_entries) ni para el libro auxiliar con saldos (export_subsidiary_ledger). Requiere que haya asientos y que el rango no pase del tope de líneas: nunca entrega un archivo recortado. Devuelve el archivo (fecha, asiento, tipo, estado, documento origen, cuenta, tercero, tienda, descripción, débito, crédito y hoja «Filtros»), cuántos asientos trae y sus totales.',
      parameters: {
        type: 'object',
        properties: {
          date_from: { type: 'string', description: 'Desde, AAAA-MM-DD.' },
          date_to: { type: 'string', description: 'Hasta, AAAA-MM-DD.' },
          status: {
            type: 'string',
            enum: ['draft', 'posted', 'voided'],
            description: 'Estado: borrador, contabilizado o anulado.',
          },
          entry_type: {
            type: 'string',
            enum: Object.keys(ENTRY_TYPE_LABELS),
            description: 'Tipo de asiento.',
          },
          account_code: {
            type: 'string',
            description: 'Código PUC; incluye subcuentas.',
          },
          third_party: {
            type: 'string',
            description: 'NIT (sin puntos ni DV) o nombre exacto del tercero.',
          },
          cost_center: {
            type: 'string',
            description: 'Código del centro de costo de la tienda (p. ej. "VEN"; los ves con list_cost_centers).',
          },
          source_document_type: {
            type: 'string',
            enum: DOCUMENT_TYPES,
            description: 'Tipo de documento origen.',
          },
          source_document_number: {
            type: 'string',
            description: 'Número del documento origen (p. ej. FE-1045).',
          },
          source_status: {
            type: 'string',
            enum: ['without_source', 'manual'],
            description:
              'without_source = solo «Sin documento origen»; manual = solo manuales.',
          },
        },
      },
      requiredPermissions: [PERM_JOURNAL],
      handler: guard(async (args, context) => {
        const filters: Record<string, any> = {
          date_from: dateArg(args.date_from, 'date_from'),
          date_to: dateArg(args.date_to, 'date_to'),
          status: cleanString(args.status),
          entry_type: cleanString(args.entry_type),
          account_code: cleanString(args.account_code),
          third_party: cleanString(args.third_party),
          cost_center: cleanString(args.cost_center)?.toUpperCase(),
          source_document_type: cleanString(args.source_document_type),
          source_document_number: cleanString(args.source_document_number),
          source_status: cleanString(args.source_status),
        };
        for (const key of Object.keys(filters)) {
          if (filters[key] === undefined) delete filters[key];
        }
        const invalid = invalidEnumFilter(filters);
        if (invalid) {
          return {
            error: invalid,
            next_step: 'Revisa los valores que admite ese filtro y vuelve a pedir el archivo.',
          };
        }

        const rows: Record<string, unknown>[] = [];
        let entries_count = 0;
        let screen_debit = 0;
        let screen_credit = 0;
        let screen_total: number | null = null;
        const collected: any[] = [];
        let line_count = 0;
        // Pagina por id (único y estable): ordenar por fecha con OFFSET puede
        // repetir u omitir asientos del mismo día entre páginas.
        for (let page = 1; ; page++) {
          const result: any = await deps.journalEntriesService.findAll({
            ...filters,
            page,
            limit: EXPORT_PAGE_SIZE,
            sort_by: 'id',
            sort_order: 'asc',
          } as any);
          const data: any[] = result?.data ?? [];
          screen_total ??= Number(result?.meta?.total ?? 0);
          for (const entry of data) {
            collected.push(entry);
            line_count += entry.accounting_entry_lines?.length ?? 0;
          }
          if (line_count > JOURNAL_EXPORT_LINE_CAP) {
            return {
              error: `El rango tiene más de ${JOURNAL_EXPORT_LINE_CAP.toLocaleString('es-CO')} líneas de asiento; desde Vex no se exporta un archivo recortado.`,
              next_step:
                'Pídele a la persona un rango de fechas más corto (por ejemplo, un mes) o más filtros, y vuelve a exportar.',
            };
          }
          const total_pages = Number(result?.meta?.total_pages ?? 0);
          if (data.length === 0 || page >= total_pages) break;
        }
        if (screen_total != null && collected.length !== screen_total) {
          return {
            error:
              'Los asientos cambiaron mientras se generaba el archivo; no se entrega un archivo que no cuadre con la pantalla.',
            next_step: 'Vuelve a exportar en un momento.',
          };
        }
        // Orden de lectura: fecha y número de asiento.
        collected.sort(
          (a, b) =>
            new Date(a.entry_date).getTime() - new Date(b.entry_date).getTime() ||
            String(a.entry_number).localeCompare(String(b.entry_number)),
        );
        for (const entry of collected) {
          entries_count++;
          screen_debit += Number(entry.total_debit ?? 0);
          screen_credit += Number(entry.total_credit ?? 0);
          for (const line of entry.accounting_entry_lines ?? []) {
            rows.push({
              entry_date: entry.entry_date,
              entry_number: entry.entry_number,
              entry_type: entry.entry_type_label ?? entryTypeLabel(entry.entry_type),
              status: entry.status_label ?? entryStatusLabel(entry.status),
              ...sourceCells(entry.source),
              reference: entry.source_reference ?? '',
              account_code: line.account?.code ?? '',
              account_name: line.account?.name ?? '',
              ...thirdPartyCells(line),
              store_name: line.store_name ?? entry.store?.name ?? '',
              cost_center: line.cost_center?.name ?? '',
              description: line.description ?? entry.description ?? '',
              debit: amount(line.debit_amount),
              credit: amount(line.credit_amount),
            });
          }
        }

        if (entries_count === 0) {
          return {
            error: 'No hay asientos con esos filtros.',
            next_step: 'Díselo a la persona y ofrécele otro rango o filtro.',
          };
        }

        const total_debit = round2(screen_debit);
        const total_credit = round2(screen_credit);
        const tz = await deps
          .storeTimezone(context.store_id)
          .catch(() => DEFAULT_STORE_TIMEZONE);
        const filter_rows = journalFilterRows(filters);
        const buffer = await buildReportBuffer({
          sheets: [
            {
              name: 'Filtros',
              tz,
              columns: [
                { key: 'filter', header: 'Filtro', type: 'text', width: 30 },
                { key: 'value', header: 'Valor', type: 'text', width: 70 },
              ],
              rows: [
                { filter: 'Reporte', value: 'Asientos contables (una fila por línea)' },
                ...filter_rows,
                { filter: 'Asientos', value: String(entries_count) },
                { filter: 'Líneas', value: String(rows.length) },
                { filter: 'Generado', value: `${localNow(tz)} (${tz})` },
                { filter: 'Origen', value: 'Exportado desde Vex' },
              ],
            },
            {
              name: 'Asientos',
              tz,
              columns: lineColumns(false),
              rows,
              totals: {
                entry_number: 'Totales',
                debit: total_debit,
                credit: total_credit,
              },
            },
          ],
        });
        const file = await uploadWorkbook(buffer, 'asientos_contables', tz, context);
        return {
          report: 'Asientos contables',
          ...file,
          entries: entries_count,
          lines: rows.length,
          totals: { total_debit, total_credit },
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },

    // ─── export_subsidiary_ledger (N0, exportación) ──────────────────
    {
      name: 'export_subsidiary_ledger',
      version: '1',
      domain: 'accounting',
      readOnly: true,
      description:
        'Genera un Excel del libro auxiliar, igual que la pantalla «Libro auxiliar». Úsala solo cuando la persona pide descargar o exportar, como «bájame el auxiliar de clientes»; no pide confirmación. No la uses para verlo en el chat (get_subsidiary_ledger) ni para exportar asientos (export_journal_entries). Requiere la cuenta, el tercero o el centro de costo, y que el rango no pase del tope de movimientos: nunca entrega un archivo recortado. Devuelve el archivo con saldo inicial, cada movimiento con su documento y tercero y saldo final por cuenta, hojas «Resumen» y «Filtros», y los totales.',
      parameters: {
        type: 'object',
        properties: {
          account_code: {
            type: 'string',
            description: 'Código PUC (p. ej. "1305"); incluye sus subcuentas.',
          },
          third_party: {
            type: 'string',
            description: 'NIT (sin puntos ni DV) o nombre exacto del tercero.',
          },
          cost_center: {
            type: 'string',
            description: 'Código del centro de costo de la tienda (p. ej. "VEN"; los ves con list_cost_centers).',
          },
          date_from: { type: 'string', description: 'Desde, AAAA-MM-DD.' },
          date_to: { type: 'string', description: 'Hasta, AAAA-MM-DD.' },
        },
      },
      requiredPermissions: [PERM_REPORTS],
      handler: guard(async (args, context) => {
        const query = {
          account_code: cleanString(args.account_code),
          third_party: cleanString(args.third_party),
          cost_center: cleanString(args.cost_center)?.toUpperCase(),
          date_from: dateArg(args.date_from, 'date_from'),
          date_to: dateArg(args.date_to, 'date_to'),
        };
        if (!query.account_code && !query.third_party && !query.cost_center) {
          return {
            error: 'Elige una cuenta, un tercero o un centro de costo para exportar el libro auxiliar.',
            next_step: 'Pregúntale a la persona cuál quiere exportar.',
          };
        }
        const ledger: any = await deps.reportsService.getAuxiliaryLedger(
          query as any,
        );
        if (ledger.lines_truncated) {
          return {
            error: `El libro auxiliar de ese rango pasa de ${Number(ledger.line_limit).toLocaleString('es-CO')} movimientos; desde Vex no se exporta un archivo recortado.`,
            next_step:
              'Pídele a la persona un rango de fechas más corto o una subcuenta más específica, y vuelve a exportar.',
          };
        }
        const sections: any[] = ledger.accounts ?? [];
        if (sections.length === 0) {
          return {
            error: 'No hay saldos ni movimientos para esa cuenta o tercero en el rango.',
            next_step: 'Díselo a la persona y ofrécele otro rango.',
          };
        }

        const rows: Record<string, unknown>[] = [];
        for (const section of sections) {
          const account = {
            account_code: section.account_code,
            account_name: section.account_name,
          };
          rows.push({
            ...account,
            description: 'Saldo inicial',
            balance: section.opening_balance,
          });
          for (const line of section.lines ?? []) {
            rows.push({
              entry_date: line.entry_date,
              entry_number: line.entry_number,
              entry_type: line.entry_type_label ?? '',
              status: line.status_label ?? '',
              ...sourceCells(line.source),
              reference: line.source_reference ?? '',
              ...account,
              ...thirdPartyCells(line),
              store_name: line.store_name ?? '',
              cost_center: line.cost_center_name ?? '',
              description: line.line_description ?? line.entry_description ?? '',
              debit: amount(line.debit_amount),
              credit: amount(line.credit_amount),
              balance: line.running_balance,
            });
          }
          rows.push({
            ...account,
            description: 'Saldo final',
            balance: section.closing_balance,
          });
        }

        const totals = ledger.totals;
        const tz = await deps
          .storeTimezone(context.store_id)
          .catch(() => DEFAULT_STORE_TIMEZONE);
        const buffer = await buildReportBuffer({
          sheets: [
            {
              name: 'Filtros',
              tz,
              columns: [
                { key: 'filter', header: 'Filtro', type: 'text', width: 30 },
                { key: 'value', header: 'Valor', type: 'text', width: 70 },
              ],
              rows: [
                { filter: 'Reporte', value: 'Libro auxiliar' },
                {
                  filter: 'Cuenta',
                  value: ledger.account
                    ? `${ledger.account.code} ${ledger.account.name} (con subcuentas)`
                    : 'Todas',
                },
                { filter: 'Tercero', value: ledger.third_party?.display ?? 'Todos' },
                { filter: 'Centro de costo', value: ledger.cost_center?.name ?? 'Todos' },
                { filter: 'Desde', value: ledger.date_from ?? 'Sin límite' },
                { filter: 'Hasta', value: ledger.date_to ?? 'Sin límite' },
                { filter: 'Generado', value: `${localNow(tz)} (${tz})` },
                { filter: 'Origen', value: 'Exportado desde Vex' },
              ],
            },
            {
              name: 'Resumen',
              tz,
              columns: [
                { key: 'account_code', header: 'Código de cuenta', type: 'text', width: 14 },
                { key: 'account_name', header: 'Nombre de cuenta', type: 'text', width: 32 },
                { key: 'nature', header: 'Naturaleza', type: 'text', width: 12 },
                { key: 'opening_balance', header: 'Saldo inicial', type: 'currency', width: 16 },
                { key: 'total_debit', header: 'Débitos', type: 'currency', width: 16 },
                { key: 'total_credit', header: 'Créditos', type: 'currency', width: 16 },
                { key: 'closing_balance', header: 'Saldo final', type: 'currency', width: 16 },
              ],
              rows: sections.map((s) => ({
                account_code: s.account_code,
                account_name: s.account_name,
                nature: s.nature_label,
                opening_balance: s.opening_balance,
                total_debit: s.total_debit,
                total_credit: s.total_credit,
                closing_balance: s.closing_balance,
              })),
              totals: {
                account_code: 'Totales',
                opening_balance: totals.opening_balance,
                total_debit: totals.total_debit,
                total_credit: totals.total_credit,
                closing_balance: totals.closing_balance,
              },
            },
            {
              name: 'Libro auxiliar',
              tz,
              columns: lineColumns(true),
              rows,
              totals: {
                entry_number: 'Totales',
                debit: totals.total_debit,
                credit: totals.total_credit,
                balance: totals.closing_balance,
              },
            },
          ],
        });
        const file = await uploadWorkbook(buffer, 'libro_auxiliar', tz, context);
        return {
          report: 'Libro auxiliar',
          ...file,
          accounts: sections.length,
          movements: sections.reduce((n, s) => n + (s.lines?.length ?? 0), 0),
          totals,
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },
  ];
}

const ENUM_FILTERS: Record<string, { values: string[]; label: string }> = {
  status: { values: Object.keys(ENTRY_STATUS_LABELS), label: 'Estado' },
  entry_type: { values: Object.keys(ENTRY_TYPE_LABELS), label: 'Tipo de asiento' },
  source_document_type: { values: DOCUMENT_TYPES, label: 'Tipo de documento origen' },
  source_status: { values: ['without_source', 'manual'], label: 'Origen' },
};

/** El servicio se llama sin el ValidationPipe: los enums se validan aquí. */
function invalidEnumFilter(filters: Record<string, any>): string | null {
  for (const [key, rule] of Object.entries(ENUM_FILTERS)) {
    if (filters[key] !== undefined && !rule.values.includes(filters[key])) {
      return `${rule.label} no reconocido: usa uno de los valores de la lista.`;
    }
  }
  return null;
}

const STATUS_FILTER_LABELS: Record<string, string> = {
  without_source: 'Solo «Sin documento origen»',
  manual: 'Solo manuales',
};

/** Filtros aplicados, con nombres (nunca códigos ni ids). */
function journalFilterRows(filters: Record<string, any>) {
  const rows: Array<{ filter: string; value: string }> = [
    { filter: 'Desde', value: filters.date_from ?? 'Sin límite' },
    { filter: 'Hasta', value: filters.date_to ?? 'Sin límite' },
    { filter: 'Estado', value: filters.status ? entryStatusLabel(filters.status) : 'Todos' },
    { filter: 'Tipo', value: filters.entry_type ? entryTypeLabel(filters.entry_type) : 'Todos' },
  ];
  if (filters.account_code) {
    rows.push({ filter: 'Cuenta', value: `${filters.account_code} (con subcuentas)` });
  }
  if (filters.third_party) rows.push({ filter: 'Tercero', value: filters.third_party });
  if (filters.cost_center) rows.push({ filter: 'Centro de costo', value: filters.cost_center });
  if (filters.source_document_type) {
    rows.push({
      filter: 'Tipo de documento origen',
      value:
        SOURCE_DOCUMENT_TYPES[filters.source_document_type as keyof typeof SOURCE_DOCUMENT_TYPES]
          ?.label ?? filters.source_document_type,
    });
  }
  if (filters.source_document_number) {
    rows.push({ filter: 'Número de documento origen', value: filters.source_document_number });
  }
  if (filters.source_status) {
    rows.push({
      filter: 'Origen',
      value: STATUS_FILTER_LABELS[filters.source_status] ?? filters.source_status,
    });
  }
  return rows;
}
