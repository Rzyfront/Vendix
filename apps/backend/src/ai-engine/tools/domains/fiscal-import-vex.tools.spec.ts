import { createHash } from 'crypto';
import * as XLSX from 'xlsx';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditService } from '../../../common/audit/audit.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VexFiscalAuditService } from '../../../domains/store/vex/services/vex-fiscal-audit.service';
import { AI_FISCAL_WRITE_APPLIED } from '../../../domains/store/vex/services/vex-fiscal-audit.labels';
import { JournalEntriesService } from '../../../domains/store/accounting/journal-entries/journal-entries.service';
import { BulkColumnMapperService } from '../../../domains/store/bulk-import/services/bulk-column-mapper.service';
import { BulkImportSessionService } from '../../../domains/store/bulk-import/services/bulk-import-session.service';
import {
  BulkImportService,
  chatImportCapMessage,
} from '../../../domains/store/bulk-import/services/bulk-import.service';
import { JournalEntriesBulkImportHandler } from '../../../domains/store/bulk-import/handlers/journal-entries-bulk-import.handler';
import { useImportScope } from '../../../domains/store/imports/contracts/testing/import-scope.testing';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { IMPORT_ROUTING_RULE } from '../../ai-agent.service';
import { AIToolRegistry } from '../ai-tool-registry';
import { FISCAL_WRITE_APPLIED_EVENT } from '../fiscal-write-applied.event';
import { createFiscalImportVexTools } from './fiscal-import-vex.tools';

/**
 * FV8 · TV8 (R6, R11 · RV0.8, RV1.1) — importación general fiscal desde Vex.
 * Efectos reales: importador existente (`BulkImportService` con su sesión en
 * Redis y su tope de 500 filas), manejador de asientos real y
 * `JournalEntriesService.importEntries` real sobre una base en memoria con
 * transacciones de verdad (todo o nada), a través del registro real:
 *  - preparar no escribe (hash de las tablas igual antes y después);
 *  - 501 filas → rechazo claro y nada preparado;
 *  - aplicar pide vista previa con la revisión de cuadre y confirmación, y
 *    deja exactamente lo revisado; con errores o sin cuadre no escribe nada;
 *  - sin permiso → 403 (AI_AGENT_004) y nada corre;
 *  - u5-14: con el Importador abierto a Vex, aplicar responde el enlace y no
 *    escribe nada; preparar sigue de solo lectura y entrega el enlace.
 */

const PERM = 'store:accounting:journal_entries:create';
const ENTITY = 7;

function createMockRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, ...args: any[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
    eval: jest.fn(async (script: string, _n: number, key: string, token: string) => {
      if (store.get(key) !== token) return 0;
      if (script.includes("'del'")) store.delete(key);
      return 1;
    }),
  };
}

type Tables = Record<string, any[]>;

function matches(row: any, where: Record<string, any> = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(value);
      if ('startsWith' in cond) return String(value ?? '').startsWith(cond.startsWith);
      if ('lte' in cond || 'gte' in cond) {
        const v = new Date(value).getTime();
        return (
          (cond.lte === undefined || v <= new Date(cond.lte).getTime()) &&
          (cond.gte === undefined || v >= new Date(cond.gte).getTime())
        );
      }
    }
    return value === cond;
  });
}

/**
 * In-memory accounting DB. `$transaction` works on a copy and commits it only
 * when the callback resolves, so a failure inside leaves the tables as they
 * were — the same guarantee PostgreSQL gives the real service.
 */
function createAccountingDb(seed: Tables) {
  const db = { tables: structuredClone(seed) as Tables, writes: [] as string[] };
  let nextId = 5000;
  const failOn: { model?: string; call?: number } = {};
  const calls: Record<string, number> = {};

  const models = (tables: Tables, record: boolean): any =>
    new Proxy(
      {},
      {
        get: (_t, name: string) => ({
          findMany: async ({ where }: any = {}) =>
            (tables[name] ?? []).filter((r) => matches(r, where)),
          findFirst: async ({ where, orderBy }: any = {}) => {
            let rows = (tables[name] ?? []).filter((r) => matches(r, where));
            if (orderBy?.entry_number === 'desc') {
              rows = [...rows].sort((a, b) => b.entry_number.localeCompare(a.entry_number));
            }
            return rows[0] ?? null;
          },
          create: async ({ data }: any) => {
            const row = { id: nextId++, ...data };
            (tables[name] ??= []).push(row);
            if (record) db.writes.push(`${name}.create`);
            return row;
          },
          createMany: async ({ data }: any) => {
            calls[name] = (calls[name] ?? 0) + 1;
            if (failOn.model === name && failOn.call === calls[name]) {
              throw new Error('fallo simulado de la base');
            }
            for (const row of data) (tables[name] ??= []).push({ id: nextId++, ...row });
            if (record) db.writes.push(`${name}.createMany`);
            return { count: data.length };
          },
        }),
      },
    );

  const client: any = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === 'withoutScope') return () => client;
        if (prop === '$transaction') {
          return async (fn: (tx: any) => Promise<any>) => {
            const staged = structuredClone(db.tables);
            const out = await fn(models(staged, false));
            db.tables = staged;
            db.writes.push('$transaction.commit');
            return out;
          };
        }
        return models(db.tables, true)[prop];
      },
    },
  );
  return { db, client, failOn };
}

