import { createHash } from 'crypto';
import * as XLSX from 'xlsx';
import { RequestContextService } from '@common/context/request-context.service';
import { createBulkImportTools } from '../../../ai-engine/tools/domains/bulk-import.tools';
import { BulkColumnMapperService } from './services/bulk-column-mapper.service';
import { BulkImportSessionService } from './services/bulk-import-session.service';
import {
  BulkImportService,
  chatImportCapMessage,
} from './services/bulk-import.service';
import { EmployeesBulkImportHandler } from './handlers/employees-bulk-import.handler';
import { BULK_IMPORT_MAX_RECORDS } from './bulk-import.types';

/**
 * FV0 · TV0.8 (R6 · RV0.8) — Archivos en el chat: analizar no escribe (hash
 * igual antes y después); 501 filas → rechazo con mensaje claro; confirmar
 * importa con el importador existente. Tope de 500 filas.
 */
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

const WRITE_METHODS = /^(create|createMany|update|updateMany|upsert|delete|deleteMany|\$executeRaw|\$executeRawUnsafe)$/;

/** In-memory DB: reads answer from `db`, any write method is recorded. */
function createRecordingPrisma(db: Record<string, any[]>) {
  const writes: string[] = [];
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async () => {
          if (WRITE_METHODS.test(method)) {
            writes.push(`${name}.${method}`);
            return {};
          }
          return method === 'count' ? (db[name] ?? []).length : (db[name] ?? []);
        },
      },
    );
  const client: any = new Proxy(
    {},
    {
      get: (_t, prop: string) => {
        if (prop === 'withoutScope') return () => client;
        if (WRITE_METHODS.test(prop)) return async () => writes.push(prop);
        return model(prop);
      },
    },
  );
  return { client, writes };
}

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function buildXlsx(rows: Record<string, unknown>[]): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Empleados');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

const employeeRow = (i: number) => ({
  Nombre: `Persona ${i}`,
  Apellido: 'Prueba',
  Documento: String(1000000 + i),
  Salario: '1.423.500',
  'Fecha ingreso': '2026-01-15',
});

const CTX = {
  store_id: 10,
  organization_id: 1,
  user_id: 42,
  permissions: ['store:payroll:employees:bulk:upload'],
};
const run = <T>(fn: () => Promise<T>) =>
  RequestContextService.asyncLocalStorage.run(CTX as any, fn) as Promise<T>;

