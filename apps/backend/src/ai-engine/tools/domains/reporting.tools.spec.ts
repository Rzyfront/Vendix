import { RequestContextService } from '@common/context/request-context.service';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  createReportingTools,
  REPORT_CATALOG,
  ReportingToolDeps,
} from './reporting.tools';
import { ValidationPipe } from '@nestjs/common';
import { ReportQueryDto } from '../../../domains/store/accounting/reports/dto/report-query.dto';
import { QueryAccountDto } from '../../../domains/store/accounting/chart-of-accounts/dto/query-account.dto';
import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Paso 8 track A — contrato A-1 `export_report` / A-2 `analyze_report`.
 *
 * Patrón canónico T4: (a) validación happy/sad — el sad no toca la red;
 * (b) snapshot JSON exacto de la salida happy (literales con `toEqual`);
 * (c) forma `{error, next_step}` en español en los fallos guiados;
 * (d) permiso declarado por tool; (e) circuito de lectura: ambas son
 * `readOnly`, sin preview ni confirmación, con re-verificación N/A.
 *
 * La red se mockea a nivel de `global.fetch` y la credencial a nivel de
 * `RequestContextService.getContext`: la spec pinnea el cableado
 * tool→endpoint, no el endpoint (ese vive en analytics y sus propias specs).
 */