const account = (id: number, code: string, name: string, accepts = true) => ({
  id,
  code,
  name,
  accounting_entity_id: ENTITY,
  accepts_entries: accepts,
  is_active: true,
});

const SEED: Tables = {
  chart_of_accounts: [
    account(1, '1105', 'Caja', false),
    account(2, '110505', 'Caja general'),
    account(3, '111005', 'Bancos nacionales'),
    account(4, '130505', 'Clientes nacionales'),
    account(5, '220505', 'Proveedores nacionales'),
    account(6, '240805', 'IVA generado'),
    account(7, '310505', 'Capital suscrito y pagado'),
    account(8, '413595', 'Venta de otros productos'),
    account(9, '512010', 'Arrendamientos'),
  ],
  fiscal_periods: [
    {
      id: 3,
      name: 'Enero 2026',
      accounting_entity_id: ENTITY,
      status: 'open',
      start_date: new Date('2026-01-01T00:00:00.000Z'),
      end_date: new Date('2026-01-31T00:00:00.000Z'),
    },
    {
      id: 4,
      name: 'Diciembre 2025',
      accounting_entity_id: ENTITY,
      status: 'closed',
      start_date: new Date('2025-12-01T00:00:00.000Z'),
      end_date: new Date('2025-12-31T00:00:00.000Z'),
    },
  ],
  accounting_entries: [],
  accounting_entry_lines: [],
};

const hashTables = (tables: Tables) =>
  createHash('sha256').update(JSON.stringify(tables)).digest('hex');

function buildXlsx(rows: Array<Record<string, unknown>>): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Asientos');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const line = (
  asiento: string,
  cuenta: string,
  debito: number | string,
  credito: number | string,
  fecha = '2026-01-31',
  extra: Record<string, unknown> = {},
) => ({
  'Número de asiento': asiento,
  Fecha: fecha,
  'Descripción del asiento': `Asiento ${asiento}`,
  'Código de cuenta': cuenta,
  'Débito': debito,
  'Crédito': credito,
  ...extra,
});

const GOOD_FILE = [
  line('A-001', '110505', '1.190.000', '', '2026-01-31', { 'NIT o documento': '', Tercero: '' }),
  line('A-001', '413595', '', 1000000, '2026-01-31', {
    'Tipo de documento del tercero': 'NIT',
    'NIT o documento': '900.123.456',
    DV: '7',
    Tercero: 'Cliente Ejemplo S.A.S.',
  }),
  line('A-001', '240805', '', 190000),
  line('A-002', '512010', 2000000, ''),
  line('A-002', '111005', '', 2000000),
];

const userCtx = (permissions = [PERM]) => ({
  user_id: 42,
  store_id: 10,
  organization_id: 1,
  app_type: 'STORE_ADMIN',
  permissions,
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
});
const scope = <T>(work: () => Promise<T>, permissions?: string[]) =>
  RequestContextService.runIsolated(userCtx(permissions) as any, work) as Promise<T>;

function build() {
  const { db, client, failOn } = createAccountingDb(SEED);
  const redis = createMockRedis();
  const attachments = { read: jest.fn() };
  const fiscalScope = {
    findFiscalAccountingEntityId: jest.fn().mockResolvedValue(ENTITY),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: ENTITY }),
  };
  const mapper = new BulkColumnMapperService();
  const bulkImport = new BulkImportService(
    mapper,
    new BulkImportSessionService(redis as any),
    attachments as any,
    {
      describeFile: jest.fn().mockResolvedValue({ duplicate_of: null }),
      trackSessionPage: jest.fn().mockResolvedValue(undefined),
    } as any,
  );
  const journal = new JournalEntriesService(client, fiscalScope as any);
  const importEntries = jest.spyOn(journal, 'importEntries');
  bulkImport.registerHandler(
    new JournalEntriesBulkImportHandler(client, fiscalScope as any, journal, mapper),
  );
  const s3 = {
    uploadFile: jest.fn().mockResolvedValue(undefined),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.example/firmada'),
  };
  const audit: any[] = [];
  const auditPrisma = {
    audit_logs: { create: jest.fn(async ({ data }: any) => (audit.push(data), data)) },
    organizations: { findUnique: jest.fn(async () => ({ name: 'Tech Solutions', fiscal_scope: 'STORE' })) },
    stores: { findUnique: jest.fn(async () => ({ name: 'Tienda Centro' })) },
  };
  const auditor = new VexFiscalAuditService(new AuditService(auditPrisma as any), auditPrisma as any);
  const events = new EventEmitter2();
  events.on(FISCAL_WRITE_APPLIED_EVENT, (e) => auditor.onFiscalWriteApplied(e));
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const registry = new AIToolRegistry(confirmations as any, events);
  registry.registerMany(createFiscalImportVexTools({ bulkImport, s3, journalEntries: journal }));

  const attach = (rows: Array<Record<string, unknown>>, name = 'Asientos enero.xlsx') =>
    attachments.read.mockResolvedValue({
      buffer: buildXlsx(rows),
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      original_name: name,
    });
  return { db, failOn, redis, attachments, attach, s3, registry, confirmations, audit, importEntries };
}