describe('Vex · archivos en el chat para nómina (TV0.8)', () => {
  let redis: ReturnType<typeof createMockRedis>;
  let db: Record<string, any[]>;
  let recording: ReturnType<typeof createRecordingPrisma>;
  let attachments: { read: jest.Mock };
  let employeesBulk: { uploadEmployees: jest.Mock };
  let service: BulkImportService;
  let bulkEmployees: (args: Record<string, unknown>) => Promise<string>;

  beforeEach(() => {
    redis = createMockRedis();
    db = {
      employees: [{ id: 1, document_type: 'CC', document_number: '555' }],
    };
    recording = createRecordingPrisma(db);
    attachments = { read: jest.fn() };
    employeesBulk = {
      uploadEmployees: jest.fn(async ({ employees }: { employees: any[] }) => ({
        results: employees.map((_e, idx) => ({
          status: 'success',
          action: 'created',
          employee: { id: 2000 + idx },
          message: 'Empleado creado',
        })),
      })),
    };
    const mapper = new BulkColumnMapperService();
    service = new BulkImportService(
      mapper,
      new BulkImportSessionService(redis as any),
      attachments as any,
      {
        describeFile: jest.fn().mockResolvedValue({
          file_name: 'Empleados.xlsx',
          file_hash: 'b'.repeat(64),
          duplicate_of: null,
        }),
        trackSessionPage: jest.fn().mockResolvedValue(undefined),
      } as any,
    );
    service.registerHandler(
      new EmployeesBulkImportHandler(recording.client, employeesBulk as any, mapper),
    );
    const tool = createBulkImportTools({ bulkImport: service }).find(
      (t) => t.name === 'bulk_employees',
    )!;
    bulkEmployees = (args) => tool.handler!(args as any, {} as any) as Promise<string>;
  });

  function attach(rows: Record<string, unknown>[]) {
    attachments.read.mockResolvedValue({
      buffer: buildXlsx(rows),
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      original_name: 'Empleados.xlsx',
    });
  }

  it('el tope desde el chat es 500 filas', () => {
    expect(BULK_IMPORT_MAX_RECORDS).toBe(500);
  });

  it('analizar el archivo no escribe nada: el hash de la base es igual antes y después', () =>
    run(async () => {
      attach([1, 2, 3].map(employeeRow));
      const before = hash(db);

      const out = JSON.parse(await bulkEmployees({ attachment_id: 'att_1' }));

      expect(out.error).toBeUndefined();
      expect(hash(db)).toBe(before);
      expect(recording.writes).toEqual([]);
      expect(employeesBulk.uploadEmployees).not.toHaveBeenCalled();
    }));

  it('501 filas → rechazo con mensaje claro y sin sesión preparada', () =>
    run(async () => {
      attach(Array.from({ length: 501 }, (_, i) => employeeRow(i + 1)));
      const before = hash(db);

      const out = JSON.parse(await bulkEmployees({ attachment_id: 'att_2' }));

      expect(out.validated).toBe(false);
      expect(out.error).toBe(chatImportCapMessage(501, 500));
      expect(out.error).toBe(
        'Este archivo tiene 501 filas; desde Vex puedes importar hasta 500. Usa la pantalla de importación.',
      );
      expect(redis.store.size).toBe(0);
      expect(hash(db)).toBe(before);
      expect(recording.writes).toEqual([]);
    }));

  it('501 filas escritas en el chat (sin archivo) → mismo rechazo', () =>
    run(async () => {
      const rows = Array.from({ length: 501 }, (_, i) => employeeRow(i + 1));
      const out = JSON.parse(await bulkEmployees({ rows }));
      expect(out.error).toBe(chatImportCapMessage(501, 500));
      expect(attachments.read).not.toHaveBeenCalled();
    }));

  it('500 filas sí se analizan completas, sin tandas', () =>
    run(async () => {
      attach(Array.from({ length: 500 }, (_, i) => employeeRow(i + 1)));
      const out = JSON.parse(await bulkEmployees({ attachment_id: 'att_3' }));
      expect(out.error).toBeUndefined();
      expect(recording.writes).toEqual([]);
    }));

  it('desde el chat no hay tandas: row_offset/row_limit se ignoran y se analiza el archivo completo', () =>
    run(async () => {
      attach([1, 2, 3, 4].map(employeeRow));
      const out = JSON.parse(
        await bulkEmployees({ attachment_id: 'att_5', row_offset: 2, row_limit: 1 }),
      );
      expect(out.error).toBeUndefined();
      expect(out.summary.valid_rows + out.summary.invalid_rows).toBe(4);
    }));

  it('confirmar importa con el importador existente de empleados', () =>
    run(async () => {
      attach([1, 2, 3].map(employeeRow));
      const session = await service.dryRun(
        'employees',
        { attachment_id: 'att_4' } as any,
        { maxTotalRows: BULK_IMPORT_MAX_RECORDS },
      );
      expect(employeesBulk.uploadEmployees).not.toHaveBeenCalled();

      const result = await service.apply(
        'employees',
        'store/bulk-import/employees/apply',
        { session_id: session.session_id } as any,
      );

      expect(employeesBulk.uploadEmployees).toHaveBeenCalledTimes(1);
      const [payload] = employeesBulk.uploadEmployees.mock.calls[0];
      expect(payload.employees.map((e: any) => e.first_name)).toEqual([
        'Persona 1',
        'Persona 2',
        'Persona 3',
      ]);
      expect(JSON.stringify(result)).toContain('created');
    }));
});
