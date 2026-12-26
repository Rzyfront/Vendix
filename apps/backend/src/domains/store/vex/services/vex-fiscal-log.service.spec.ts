import * as ExcelJS from 'exceljs';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { ROLES_KEY } from '../../../auth/decorators/roles.decorator';
import { VexFiscalLogController, VexFiscalLogQueryDto } from '../vex-fiscal-log.controller';
import { VexFiscalLogService } from './vex-fiscal-log.service';
import { AI_FISCAL_WRITE_APPLIED } from './vex-fiscal-audit.labels';

/**
 * FV0 · TV0.7 (R4 · RV0.6) — Registro de Vex: solo la tienda en contexto,
 * filtros por módulo, usuario y fecha, nombres legibles (sin ids) y Excel con
 * hoja «Filtros». Acceso por el permiso de reportes contables (dueño y
 * contador), fuera de Vex.
 */
const ctx = { store_id: 7, organization_id: 2, user_id: 3, is_super_admin: false, is_owner: true };
const run = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated(ctx, fn) as Promise<T>;

const row = {
  id: 501,
  action: AI_FISCAL_WRITE_APPLIED,
  created_at: new Date('2026-12-03T15:00:00Z'),
  user_id: 3,
  users: { first_name: 'Laura', last_name: 'Gómez' },
  old_values: { status: 'Contabilizado' },
  new_values: { status: 'Anulado', result: { journal_entry_id: 98765 } },
  metadata: {
    tool: 'void_journal_entry',
    action_label: 'Anular asiento',
    module: 'accounting',
    module_label: 'Contabilidad',
    subject: 'Asiento AS-000123',
    field_labels: { status: 'Estado' },
    fiscal_responsibility: 'standard',
    fiscal_scope: 'STORE',
    fiscal_entity: 'Tienda Centro',
  },
};

function build(rows = [row]) {
  const audit_logs = {
    findMany: jest.fn(async (args: any) =>
      args?.distinct ? [{ user_id: 3, users: row.users }] : rows,
    ),
    count: jest.fn(async () => rows.length),
  };
  const prisma = {
    audit_logs,
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })),
    },
  };
  return { service: new VexFiscalLogService(prisma as any), audit_logs };
}

