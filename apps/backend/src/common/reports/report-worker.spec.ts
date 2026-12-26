import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workbook } from 'exceljs';
import { buildReportBuffer, ReportBuilder, toTransferable } from './report-builder';
import type { ReportWorkbookInput } from './report-column.types';
import { buildInWorker } from './report-worker';

const input = (rows: number): ReportWorkbookInput => ({
  sheets: [
    {
      name: 'Órdenes',
      tz: 'America/Bogota',
      columns: [
        { key: 'text', header: 'Texto', type: 'text' },
        { key: 'number', header: 'Número', type: 'number' },
        { key: 'decimal', header: 'Decimal', type: 'currency' },
        { key: 'percent', header: 'Porcentaje', type: 'percent' },
        { key: 'date', header: 'Fecha', type: 'date' },
        { key: 'datetime', header: 'Fecha y hora', type: 'datetime' },
        { key: 'due', header: 'Vence', type: 'date-only' },
        { key: 'missing', header: 'Vacía', type: 'text' },
      ],
      rows: Array.from({ length: rows }, (_, i) => ({
        text: i % 3 ? `Cliente ${i}` : i,
        number: i % 2 ? String(i) : BigInt(i),
        // Un Decimal de Prisma: su método no puede cruzar a otro hilo.
        decimal: { toNumber: () => i / 3 },
        percent: 'no es número',
        date: new Date(Date.UTC(2026, 0, 1, 3, i)),
        datetime: new Date(Date.UTC(2026, 0, 1, 3, i)).toISOString(),
        due: new Date(Date.UTC(2026, 0, 1 + (i % 28))),
        missing: i % 2 ? undefined : null,
        ignored: () => 'nunca viaja',
      })),
      totals: { text: 'Total', decimal: { toNumber: () => 99.5 } },
    },
  ],
});

const dump = async (buffer: Buffer) => {
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer as never);
  const out: unknown[] = [];
  workbook.eachSheet((sheet) => {
    out.push(sheet.name, sheet.views, sheet.autoFilter, sheet.columns.map((c) => c.width));
    sheet.eachRow({ includeEmpty: true }, (row) =>
      row.eachCell({ includeEmpty: true }, (cell) => out.push([cell.address, cell.value, cell.style])),
    );
  });
  return out;
};

describe('Excel en otro hilo (QUI-1396)', () => {
  let dir: string;
  const script = (code: string) => {
    const file = join(dir, `w${Math.random()}.js`);
    writeFileSync(file, `const { parentPort, workerData } = require('node:worker_threads');${code}`);
    return file;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'report-worker-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('lo que cruza al otro hilo produce el mismo archivo, celda por celda', async () => {
    const direct = await new ReportBuilder().build(input(40));
    const crossed = await new ReportBuilder().build(structuredClone(toTransferable(input(40))));
    expect(await dump(crossed)).toEqual(await dump(direct));
  });

  it('devuelve los bytes que armó el otro hilo', async () => {
    const file = script(`parentPort.postMessage(Buffer.from(workerData.sheets[0].name))`);
    expect((await buildInWorker(toTransferable(input(1)), file))?.toString()).toBe('Órdenes');
  });

  it('arma uno a la vez', async () => {
    const file = script(`const s = Date.now(); setTimeout(() => parentPort.postMessage(Buffer.from(s + ',' + Date.now())), 60)`);
    const [a, b] = (
      await Promise.all([1, 2].map(() => buildInWorker(toTransferable(input(1)), file)))
    ).map((buffer) => buffer!.toString().split(',').map(Number));
    expect(b[0]).toBeGreaterThanOrEqual(a[1]);
  });

  it.each([
    ['falla', `throw new Error('sin memoria')`],
    ['termina sin responder', `process.exit(0)`],
  ])('si el hilo %s avisa con null y el siguiente reporte sale', async (_, code) => {
    expect(await buildInWorker(toTransferable(input(1)), script(code))).toBeNull();
    expect(await buildInWorker(toTransferable(input(1)), script(`parentPort.postMessage(Buffer.from('ok'))`))).not.toBeNull();
  });

  it('un hilo que no responde se termina con error y el siguiente Excel sale', async () => {
    const hung = buildInWorker(toTransferable(input(1)), script(`for (;;);`), 500);
    const next = buildInWorker(toTransferable(input(1)), script(`parentPort.postMessage(Buffer.from('ok'))`));
    await expect(hung).rejects.toMatchObject({ errorCode: 'REPORT_EXPORT_TIMEOUT' });
    expect((await next)?.toString()).toBe('ok');
  });

  it('un reporte grande sin el archivo compilado sale igual', async () => {
    const large = input(1300);
    expect(await dump(await buildReportBuffer(large))).toEqual(
      await dump(await new ReportBuilder().build(large)),
    );
  });

  it('un dato inválido da el mismo error de siempre', async () => {
    const bad = input(1300);
    bad.sheets[0].rows[5].date = 'no es fecha';
    const direct = await new ReportBuilder().build(bad).catch((e: Error) => e.message);
    await expect(buildReportBuffer(bad)).rejects.toThrow(direct as string);
  });
});