describe('reporting.tools · A-1 export_report / A-2 analyze_report', () => {
  const CONTEXT = { store_id: 7, organization_id: 3, user_id: 11, roles: [] };

  function buildTools() {
    const deps = {
      s3: {
        uploadFile: jest.fn().mockResolvedValue(undefined),
        getPresignedUrl: jest
          .fn()
          .mockResolvedValue('https://s3.test/presigned/sales-summary.xlsx'),
      } as any,
    } satisfies ReportingToolDeps;
    return { deps, tools: createReportingTools(deps) };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const run = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
  ) => JSON.parse(await getTool(tools, name).handler!(args, CONTEXT as any));

  let fetchMock: jest.Mock;
  let contextSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    contextSpy = jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ ...CONTEXT, access_token: 'tok-test' } as any);
  });

  afterEach(() => {
    contextSpy.mockRestore();
    jest.restoreAllMocks();
  });

  function jsonResponse(payload: unknown, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  }

  function binaryResponse(bytes: Buffer, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => '',
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
    };
  }

  // ─── (d)+(e) Registro ─────────────────────────────────────────────
  describe('registro', () => {
    it('expone exactamente las 2 tools del dominio reporting', () => {
      const { tools } = buildTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'analyze_report',
        'export_report',
      ]);
      for (const tool of tools) {
        expect(tool.domain).toBe('reporting');
        expect(tool.version).toBe('1');
        expect(tool.description.length).toBeGreaterThan(20);
      }
    });

    it('ambas exigen store:analytics:read', () => {
      const { tools } = buildTools();
      for (const name of ['analyze_report', 'export_report']) {
        expect(getTool(tools, name).requiredPermissions).toEqual([
          'store:analytics:read',
        ]);
      }
    });

    it('ambas son readOnly puras: sin confirmación ni preview', () => {
      const { tools } = buildTools();
      for (const name of ['analyze_report', 'export_report']) {
        const tool = getTool(tools, name);
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation ?? false).toBe(false);
        expect(tool.preview).toBeUndefined();
        expect(tool.clientSide ?? false).toBe(false);
        expect(typeof tool.handler).toBe('function');
      }
    });

    it('declara requeridos y el enum de report_id', () => {
      const { tools } = buildTools();
      const analyze = getTool(tools, 'analyze_report');
      const expo = getTool(tools, 'export_report');
      expect(analyze.parameters.required).toEqual(['report_id']);
      expect(expo.parameters.required).toEqual(['report_id']);
      // 51 del registry del frontend y los 2 de devoluciones y cancelaciones.
      expect(analyze.parameters.properties.report_id.enum).toHaveLength(53);
      expect(analyze.parameters.properties.report_id.enum).toContain(
        'sales-summary',
      );
      expect(expo.parameters.properties.report_id.enum).toContain(
        'profit-loss',
      );
    });

    it('A-1 declara el gate de descarga explícita en su descripción', () => {
      const { tools } = buildTools();
      const description = getTool(tools, 'export_report').description;
      expect(description).toContain('SOLO');
      expect(description).toContain('analyze_report');
    });

    it('A-1 encadena vex_render_file por s3_key, nunca URL firmada', () => {
      const { tools } = buildTools();
      const description = getTool(tools, 'export_report').description;
      expect(description).toContain('vex_render_file');
      expect(description).toContain('s3_key');
      expect(description).toContain('jamás se persiste');
    });

    it('A-2 declara que el modelo nunca recalcula', () => {
      const { tools } = buildTools();
      const description = getTool(tools, 'analyze_report').description;
      expect(description).toContain('NUNCA');
      expect(description).toContain('ÚNICA');
    });
  });

  // ─── A-2 analyze_report ───────────────────────────────────────────
  describe('analyze_report', () => {
    it('(b) happy resumen: snapshot exacto con cifras tal cual', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            total_revenue: 12500000,
            total_orders: 320,
            average_order_value: 39062.5,
          },
        }),
      );
      const { tools } = buildTools();

      const answer = await run(tools, 'analyze_report', {
        report_id: 'sales-summary',
        date_from: '2026-08-01',
        date_to: '2026-08-31',
      });

      expect(answer).toEqual({
        report: 'Resumen de ventas',
        report_id: 'sales-summary',
        range: { date_from: '2026-08-01', date_to: '2026-08-31' },
        summary: {
          total_revenue: 12500000,
          total_orders: 320,
          average_order_value: 39062.5,
        },
        next_step:
          'Presenta estas cifras tal cual vienen, sin recalcularlas a mano.',
      });
      const calledUrl = String(fetchMock.mock.calls[0][0]);
      expect(calledUrl).toContain('store/analytics/sales/summary');
      expect(calledUrl).toContain('date_from=2026-08-01');
      expect(calledUrl).toContain('date_to=2026-08-31');
    });

    it('(b) happy tabular: pagina en la tool aunque el endpoint no pagine', async () => {
      const rows = Array.from({ length: 120 }, (_, i) => ({
        producto: `P-${i + 1}`,
        total: 1000 * (i + 1),
      }));
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ success: true, data: rows }),
      );
      const { tools } = buildTools();

      const answer = await run(tools, 'analyze_report', {
        report_id: 'sales-by-product',
        limit: 50,
        offset: 50,
      });

      expect(answer.report).toBe('Ventas por producto');
      expect(answer.row_count).toBe(120);
      expect(answer.offset).toBe(50);
      expect(answer.limit).toBe(50);
      expect(answer.truncated).toBe(true);
      expect(answer.rows).toHaveLength(50);
      expect(answer.rows[0]).toEqual({ producto: 'P-51', total: 51000 });
      expect(answer.next_step).toContain('offset 100');
    });

    it('un reporte paginado dice cuántas filas hay en total y que faltan', async () => {
      const page = (count: number, total: number) =>
        jsonResponse({
          success: true,
          data: Array.from({ length: count }, (_, i) => ({ orden: i })),
          meta: { total, page: 1, limit: count },
        });
      const { tools } = buildTools();
      const ask = (args: object) =>
        run(tools, 'analyze_report', { report_id: 'returns-cancellations-by-sale', ...args });

      // La tool pide una fila de más (51) y el endpoint la entrega.
      fetchMock.mockResolvedValueOnce(page(51, 120));
      expect(await ask({})).toMatchObject({
        row_count: 120,
        truncated: true,
        next_step: expect.stringContaining('offset 50'),
      });
      fetchMock.mockResolvedValueOnce(page(120, 120));
      expect(await ask({ offset: 100 })).toMatchObject({ row_count: 120, truncated: false });
      // Tope del endpoint: ya no llegan más filas, pero sí las hay.
      fetchMock.mockResolvedValueOnce(page(500, 900));
      const beyond = await ask({ offset: 500 });
      expect(beyond).toMatchObject({ row_count: 900, truncated: true, rows: [] });
      expect(beyond.next_step).toContain('acota el rango');
    });

    it('(fix router) nunca envía offset al endpoint: la tool pagina localmente', async () => {
      const rows = Array.from({ length: 30 }, (_, i) => ({ cliente: `C-${i}` }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, data: rows }));
      const { tools } = buildTools();
      const answer = await run(tools, 'analyze_report', {
        report_id: 'sales-by-customer',
        limit: 10,
        offset: 10,
      });
      const calledUrl = String(fetchMock.mock.calls[0][0]);
      expect(calledUrl).not.toContain('offset=');
      expect(calledUrl).toContain('limit=21');
      expect(answer.rows[0]).toEqual({ cliente: 'C-10' });
    });

    it('(fix router) reintenta una vez sin el parámetro que el DTO rechaza como no declarado', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(
            {
              statusCode: 400,
              error_code: 'SYS_VALIDATION_001',
              details: { validationErrors: ['property limit should not exist'] },
            },
            400,
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({ success: true, data: [{ cliente: 'Ana', total: 9 }] }),
        );
      const { tools } = buildTools();
      const answer = await run(tools, 'analyze_report', {
        report_id: 'sales-by-customer',
        date_from: '2026-10-01',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).not.toContain('limit=');
      expect(String(fetchMock.mock.calls[1][0])).toContain('date_from=2026-10-01');
      expect(answer.rows).toEqual([{ cliente: 'Ana', total: 9 }]);
    });

    describe('D4 · cuántas filas hay de verdad', () => {
      const rowsOf = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ cliente: `C-${i + 1}` }));
      const ask = async (payload: unknown, args: Record<string, any> = {}) => {
        fetchMock.mockResolvedValueOnce(jsonResponse(payload));
        return run(buildTools().tools, 'analyze_report', {
          report_id: 'sales-by-customer',
          limit: 50,
          ...args,
        });
      };

      it('página llena sin total declarado: hay más y el total no se inventa', async () => {
        const answer = await ask({ success: true, data: rowsOf(51) });
        expect(answer.rows).toHaveLength(50);
        expect(answer.truncated).toBe(true);
        expect(answer.row_count).toBeNull();
        expect(answer.total_known).toBe(false);
        expect(answer.next_step).toContain('offset 50');
      });

      it('exactamente las pedidas y ni una más: es el total', async () => {
        const answer = await ask({ success: true, data: rowsOf(50) });
        expect(answer.truncated).toBe(false);
        expect(answer.row_count).toBe(50);
      });

      it.each([
        ['meta.pagination.total', { meta: { pagination: { total: 400 } } }],
        ['meta.total', { meta: { total: 400 } }],
      ])('usa el total del endpoint (%s)', async (_name, extra) => {
        const answer = await ask({ success: true, data: rowsOf(51), ...extra });
        expect(answer.row_count).toBe(400);
        expect(answer.total_known).toBe(true);
        expect(answer.truncated).toBe(true);
      });

      it('lee el total cuando viene anidado con las filas', async () => {
        const answer = await ask({
          success: true,
          data: { data: rowsOf(51), meta: { pagination: { total: 80 } } },
        });
        expect(answer.row_count).toBe(80);
        expect(answer.rows).toHaveLength(50);
      });

      it('si el endpoint no entrega más, no manda a repetir la página', async () => {
        const answer = await ask(
          { success: true, data: rowsOf(100), meta: { total: 400 } },
          { offset: 100 },
        );
        expect(answer.rows).toEqual([]);
        expect(answer.truncated).toBe(true);
        expect(answer.next_step).toContain('acota el rango de fechas');
        expect(answer.next_step).not.toContain('repite con offset');
      });

      it('si el reporte no acepta páginas tan grandes, baja a 100 en vez de fallar', async () => {
        fetchMock.mockResolvedValueOnce(
          jsonResponse({ message: ['limit must not be greater than 100'] }, 400),
        );
        const answer = await ask(
          { success: true, data: rowsOf(100) },
          { limit: 150 },
        );
        expect(String(fetchMock.mock.calls[1][0])).toContain('limit=100');
        expect(answer.total_known).toBe(false);
        expect(answer.truncated).toBe(true);
      });

      it('un resumen con una lista recortada lo avisa', async () => {
        const answer = await ask({
          success: true,
          data: { total: 9, clientes: rowsOf(51) },
        });
        expect(answer.summary.total).toBe(9);
        expect(answer.summary.clientes).toHaveLength(50);
        expect(answer.truncated_fields).toEqual(['clientes']);
      });
    });

    it('(a) sad: report_id desconocido → error y cero fetch', async () => {
      const { tools } = buildTools();

      const answer = await run(tools, 'analyze_report', {
        report_id: 'no-existe',
      });

      expect(answer.error).toContain('No conozco un reporte');
      expect(answer.next_step).toContain('report_id');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('(a) sad: sin credencial → error y cero fetch', async () => {
      contextSpy.mockReturnValue({ ...CONTEXT } as any);
      const { tools } = buildTools();

      const answer = await run(tools, 'analyze_report', {
        report_id: 'sales-summary',
      });

      expect(answer.error).toContain('No hay credencial');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('(c) 403 del endpoint → error guiado de permiso, sin reintento', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ message: 'Forbidden' }, 403),
      );
      const { tools } = buildTools();

      const answer = await run(tools, 'analyze_report', {
        report_id: 'profit-loss',
      });

      expect(answer.error).toContain('No se pudo generar el reporte');
      expect(JSON.stringify(answer)).not.toMatch(/403|Forbidden/);
      expect(answer.next_step).toContain('no tiene permiso');
    });
  });

  // ─── A-1 export_report ────────────────────────────────────────────
  describe('export_report', () => {
    it('(b) happy: sube el binario y devuelve enlace con TTL', async () => {
      fetchMock.mockResolvedValueOnce(
        binaryResponse(Buffer.alloc(2048, 7)),
      );
      const { deps, tools } = buildTools();

      const answer = await run(tools, 'export_report', {
        report_id: 'sales-summary',
        date_from: '2026-08-01',
        date_to: '2026-08-31',
      });

      expect(answer).toEqual({
        report: 'Resumen de ventas',
        report_id: 'sales-summary',
        file_name: 'sales-summary-2026-08-01-a-2026-08-31.xlsx',
        size_kb: 2,
        s3_key: expect.stringMatching(
          /^vexi-reports\/stores\/7\/.+\.xlsx$/,
        ),
        download_url: 'https://s3.test/presigned/sales-summary.xlsx',
        expires_in_minutes: 15,
        note: expect.stringContaining('vence en 15 minutos'),
      });
      expect(deps.s3.uploadFile).toHaveBeenCalledTimes(1);
      // Lo que se devuelve como s3_key es exactamente lo que se subió:
      // el bloque file lo referencia y la URL firmada jamás se persiste.
      expect(deps.s3.uploadFile.mock.calls[0][1]).toBe(answer.s3_key);
      expect(answer.note).toContain('vex_render_file');
      const calledUrl = String(fetchMock.mock.calls[0][0]);
      expect(calledUrl).toContain('store/analytics/sales/export');
      expect(fetchMock.mock.calls[0][1].headers.Accept).toContain(
        'spreadsheetml.sheet',
      );
    });

    it('(c) reporte sin export → {error, next_step} guiado, cero fetch', async () => {
      const { deps, tools } = buildTools();

      // overview-summary existe en el catálogo pero no tiene exportEndpoint.
      const answer = await run(tools, 'export_report', {
        report_id: 'overview-summary',
      });

      expect(answer).toEqual({
        error: expect.stringContaining('no tiene descarga XLSX'),
        next_step: expect.stringContaining('analyze_report'),
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });

    it('FV2 · TV2: descarga los reportes de nómina con su exportación existente', async () => {
      fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.alloc(1024, 7)));
      const { tools } = buildTools();

      const answer = await run(tools, 'export_report', {
        report_id: 'payroll-summary',
        date_from: '2026-06-01',
        date_to: '2026-06-30',
      });

      expect(answer.report).toBe('Resumen de nómina');
      expect(String(fetchMock.mock.calls[0][0])).toContain(
        'store/reports/payroll/summary/export?date_from=2026-06-01&date_to=2026-06-30',
      );
    });

    it('FV2 · TV2: un reporte sin exportación sigue guiando, sin archivo inventado', async () => {
      const { deps, tools } = buildTools();
      const answer = await run(tools, 'export_report', { report_id: 'inventory-overview' });
      expect(answer.error).toContain('no tiene descarga XLSX');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });

    describe('reportes contables: por periodo fiscal, contra el DTO real', () => {
      const month = (id: number, name: string, start: string, end: string) => ({
        id,
        name,
        start_date: `${start}T00:00:00.000Z`,
        end_date: `${end}T00:00:00.000Z`,
      });
      const PERIODS = [
        month(12, 'Diciembre 2026', '2026-12-01', '2026-12-31'),
        month(11, 'Noviembre 2026', '2026-11-01', '2026-11-30'),
      ];
      const CASH = { id: 900, code: '110505', name: 'Caja general', accepts_entries: true };
      const pipe = new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      });
      const validate = (url: URL, metatype: any) =>
        pipe.transform(Object.fromEntries(url.searchParams), { type: 'query', metatype });

      /** Responde como los endpoints: valida cada consulta con su DTO. */
      let received: any;
      const serve = (accounts: unknown[] = [CASH], periods: unknown[] = PERIODS) => {
        received = undefined;
        fetchMock.mockImplementation(async (url: URL) => {
          if (url.pathname.endsWith('/fiscal-periods')) return jsonResponse({ data: periods });
          if (url.pathname.endsWith('/chart-of-accounts')) {
            await validate(url, QueryAccountDto);
            return jsonResponse({ data: accounts });
          }
          received = await validate(url, ReportQueryDto);
          return binaryResponse(Buffer.alloc(1024, 7));
        });
      };
      const ask = (args: Record<string, any>) => run(buildTools().tools, 'export_report', args);
      const NOVEMBER = { date_from: '2026-11-01', date_to: '2026-11-30' };

      it.each(['trial-balance', 'income-statement'])('%s: envía el periodo y las fechas', async (id) => {
        serve();
        const answer = await ask({ report_id: id, ...NOVEMBER });
        expect(answer.error).toBeUndefined();
        expect(answer.s3_key).toContain(id);
        expect(received).toMatchObject({ fiscal_period_id: 11, ...NOVEMBER });
        expect(answer.cubre).toEqual({
          fiscal_period: 'Noviembre 2026',
          desde: '2026-11-01',
          hasta: '2026-11-30',
        });
      });

      it('balance general: acumulado al cierre, dice el corte real', async () => {
        serve();
        const answer = await ask({
          report_id: 'balance-sheet',
          date_from: '2026-01-01',
          date_to: '2026-11-15',
        });
        expect(received.fiscal_period_id).toBe(11);
        expect(received.date_to).toBeUndefined();
        expect(answer.cubre).toEqual({ fiscal_period: 'Noviembre 2026', corte: '2026-11-30' });
        expect(answer.file_name).toBe('balance-sheet-corte-2026-11-30.xlsx');
      });

      it('libro mayor: resuelve la cuenta por su código', async () => {
        serve();
        const answer = await ask({
          report_id: 'general-ledger',
          account_code: '110505',
          ...NOVEMBER,
        });
        expect(received).toMatchObject({ fiscal_period_id: 11, account_id: 900 });
        expect(answer.cubre.cuenta).toBe('110505 Caja general');
      });

      it('libro mayor sin cuenta: la pide, sin tocar la red', async () => {
        serve();
        const answer = await ask({ report_id: 'general-ledger', ...NOVEMBER });
        expect(answer.next_step).toContain('account_code');
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it.each([
        ['que no existe', [{ ...CASH, id: 1, code: '11050501' }], 'No existe la cuenta'],
        ['que agrupa otras', [{ ...CASH, accepts_entries: false }], 'agrupa otras'],
      ])('libro mayor con una cuenta %s: no descarga', async (_name, accounts, message) => {
        serve(accounts);
        const answer = await ask({
          report_id: 'general-ledger',
          account_code: '110505',
          ...NOVEMBER,
        });
        expect(answer.error).toContain(message);
        expect(received).toBeUndefined();
      });

      it('un rango de varios periodos no sale incompleto en silencio', async () => {
        serve();
        const answer = await ask({
          report_id: 'income-statement',
          date_from: '2026-11-01',
          date_to: '2026-12-31',
        });
        expect(answer.error).toContain('más de un periodo');
        expect(answer.next_step).toContain('Noviembre 2026 (2026-11-01 a 2026-11-30)');
        expect(received).toBeUndefined();
      });

      it('fechas sin periodo, o tienda sin periodos: lo dice y no descarga', async () => {
        serve();
        const outside = await ask({ report_id: 'trial-balance', date_to: '2025-03-31' });
        expect(outside.error).toContain('Ningún periodo fiscal cubre 2025-03-31');
        serve([CASH], []);
        const none = await ask({ report_id: 'trial-balance', ...NOVEMBER });
        expect(none.error).toContain('no tiene periodos fiscales');
        expect(received).toBeUndefined();
      });

      it('sin permiso para los periodos: lo explica', async () => {
        fetchMock.mockResolvedValue(jsonResponse({ message: 'Forbidden' }, 403));
        const answer = await ask({ report_id: 'trial-balance', ...NOVEMBER });
        expect(answer.next_step).toContain('no tiene permiso');
      });

      it('analyze_report manda a la herramienta que sí los lee', async () => {
        const answer = await run(buildTools().tools, 'analyze_report', {
          report_id: 'trial-balance',
          ...NOVEMBER,
        });
        expect(answer.next_step).toContain('get_trial_balance');
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('balance general: no promete cortar en la fecha pedida', async () => {
        const answer = await run(buildTools().tools, 'analyze_report', {
          report_id: 'balance-sheet',
          date_to: '2026-11-15',
        });
        expect(answer.next_step).toContain('get_balance_sheet');
        expect(answer.next_step).toContain('cierre del periodo fiscal');
        expect(answer.next_step).not.toContain('mismas fechas');
      });
    });

    it('(a) sad: report_id desconocido → error y cero fetch', async () => {
      const { tools } = buildTools();

      const answer = await run(tools, 'export_report', {
        report_id: 'no-existe',
      });

      expect(answer.error).toContain('No conozco un reporte');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('(c) export vacío → error guiado de rango, sin subir a S3', async () => {
      fetchMock.mockResolvedValueOnce(binaryResponse(Buffer.alloc(0)));
      const { deps, tools } = buildTools();

      const answer = await run(tools, 'export_report', {
        report_id: 'sales-summary',
      });

      expect(answer.error).toContain('salió vacío');
      expect(answer.next_step).toContain('otro periodo');
      expect(deps.s3.uploadFile).not.toHaveBeenCalled();
    });
  });
});

/**
 * FV2 · TV2: `export_report` reusa el registro del frontend
 * (`report-registry.ts`), no lo reinventa. Para los reportes contables,
 * fiscales y de nómina, el catálogo del backend exporta exactamente lo que el
 * registro declara: mismo endpoint cuando hay botón, ninguno cuando no.
 */
describe('reporting.tools · catálogo = report-registry (contable, fiscal y nómina)', () => {
  const REGISTRY = join(
    __dirname,
    '../../../../../frontend/src/app/private/modules/store/reports/config/report-registry.ts',
  );
  const text = readFileSync(REGISTRY, 'utf8');

  /** id → { category, exportEndpoint } de cada entrada del registro. */
  function registryEntries() {
    const entries = new Map<string, { category: string; exportEndpoint: string | null }>();
    const blocks = text.split(/\n\s*id: '/).slice(1);
    for (const block of blocks) {
      const id = block.slice(0, block.indexOf("'"));
      const category = /category: '([^']+)'/.exec(block)?.[1];
      if (!category) continue;
      const exportEndpoint = /exportEndpoint: '([^']+)'/.exec(block)?.[1] ?? null;
      entries.set(id, { category, exportEndpoint });
    }
    return entries;
  }

  it('cada reporte contable, fiscal y de nómina del catálogo exporta lo mismo que el registro', () => {
    const entries = registryEntries();
    const checked = [...entries.entries()].filter(
      ([id, e]) => ['accounting', 'financial', 'payroll'].includes(e.category) && id in REPORT_CATALOG,
    );
    expect(checked.map(([id]) => id)).toEqual(
      expect.arrayContaining(['trial-balance', 'tax-summary', 'payroll-summary', 'payroll-by-employee', 'payroll-provisions']),
    );
    const mismatches = checked
      .filter(([id, e]) => (REPORT_CATALOG[id].export ?? null) !== e.exportEndpoint)
      .map(([id, e]) => `${id}: registro=${e.exportEndpoint} catálogo=${REPORT_CATALOG[id].export ?? null}`);
    expect(mismatches).toEqual([]);
  });
});