const read = async (registry: AIToolRegistry, tool: string, args: Record<string, unknown>) =>
  JSON.parse(await registry.executeTool(tool, args));
async function proposal(registry: AIToolRegistry, args: Record<string, unknown>) {
  const error: any = await registry.executeTool('apply_fiscal_import', args).catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}
const confirm = async (registry: AIToolRegistry, args: Record<string, unknown>) =>
  JSON.parse(
    await registry.executeTool('apply_fiscal_import', args, { confirmationToken: 'tok' }),
  );

describe('FV8 · contrato y permisos', () => {
  it('las tres herramientas exigen el permiso de crear asientos; solo aplicar escribe', () => {
    const { registry } = build();
    for (const name of ['download_fiscal_import_template', 'prepare_fiscal_import']) {
      const tool = registry.get(name);
      expect(tool?.requiredPermissions).toEqual([PERM]);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
    }
    const apply = registry.get('apply_fiscal_import');
    expect(apply?.requiredPermissions).toEqual([PERM]);
    expect(apply?.requiresConfirmation).toBe(true);
    expect(apply?.fiscalResponsibility).toBe('standard');
  });

  it.each([
    ['download_fiscal_import_template', {}],
    ['prepare_fiscal_import', { attachment_id: 'att_1' }],
    ['apply_fiscal_import', { import_reference: 'bi_x' }],
  ])('%s sin permiso → 403 y no corre nada', (tool, args) =>
    scope(async () => {
      const { db, registry, s3, attachments, redis, confirmations, importEntries } = build();
      const before = hashTables(db.tables);
      const error: any = await registry.executeTool(tool, args).catch((e) => e);
      expect(error?.errorCode).toBe('AI_AGENT_004');
      expect(error?.getStatus?.()).toBe(403);
      expect(s3.uploadFile).not.toHaveBeenCalled();
      expect(attachments.read).not.toHaveBeenCalled();
      expect(redis.store.size).toBe(0);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(importEntries).not.toHaveBeenCalled();
      expect(hashTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
    }, ['store:accounting:journal_entries:read']),
  );
});

describe('download_fiscal_import_template', () => {
  it('entrega la plantilla de asientos con instrucciones, sin tarjeta, y la plantilla pasa la revisión', () =>
    scope(async () => {
      const { db, registry, s3, attachments } = build();
      const out = await read(registry, 'download_fiscal_import_template', {});
      expect(out).toMatchObject({
        template: 'Asientos contables',
        file_name: 'plantilla-asientos-contables.xlsx',
        max_rows: 500,
      });
      expect(out.s3_key).toMatch(/^vex-exports\/stores\/10\/.+plantilla-asientos-contables\.xlsx$/);
      const [buffer] = s3.uploadFile.mock.calls[0];
      const wb = XLSX.read(buffer, { type: 'buffer' });
      expect(wb.SheetNames).toEqual(['Asientos contables', 'Instrucciones']);
      const [headers] = XLSX.utils.sheet_to_json<string[]>(wb.Sheets['Asientos contables'], { header: 1 });
      expect(headers).toEqual(out.columns);
      expect(headers).toEqual(
        expect.arrayContaining(['Número de asiento', 'Fecha', 'Código de cuenta', 'Débito', 'Crédito', 'NIT o documento']),
      );
      const instructions = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets.Instrucciones, { header: 1 }));
      expect(instructions).toContain('no se importa nada hasta corregirlo');
      expect(instructions).toContain('hasta 500 filas');

      // La plantilla misma, subida tal cual, se revisa y cuadra.
      attachments.read.mockResolvedValue({
        buffer,
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        original_name: out.file_name,
      });
      const prepared = await read(registry, 'prepare_fiscal_import', { attachment_id: 'att_t' });
      expect(prepared.resumen).toEqual({ filas: 5, filas_validas: 5, filas_con_error: 0 });
      expect(prepared.revision_de_cuadre.total.cuadra).toBe('Cuadra');
      expect(prepared.listo_para_importar).toBe(true);
      expect(db.writes).toEqual([]);
    }));

  it('plantilla de saldos iniciales: sin número ni fecha (la fecha es la de corte)', () =>
    scope(async () => {
      const { registry, s3 } = build();
      const out = await read(registry, 'download_fiscal_import_template', { kind: 'opening_balances' });
      expect(out.template).toBe('Saldos iniciales');
      expect(out.columns).not.toContain('Número de asiento');
      expect(out.columns).not.toContain('Fecha');
      const wb = XLSX.read(s3.uploadFile.mock.calls[0][0], { type: 'buffer' });
      expect(wb.SheetNames).toEqual(['Saldos iniciales', 'Instrucciones']);
    }));
});

