import { Workbook, ValueType } from 'exceljs';
import { buildReportBuffer } from '@common/reports/report-builder';
import {
  BookingExportRow,
  ReservationsExportService,
} from './reservations-export.service';

/** QUI-975 — export dataset: full range, filters, raw values. */
describe('ReservationsExportService.getExportRows (QUI-975)', () => {
  const row = (overrides: any = {}) => ({
    booking_number: 'RSV-1',
    date: new Date('2026-11-02T00:00:00.000Z'),
    start_time: '08:00',
    end_time: '08:30',
    status: 'confirmed',
    channel: 'pos',
    product: { name: 'Corte' },
    provider: { display_name: 'Juan Perez', employee: { first_name: 'Juan' } },
    customer: { first_name: 'Ana', last_name: 'Ruiz', phone: '3001112233' },
    order: { order_number: 'O-9', grand_total: '25000.00' },
    ...overrides,
  });

  function buildService(rows: any[]) {
    const prisma: any = {
      bookings: { findMany: jest.fn().mockResolvedValue(rows) },
    };
    return { service: new ReservationsExportService(prisma), prisma };
  }

  it('maps one row per booking with raw values', async () => {
    const { service, prisma } = buildService([row()]);
    const { rows, truncated } = await service.getExportRows({} as any);
    expect(truncated).toBe(false);
    expect(rows).toEqual([
      {
        booking_number: 'RSV-1',
        date: new Date('2026-11-02T00:00:00.000Z'),
        start_time: '08:00',
        end_time: '08:30',
        service_name: 'Corte',
        provider_name: 'Juan Perez',
        customer_first_name: 'Ana',
        customer_last_name: 'Ruiz',
        customer_phone: '3001112233',
        status: 'confirmed',
        channel: 'pos',
        order_number: 'O-9',
        total: 25000,
      },
    ]);
    expect(prisma.bookings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
        take: ReservationsExportService.EXPORT_ROW_LIMIT + 1,
      }),
    );
  });

  it('applies status/provider/product/date filters', async () => {
    const { service, prisma } = buildService([]);
    await service.getExportRows({
      status: 'pending',
      provider_id: 5,
      product_id: 10,
      date_from: '2026-11-01',
      date_to: '2026-11-07',
    } as any);
    expect(prisma.bookings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'pending',
          provider_id: 5,
          product_id: 10,
          date: {
            gte: new Date('2026-11-01'),
            lte: new Date('2026-11-07'),
          },
        },
      }),
    );
  });

  it('flags truncation past the explicit row limit', async () => {
    const many = Array.from(
      { length: ReservationsExportService.EXPORT_ROW_LIMIT + 1 },
      (_, i) => row({ booking_number: `RSV-${i}` }),
    );
    const { service } = buildService(many);
    const { rows, truncated } = await service.getExportRows({} as any);
    expect(truncated).toBe(true);
    expect(rows).toHaveLength(ReservationsExportService.EXPORT_ROW_LIMIT);
  });

  it('leaves blanks for bookings without provider/customer/order', async () => {
    const { service } = buildService([
      row({ provider: null, customer: null, order: null }),
    ]);
    const { rows } = await service.getExportRows({} as any);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        provider_name: '',
        customer_first_name: '',
        customer_last_name: '',
        customer_phone: '',
        order_number: '',
        total: 0,
      }),
    );
  });

  it('falls back to the employee first name when display_name is blank', async () => {
    const { service } = buildService([
      row({
        provider: { display_name: '  ', employee: { first_name: 'Juan' } },
      }),
    ]);
    const { rows } = await service.getExportRows({} as any);
    expect(rows[0].provider_name).toBe('Juan');
  });
});

/** QUI-975 (H6) — the XLSX sheet: real Excel date cells, Spanish labels. */
describe('ReservationsExportService.toSheet (QUI-975)', () => {
  const exportRow = (
    overrides: Partial<BookingExportRow> = {},
  ): BookingExportRow => ({
    booking_number: 'BKG-20261126-0001',
    // `bookings.date` is `@db.Date`: Prisma materializes it at UTC midnight.
    date: new Date('2026-11-26T00:00:00.000Z'),
    start_time: '10:00',
    end_time: '11:00',
    service_name: 'Limpieza Facial Profunda',
    provider_name: 'Laura',
    customer_first_name: 'María José',
    customer_last_name: "D'Alessandro",
    customer_phone: '3995550142',
    status: 'cancelled',
    channel: 'pos',
    order_number: 'ORD2611170001',
    total: 72900,
    ...overrides,
  });

  async function renderSheet(rows: BookingExportRow[], tz: string) {
    const service = new ReservationsExportService({} as any);
    const buffer = await buildReportBuffer({
      sheets: [service.toSheet(rows, tz)],
    });
    const workbook = new Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const ws = workbook.getWorksheet('Reservas');
    expect(ws).toBeDefined();
    return ws!;
  }

  it('writes Fecha as a real Excel date (dd/mm/yyyy) on the booking day, with no TZ shift', async () => {
    // America/Bogota is UTC-5: reading the UTC-midnight business date as a
    // store-local instant would land on 2026-11-25.
    const ws = await renderSheet([exportRow()], 'America/Bogota');
    expect(ws.getRow(1).getCell(2).value).toBe('Fecha');

    const dateCell = ws.getRow(2).getCell(2);
    expect(dateCell.type).toBe(ValueType.Date);
    expect(dateCell.value instanceof Date).toBe(true);
    const cellDate = dateCell.value as Date;
    expect(cellDate.getUTCFullYear()).toBe(2026);
    expect(cellDate.getUTCMonth()).toBe(10); // November (0-based)
    expect(cellDate.getUTCDate()).toBe(26);
    expect(dateCell.numFmt).toBe('dd/mm/yyyy');
  });

  it('keeps the booking day for a store east of UTC too', async () => {
    const ws = await renderSheet(
      [exportRow({ date: new Date('2026-01-01T00:00:00.000Z') })],
      'Asia/Tokyo',
    );
    const cellDate = ws.getRow(2).getCell(2).value as Date;
    expect(cellDate.getUTCFullYear()).toBe(2026);
    expect(cellDate.getUTCMonth()).toBe(0);
    expect(cellDate.getUTCDate()).toBe(1);
  });

  it('keeps the rest of the row: Spanish labels, joined customer and numeric Valor', async () => {
    const ws = await renderSheet(
      [exportRow(), exportRow({ customer_first_name: '', customer_last_name: '' })],
      'America/Bogota',
    );
    const header = (ws.getRow(1).values as unknown[]).slice(1);
    expect(header).toEqual([
      'Número',
      'Fecha',
      'Inicio',
      'Fin',
      'Servicio',
      'Profesional',
      'Cliente',
      'Teléfono',
      'Estado',
      'Canal',
      'Orden',
      'Valor',
    ]);
    const row = ws.getRow(2);
    expect(row.getCell(7).value).toBe("María José D'Alessandro");
    expect(row.getCell(8).value).toBe('3995550142');
    expect(row.getCell(9).value).toBe('Cancelada');
    expect(row.getCell(10).value).toBe('POS');
    expect(row.getCell(12).value).toBe(72900);
    expect(row.getCell(12).numFmt).toBe('#,##0.00');
    expect(ws.getRow(3).getCell(7).value).toBe('Sin cliente');
  });
});