describe('VexFiscalLogService · TV0.7', () => {
  it('lista solo la tienda en contexto, con nombres legibles y sin ids', () =>
    run(async () => {
      const { service, audit_logs } = build();
      const page = await service.list({});
      const where = audit_logs.findMany.mock.calls[0][0].where;
      expect(where.store_id).toBe(7);
      expect(page.items).toEqual([
        expect.objectContaining({
          user_name: 'Laura Gómez',
          module_label: 'Contabilidad',
          action_label: 'Anular asiento',
          subject: 'Asiento AS-000123',
          before: 'Estado: Contabilizado',
          after: 'Estado: Anulado',
          responsibility_label: 'Contable',
          fiscal_entity: 'Tienda Centro',
          fiscal_scope_label: 'La tienda',
        }),
      ]);
      const visible = JSON.stringify(page.items);
      expect(visible).not.toContain('98765');
      expect(visible).not.toContain('501');
      expect(visible).not.toContain('void_journal_entry');
      expect(page.options.users).toEqual([{ value: 3, label: 'Laura Gómez' }]);
    }));

  it('filtra por módulo, usuario y fecha (día de la tienda)', () =>
    run(async () => {
      const { service, audit_logs } = build();
      await service.list({
        module: 'payroll',
        user_id: 9,
        date_from: '2026-12-01',
        date_to: '2026-12-03',
      });
      const where = audit_logs.findMany.mock.calls[0][0].where;
      expect(where.metadata).toEqual({ path: ['module'], equals: 'payroll' });
      expect(where.user_id).toBe(9);
      // Bogotá = UTC-5: 1 dic 00:00 local = 05:00 UTC; hasta el final del 3 dic local.
      expect(where.created_at.gte.toISOString()).toBe('2026-12-01T05:00:00.000Z');
      expect(where.created_at.lte.toISOString()).toBe('2026-12-04T04:59:59.999Z');
    }));

  it.each([
    ['solo Desde', { date_from: '2026-12-01T08:30' }, { gte: '2026-12-01T13:30:00.000Z' }],
    ['solo Hasta', { date_to: '2026-12-01T17:45' }, { lte: '2026-12-01T22:45:59.999Z' }],
    [
      'ambos en el mismo día',
      { date_from: '2026-12-01T08:30', date_to: '2026-12-01T17:45' },
      { gte: '2026-12-01T13:30:00.000Z', lte: '2026-12-01T22:45:59.999Z' },
    ],
    [
      'hora en un lado y día completo en el otro',
      { date_from: '2026-12-01T08:30', date_to: '2026-12-03' },
      { gte: '2026-12-01T13:30:00.000Z', lte: '2026-12-04T04:59:59.999Z' },
    ],
  ])('filtra por hora de la tienda: %s', (_name, filters, expected) =>
    run(async () => {
      const { service, audit_logs } = build();
      await service.list(filters);
      const { created_at } = audit_logs.findMany.mock.calls[0][0].where;
      expect(JSON.parse(JSON.stringify(created_at))).toEqual(expected);
    }));

  it.each([
    ['2026-12-01', true],
    ['2026-12-01T08:30', true],
    ['2026-02-30', false],
    ['2026-12-01T24:00', false],
    ['2026-12-01T08:30:00Z', false],
  ])('la fecha %s se acepta: %s', async (date_from, ok) => {
    const errors = await validate(plainToInstance(VexFiscalLogQueryDto, { date_from }));
    expect(errors.map((e) => e.property)).toEqual(ok ? [] : ['date_from']);
  });

  it('sin tienda en contexto no lee nada (403)', async () => {
    const { service, audit_logs } = build();
    await expect(
      RequestContextService.runIsolated({ ...ctx, store_id: undefined } as any, () => service.list({})),
    ).rejects.toMatchObject({ status: 403 });
    expect(audit_logs.findMany).not.toHaveBeenCalled();
  });

  it('«Descargar Excel»: hoja «Filtros» con los filtros y hoja «Registro» con columnas legibles', () =>
    run(async () => {
      const { service } = build();
      const { buffer, filename } = await service.export({ module: 'accounting', user_id: 3, date_from: '2026-12-01T08:30' });
      expect(filename).toMatch(/^registro-vex.*\.xlsx$/);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer as any);
      expect(wb.worksheets.map((w) => w.name)).toEqual(['Filtros', 'Registro']);

      const filtros = wb.getWorksheet('Filtros')!;
      const pairs = Object.fromEntries(
        filtros.getSheetValues().slice(2).filter(Boolean).map((r: any) => [r[1], r[2]]),
      );
      expect(pairs).toMatchObject({
        Módulo: 'Contabilidad',
        Usuario: 'Laura Gómez',
        Desde: '2026-12-01 08:30',
        Hasta: 'Sin límite',
      });

      const registro = wb.getWorksheet('Registro')!;
      const header = (registro.getRow(1).values as any[]).slice(1);
      expect(header).toEqual([
        'Fecha y hora',
        'Usuario',
        'Módulo',
        'Acción',
        'Tipo',
        'Sobre qué',
        'Antes',
        'Después',
        'Responsabilidad',
        'Entidad fiscal',
        'Lleva lo fiscal',
      ]);
      const first = (registro.getRow(2).values as any[]).slice(1);
      expect(first).toEqual(
        expect.arrayContaining(['Laura Gómez', 'Contabilidad', 'Anular asiento', 'Asiento AS-000123']),
      );
    }));
});

describe('VexFiscalLogController · acceso (TV0.7, P1 = A)', () => {
  const reflector = new Reflector();
  it('lista y descarga piden el permiso de reportes contables, no un rol de Vex', () => {
    for (const handler of ['list', 'export'] as const) {
      const fn = (VexFiscalLogController.prototype as any)[handler];
      expect(reflector.get(PERMISSIONS_KEY, fn)).toEqual(['store:accounting:reports:read']);
      expect(reflector.get(ROLES_KEY, fn)).toBeUndefined();
    }
    expect(Reflect.getMetadata(ROLES_KEY, VexFiscalLogController)).toBeUndefined();
  });
});