describe('prepare_fiscal_import · valida sin escribir', () => {
  it('archivo bueno: resumen, revisión de cuadre por asiento y total; el hash de las tablas no cambia', () =>
    scope(async () => {
      const { db, registry, attach, importEntries } = build();
      attach(GOOD_FILE);
      const before = hashTables(db.tables);

      const out = await read(registry, 'prepare_fiscal_import', { attachment_id: 'att_1' });

      expect(hashTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
      expect(importEntries).not.toHaveBeenCalled();
      expect(out).toMatchObject({
        prepared: true,
        tipo: 'Asientos contables',
        archivo: 'Asientos enero.xlsx',
        resumen: { filas: 5, filas_validas: 5, filas_con_error: 0 },
        errores: [],
        listo_para_importar: true,
      });
      expect(out.revision_de_cuadre.asientos).toEqual([
        { asiento: 'A-001', fecha: '2026-01-31', periodo: 'Enero 2026', lineas: 3, debitos: 1190000, creditos: 1190000, diferencia: 0, cuadra: 'Cuadra' },
        { asiento: 'A-002', fecha: '2026-01-31', periodo: 'Enero 2026', lineas: 2, debitos: 2000000, creditos: 2000000, diferencia: 0, cuadra: 'Cuadra' },
      ]);
      expect(out.revision_de_cuadre.total).toEqual({
        asientos: 2, lineas: 5, debitos: 3190000, creditos: 3190000, diferencia: 0, cuadra: 'Cuadra',
      });
      // Sin ids internos (DT-68): ni de cuentas ni de períodos.
      expect(JSON.stringify(out)).not.toMatch(/"id"|_id"|account_id|fiscal_period_id/);
    }));

  it('filas con error: dice cuál y por qué, en español; el asiento que no cuadra se ve; no se escribe nada', () =>
    scope(async () => {
      const { db, registry, attach } = build();
      attach([
        line('B-001', '110505', 500000, ''),
        line('B-001', '413595', '', 400000), // no cuadra
        line('B-002', '999999', 100, ''), // cuenta inexistente
        line('B-002', '111005', '', 100),
        line('B-003', '1105', 50, ''), // agrupadora
        line('B-003', '111005', '', 50),
        line('B-004', '110505', 10, 10), // débito y crédito
        line('B-004', '111005', '', 10),
        line('B-005', '110505', 70, '', '2025-12-15'), // período cerrado
        line('B-005', '111005', '', 70, '2025-12-15'),
        line('B-006', '110505', 'mil', ''), // valor inválido
        line('B-006', '111005', '', 30),
      ]);
      const before = hashTables(db.tables);

      const out = await read(registry, 'prepare_fiscal_import', { attachment_id: 'att_2' });

      expect(hashTables(db.tables)).toBe(before);
      expect(db.writes).toEqual([]);
      expect(out.listo_para_importar).toBe(false);
      expect(out.resumen).toEqual({ filas: 12, filas_validas: 0, filas_con_error: 12 });
      const motivos = (fila: number) =>
        out.errores.filter((e: any) => e.fila === fila).map((e: any) => e.motivo);
      expect(motivos(2)).toContain(
        'El asiento B-001 no cuadra: débitos 500.000, créditos 400.000, diferencia 100.000.',
      );
      expect(motivos(4)).toContain('La cuenta 999999 no existe en el plan de cuentas de esta tienda.');
      expect(motivos(5)).toContain('El asiento B-002 no se importa completo porque tiene filas con error (fila 4).');
      expect(motivos(6)).toContain('La cuenta 1105 Caja no acepta movimientos: usa una subcuenta auxiliar.');
      expect(motivos(8)).toContain('La línea trae débito y crédito: cada línea va por un solo lado.');
      expect(motivos(10)).toContain(
        'El asiento B-005 cae el 2025-12-15 y no hay un período contable abierto que contenga esa fecha.',
      );
      expect(motivos(12)).toContain('El débito «mil» no es un valor válido.');
      expect(out.errores.find((e: any) => e.fila === 4).columna).toBe('Código de cuenta');
      expect(out.revision_de_cuadre.asientos[0]).toMatchObject({
        asiento: 'B-001', debitos: 500000, creditos: 400000, diferencia: 100000, cuadra: 'No cuadra',
      });
      expect(out.por_que_no).toMatch(/^Hay 12 filas con error: no se importa nada hasta corregirlas/);
      expect(out.note).toMatch(/nunca se importa a medias/);
    }));

  it('501 filas → rechazo claro, sin sesión preparada y sin escribir', () =>
    scope(async () => {
      const { db, registry, attach, redis } = build();
      const rows = Array.from({ length: 501 }, (_, i) =>
        line(`C-${Math.floor(i / 2)}`, i % 2 ? '111005' : '110505', i % 2 ? '' : 10, i % 2 ? 10 : ''),
      );
      attach(rows);
      const before = hashTables(db.tables);

      const out = await read(registry, 'prepare_fiscal_import', { attachment_id: 'att_3' });

      expect(out).toEqual({
        prepared: false,
        error: 'Este archivo tiene 501 filas; desde Vex puedes importar hasta 500. Usa la pantalla de importación.',
      });
      expect(out.error).toBe(chatImportCapMessage(501, 500));
      expect(redis.store.size).toBe(0);
      expect(hashTables(db.tables)).toBe(before);

      const inline = await read(registry, 'prepare_fiscal_import', { rows });
      expect(inline.error).toBe(chatImportCapMessage(501, 500));
    }));

  it('saldos iniciales: todas las filas son un asiento en la fecha de corte, con su cuadre', () =>
    scope(async () => {
      const { db, registry, attach } = build();
      attach([
        { 'Código de cuenta': '110505', 'Débito': 500000 },
        { 'Código de cuenta': '130505', 'Débito': 3500000, 'NIT o documento': '900123456', Tercero: 'Cliente Ejemplo' },
        { 'Código de cuenta': '220505', 'Crédito': 1000000 },
        { 'Código de cuenta': '310505', 'Crédito': 3000000 },
      ]);
      const missing = await read(registry, 'prepare_fiscal_import', {
        kind: 'opening_balances',
        attachment_id: 'att_4',
      });
      expect(missing.error).toBe('Para los saldos iniciales necesito la fecha de corte (AAAA-MM-DD).');

      const out = await read(registry, 'prepare_fiscal_import', {
        kind: 'opening_balances',
        cutoff_date: '2026-01-01',
        attachment_id: 'att_4',
      });
      expect(out).toMatchObject({
        tipo: 'Saldos iniciales',
        fecha_de_corte: '2026-01-01',
        resumen: { filas: 4, filas_validas: 4, filas_con_error: 0 },
        listo_para_importar: true,
      });
      expect(out.revision_de_cuadre.asientos).toEqual([
        expect.objectContaining({ asiento: 'SALDOS-INICIALES', fecha: '2026-01-01', lineas: 4, debitos: 4000000, creditos: 4000000, cuadra: 'Cuadra' }),
      ]);
      expect(db.writes).toEqual([]);
    }));
});

describe('apply_fiscal_import · solo tras vista previa y confirmación', () => {
  async function prepared(ctx: ReturnType<typeof build>, rows = GOOD_FILE) {
    ctx.attach(rows);
    return read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_ok' });
  }

  it('sin confirmar: vista previa con la revisión de cuadre y el aviso contable; no escribe', () =>
    scope(async () => {
      const ctx = build();
      const prep = await prepared(ctx);
      const before = hashTables(ctx.db.tables);

      const { error, preview } = await proposal(ctx.registry, { import_reference: prep.import_reference });

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(ctx.confirmations.issue).toHaveBeenCalledTimes(1);
      expect(preview).toMatchObject({
        status: 'ok',
        target: 'Importar 2 asientos (5 líneas) del archivo Asientos enero.xlsx',
        fiscalResponsibility: 'standard',
        domain: 'accounting',
      });
      expect(preview.changes).toEqual([
        expect.objectContaining({
          label: 'Asiento A-001 · 2026-01-31 · Enero 2026',
          to: '3 líneas · débitos $1.190.000 = créditos $1.190.000',
        }),
        expect.objectContaining({
          label: 'Asiento A-002 · 2026-01-31 · Enero 2026',
          to: '2 líneas · débitos $2.000.000 = créditos $2.000.000',
        }),
        expect.objectContaining({
          label: 'Revisión de cuadre',
          to: 'Débitos $3.190.000 = créditos $3.190.000 · diferencia $0',
        }),
      ]);
      expect(preview.message).toMatch(/borrador/);
      expect(JSON.stringify(preview)).not.toMatch(/bi_|account_id|"id"/);
      expect(hashTables(ctx.db.tables)).toBe(before);
      expect(ctx.db.writes).toEqual([]);
      expect(ctx.importEntries).not.toHaveBeenCalled();
    }));

  it('al confirmar deja exactamente lo revisado, en borrador, en una sola transacción, y audita', () =>
    scope(async () => {
      const ctx = build();
      const prep = await prepared(ctx);

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });

      expect(out.error).toBeUndefined();
      expect(out).toMatchObject({
        imported: true,
        estado: 'Borrador',
        asientos: [
          { asiento_en_el_archivo: 'A-001', numero: 'AE-2026-000001', lineas: 3, debitos: 1190000, creditos: 1190000 },
          { asiento_en_el_archivo: 'A-002', numero: 'AE-2026-000002', lineas: 2, debitos: 2000000, creditos: 2000000 },
        ],
        total: { asientos: 2, lineas: 5, debitos: 3190000, creditos: 3190000 },
      });
      expect(ctx.db.writes).toEqual(['$transaction.commit']);

      const entries = ctx.db.tables.accounting_entries;
      expect(entries.map((e) => [e.entry_number, e.status, e.entry_type, e.fiscal_period_id, e.store_id, e.description])).toEqual([
        ['AE-2026-000001', 'draft', 'manual', 3, 10, 'Asiento A-001'],
        ['AE-2026-000002', 'draft', 'manual', 3, 10, 'Asiento A-002'],
      ]);
      expect(entries.map((e) => e.entry_date.toISOString().slice(0, 10))).toEqual(['2026-01-31', '2026-01-31']);
      expect(entries.map((e) => [Number(e.total_debit), Number(e.total_credit)])).toEqual([
        [1190000, 1190000],
        [2000000, 2000000],
      ]);
      const lines = ctx.db.tables.accounting_entry_lines.map((l) => ({
        entry: entries.find((e) => e.id === l.entry_id)!.entry_number,
        account: ctx.db.tables.chart_of_accounts.find((a) => a.id === l.account_id)!.code,
        debit: Number(l.debit_amount),
        credit: Number(l.credit_amount),
        tax_id: l.third_party_tax_id,
        name: l.third_party_name,
      }));
      expect(lines).toEqual([
        { entry: 'AE-2026-000001', account: '110505', debit: 1190000, credit: 0, tax_id: null, name: null },
        { entry: 'AE-2026-000001', account: '413595', debit: 0, credit: 1000000, tax_id: '900123456', name: 'Cliente Ejemplo S.A.S.' },
        { entry: 'AE-2026-000001', account: '240805', debit: 0, credit: 190000, tax_id: null, name: null },
        { entry: 'AE-2026-000002', account: '512010', debit: 2000000, credit: 0, tax_id: null, name: null },
        { entry: 'AE-2026-000002', account: '111005', debit: 0, credit: 2000000, tax_id: null, name: null },
      ]);

      expect(ctx.audit).toHaveLength(1);
      expect(ctx.audit[0].action).toBe(AI_FISCAL_WRITE_APPLIED);
      expect(JSON.stringify(ctx.audit[0])).toContain('Importar asientos o saldos iniciales');

      // Una segunda confirmación no duplica nada.
      const again = await confirm(ctx.registry, { import_reference: prep.import_reference });
      expect(again.error).toBe('Este archivo ya se importó. Para volver a importarlo, prepáralo de nuevo.');
      expect(ctx.db.tables.accounting_entries).toHaveLength(2);
    }));

  it('más de 60 asientos: importa todos, detalla 60 y dice cuántos quedan', () =>
    scope(async () => {
      const ctx = build();
      ctx.attach(
        Array.from({ length: 61 }, (_, i) => [
          line(`L-${i}`, '110505', 10, ''),
          line(`L-${i}`, '111005', '', 10),
        ]).flat(),
      );
      const prep = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_l' });

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });

      expect(out.total.asientos).toBe(61);
      expect(out.asientos).toHaveLength(60);
      expect(out).toMatchObject({ has_more: true, asientos_no_mostrados: 1 });
    }));

  it('saldos iniciales: un solo asiento en la fecha de corte', () =>
    scope(async () => {
      const ctx = build();
      ctx.attach([
        { 'Código de cuenta': '110505', 'Débito': 500000 },
        { 'Código de cuenta': '310505', 'Crédito': 500000 },
      ]);
      const prep = await read(ctx.registry, 'prepare_fiscal_import', {
        kind: 'opening_balances',
        cutoff_date: '2026-01-01',
        attachment_id: 'att_s',
      });
      const { preview } = await proposal(ctx.registry, { import_reference: prep.import_reference });
      expect(preview.target).toBe('Saldos iniciales al 2026-01-01 (2 líneas) del archivo Asientos enero.xlsx');

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });
      expect(out.tipo).toBe('Saldos iniciales');
      expect(ctx.db.tables.accounting_entries).toHaveLength(1);
      expect(ctx.db.tables.accounting_entries[0].entry_date.toISOString().slice(0, 10)).toBe('2026-01-01');
      expect(ctx.db.tables.accounting_entry_lines).toHaveLength(2);
    }));

  it('con una fila con error no hay vista previa ni token, y aunque llegue la confirmación no se escribe nada', () =>
    scope(async () => {
      const ctx = build();
      const prep = await prepared(ctx, [...GOOD_FILE, line('A-003', '999999', 5, ''), line('A-003', '111005', '', 5)]);
      expect(prep.listo_para_importar).toBe(false);

      const { error, preview } = await proposal(ctx.registry, { import_reference: prep.import_reference });
      expect(ctx.confirmations.issue).not.toHaveBeenCalled();
      expect(error).toBeTruthy();
      expect(JSON.stringify(error?.getResponse?.() ?? error?.message)).toContain(
        'Hay 2 filas con error: no se importa nada hasta corregirlas y revisar de nuevo con prepare_fiscal_import.',
      );
      void preview;

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });
      expect(out.error).toBe('Hay 2 filas con error: no se importa nada hasta corregirlas y revisar de nuevo con prepare_fiscal_import.');
      expect(ctx.importEntries).not.toHaveBeenCalled();
      expect(ctx.db.writes).toEqual([]);
      expect(ctx.db.tables.accounting_entries).toEqual([]);
      expect(ctx.audit).toEqual([]);
    }));

  it('todo o nada: si el período se cierra entre la revisión y la confirmación, no queda ningún asiento', () =>
    scope(async () => {
      const ctx = build();
      const prep = await prepared(ctx);
      ctx.db.tables.fiscal_periods[0].status = 'closed';

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });

      expect(out.error).toBe('No se importó nada: Asiento A-001: el período Enero 2026 no está abierto.');
      expect(ctx.db.tables.accounting_entries).toEqual([]);
      expect(ctx.db.tables.accounting_entry_lines).toEqual([]);
      expect(ctx.audit).toEqual([]);
    }));

  it('todo o nada: si la base falla al escribir el segundo asiento, tampoco queda el primero', () =>
    scope(async () => {
      const ctx = build();
      const prep = await prepared(ctx);
      ctx.failOn.model = 'accounting_entry_lines';
      ctx.failOn.call = 2;

      const out = await confirm(ctx.registry, { import_reference: prep.import_reference });

      expect(out.error).toBe(
        'No se importó nada: la base de datos no aceptó la escritura y no se guardó ningún asiento',
      );
      expect(out.error).not.toContain('fallo simulado');
      expect(ctx.db.tables.accounting_entries).toEqual([]);
      expect(ctx.db.tables.accounting_entry_lines).toEqual([]);
      expect(ctx.audit).toEqual([]);
    }));

  it('una revisión que no existe o de otro usuario no se aplica', () =>
    scope(async () => {
      const ctx = build();
      const out = await confirm(ctx.registry, { import_reference: 'bi_otro' });
      expect(out.error).toMatch(/expiró o no pertenece a esta tienda y usuario/);
      expect(ctx.db.writes).toEqual([]);
    }));
});

describe('u5-14 · con el Importador abierto a Vex: la contabilidad no se carga desde el chat', () => {
  useImportScope();
  const withImporter = <T>(work: () => Promise<T>) => scope(work, [PERM, 'store:imports:use']);
  const LINK = '/admin/settings/imports/new?context=journal_entries&from=vex';
  const nothingWritten = (ctx: ReturnType<typeof build>, before: string) => {
    expect(hashTables(ctx.db.tables)).toBe(before);
    expect(ctx.db.writes).toEqual([]);
    expect(ctx.importEntries).not.toHaveBeenCalled();
    expect(ctx.audit).toEqual([]);
  };

  it('preparar con un adjunto da una sola orden: import_start con ese adjunto', () =>
    withImporter(async () => {
      const ctx = build();
      ctx.attach(GOOD_FILE);
      const before = hashTables(ctx.db.tables);
      const out = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9' });
      expect(out).toMatchObject({
        prepared: true,
        listo_para_importar: true,
      });
      // La regla del turno: con requires_importer se muestra el enlace y no se intenta otra vía.
      expect(IMPORT_ROUTING_RULE).toMatch(/Si la respuesta trae requires_importer.*no intentes cargar por otra vía/);
      expect(JSON.stringify(out)).not.toMatch(/requires_importer|handoff|\/admin\//);
      expect(out.revision_de_cuadre.total.cuadra).toBe('Cuadra');
      expect(out.note).toContain('import_start con attachment_ids ["att_9"] y context "journal_entries"');
      expect(out.note).not.toContain('apply_fiscal_import');
      nothingWritten(ctx, before);
    }));

  it('filas escritas en el chat y archivos de más de 500 filas también llevan el enlace', () =>
    withImporter(async () => {
      const ctx = build();
      const inline = await read(ctx.registry, 'prepare_fiscal_import', { rows: GOOD_FILE });
      expect(inline.note).toMatch(/muestra handoff\.message y handoff\.url/);
      expect(inline.note).not.toContain('import_start');

      const rows = Array.from({ length: 501 }, () => line('C-1', '110505', 10, ''));
      const over = await read(ctx.registry, 'prepare_fiscal_import', { rows, kind: 'opening_balances', cutoff_date: '2026-01-01' });
      expect(over).toMatchObject({
        prepared: false,
        error: chatImportCapMessage(501, 500),
        requires_importer: true,
        handoff: { url: '/admin/settings/imports/new?context=opening_balances&from=vex' },
      });
    }));

  it('un adjunto de más de 500 filas: una sola orden, import_start con ese adjunto', () =>
    withImporter(async () => {
      const ctx = build();
      ctx.attach(Array.from({ length: 501 }, () => line('C-1', '110505', 10, '')));
      const out = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9' });
      expect(out).toEqual({
        prepared: false,
        error: chatImportCapMessage(501, 500),
        next_step: expect.stringContaining('import_start con attachment_ids ["att_9"]'),
      });
    }));

  it('un adjunto que no existe o no se puede leer: solo pedirlo de nuevo; una hoja que no está, preguntarla', () =>
    withImporter(async () => {
      const ctx = build();
      const review = (args = {}) => read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9', ...args });
      ctx.attachments.read.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_AGENT_003, 'No encuentro ese adjunto.'));
      const missing = await review();
      ctx.attachments.read.mockResolvedValueOnce({ buffer: Buffer.from('%PDF-1.4'), mime_type: 'application/pdf', original_name: 'x.pdf' });
      const unreadable = await review();
      for (const out of [missing, unreadable]) {
        expect(out).toEqual({ prepared: false, error: expect.any(String), next_step: expect.stringContaining('adjunte de nuevo') });
        expect(JSON.stringify(out)).not.toMatch(/import_start|requires_importer|\/admin\//);
      }
      ctx.attach(GOOD_FILE);
      expect((await review({ sheet: 'Otra' })).next_step).toMatch(/qué hoja es/);
    }));

  it('con filas en error la única orden es corregir el archivo; sin fecha de corte, solo pedirla', () =>
    withImporter(async () => {
      const ctx = build();
      ctx.attach([line('A-1', '110505', 10, ''), line('A-1', '999999', '', 10)]);
      const wrong = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9' });
      expect(wrong.listo_para_importar).toBe(false);
      expect(wrong.note).toContain('pide corregir el archivo');
      expect(JSON.stringify(wrong)).not.toMatch(/import_start|handoff|requires_importer|\/admin\//);

      const undated = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9', kind: 'opening_balances' });
      expect(undated).toEqual({
        prepared: false,
        error: expect.stringContaining('fecha de corte'),
        next_step: expect.stringContaining('Pregunta la fecha'),
      });
    }));

  it('sin acceso al Importador: lo dice, sin enlace ni orden de cargar, y no escribe', () =>
    scope(async () => {
      const ctx = build();
      ctx.attach(GOOD_FILE);
      const before = hashTables(ctx.db.tables);
      const prepared = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9' });
      const { preview } = await proposal(ctx.registry, { import_reference: prepared.import_reference });
      const applied = await confirm(ctx.registry, { import_reference: prepared.import_reference });
      for (const text of [prepared.handoff.message, preview.message, applied.error]) {
        expect(text).toContain('No tienes acceso al Importador: pide a un administrador de tu tienda que te lo dé');
      }
      expect(JSON.stringify([prepared, preview, applied])).not.toMatch(/import_start|\/admin\//);
      nothingWritten(ctx, before);
    }));

  it('aplicar: ni tarjeta ni token, solo el enlace; con una confirmación ya dada tampoco escribe', () =>
    withImporter(async () => {
      const ctx = build();
      ctx.attach(GOOD_FILE);
      const { import_reference } = await read(ctx.registry, 'prepare_fiscal_import', { attachment_id: 'att_9' });
      const before = hashTables(ctx.db.tables);

      const { error, preview } = await proposal(ctx.registry, { import_reference });
      expect(ctx.confirmations.issue).not.toHaveBeenCalled();
      expect(preview).toMatchObject({ status: 'error', errorCode: 'requires_importer', changes: [] });
      expect(preview.message).toBe(`Incluye contabilidad: 5 filas. Ábrelo en el Importador: ${LINK}`);
      expect(error.getResponse().details.confirmation_token).toBeUndefined();

      // Una tarjeta aprobada antes de abrir el Importador.
      const out = await confirm(ctx.registry, { import_reference });
      expect(out).toMatchObject({
        error_code: 'REQUIRES_IMPORTER',
        requires_importer: true,
        handoff: { reason: 'accounting', message: 'Incluye contabilidad: 5 filas', url: LINK },
      });
      expect(out.imported).toBeUndefined();
      nothingWritten(ctx, before);
    }));

  it('una revisión vencida o de otra persona: el enlace general, sin contar nada de ella', () =>
    withImporter(async () => {
      const ctx = build();
      const before = hashTables(ctx.db.tables);
      const out = await confirm(ctx.registry, { import_reference: 'bi_otro' });
      expect(out.handoff).toEqual({ reason: 'accounting', message: 'Incluye contabilidad', url: '/admin/settings/imports/new?from=vex' });
      nothingWritten(ctx, before);
    }));

  it('las tres siguen registradas, y ni la plantilla ni las descripciones prometen cargar desde Vex', () =>
    withImporter(async () => {
      const ctx = build();
      expect(ctx.registry.get('apply_fiscal_import')?.description).toMatch(/Ya no carga desde el chat.*import_start/);
      expect(ctx.registry.get('prepare_fiscal_import')?.description).not.toContain('apply_fiscal_import');
      await read(ctx.registry, 'download_fiscal_import_template', {});
      const wb = XLSX.read(ctx.s3.uploadFile.mock.calls[0][0], { type: 'buffer' });
      const text = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets.Instrucciones, { header: 1 }));
      expect(text).toContain('La carga se confirma en el Importador');
      expect(text).not.toMatch(/borrador|Solo importa cuando confirmas/);
    }));
});
