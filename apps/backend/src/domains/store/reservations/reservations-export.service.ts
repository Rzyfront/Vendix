import { Injectable } from '@nestjs/common';
import type {
  ReportColumn,
  ReportSheet,
} from '@common/reports/report-column.types';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ExportBookingsQueryDto } from './dto/export-bookings-query.dto';

/** QUI-975 — Spanish labels for the export (matches the UI labels). */
export const BOOKING_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmada',
  arriving: 'En sala',
  attending: 'Atendiendo',
  in_progress: 'En progreso',
  completed: 'Completada',
  cancelled: 'Cancelada',
  no_show: 'No asistió',
};

/** QUI-975 — Spanish labels for the export channels. */
const BOOKING_CHANNEL_LABELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Ecommerce',
  whatsapp: 'WhatsApp',
  agent: 'Agente AI',
  marketplace: 'Marketplace',
};

/**
 * Column catalog of the reservations XLSX (vendix-report-xlsx: the format
 * lives here, the dataset stays raw).
 *
 * `Fecha` is a REAL Excel date (H6). `bookings.date` is a `@db.Date` business
 * date materialized at UTC midnight, so its calendar day is read in UTC: the
 * store timezone would walk it back a day west of UTC (Bogota → day before).
 */
const BOOKING_EXPORT_COLUMNS: ReportColumn[] = [
  { key: 'booking_number', header: 'Número', type: 'text', width: 22 },
  { key: 'date', header: 'Fecha', type: 'date', tz: 'UTC', width: 13 },
  { key: 'start_time', header: 'Inicio', type: 'text', width: 9 },
  { key: 'end_time', header: 'Fin', type: 'text', width: 9 },
  { key: 'service_name', header: 'Servicio', type: 'text', width: 28 },
  { key: 'provider_name', header: 'Profesional', type: 'text', width: 22 },
  { key: 'customer_name', header: 'Cliente', type: 'text', width: 26 },
  { key: 'customer_phone', header: 'Teléfono', type: 'text', width: 16 },
  { key: 'status', header: 'Estado', type: 'text', width: 14 },
  { key: 'channel', header: 'Canal', type: 'text', width: 12 },
  { key: 'order_number', header: 'Orden', type: 'text', width: 16 },
  { key: 'total', header: 'Valor', type: 'currency', width: 14 },
];

/** Raw export row — instants and Decimals unformatted (vendix-report-xlsx R3). */
export interface BookingExportRow {
  booking_number: string;
  date: Date;
  start_time: string;
  end_time: string;
  service_name: string;
  provider_name: string;
  customer_first_name: string;
  customer_last_name: string;
  customer_phone: string;
  status: string;
  channel: string;
  order_number: string;
  total: number;
}

@Injectable()
export class ReservationsExportService {
  /**
   * Explicit dataset cap: the export reads the FULL range (never the
   * visible page) up to this many rows.
   */
  static readonly EXPORT_ROW_LIMIT = 10000;

  constructor(private readonly prisma: StorePrismaService) {}

  async getExportRows(
    query: ExportBookingsQueryDto,
  ): Promise<{ rows: BookingExportRow[]; truncated: boolean }> {
    const { status, provider_id, product_id, date_from, date_to } = query;

    const rows = await this.prisma.bookings.findMany({
      // `bookings.date` is a `@db.Date` business date (UTC midnight), so
      // the YYYY-MM-DD filters compare in the same naive space — no
      // store-TZ instant resolution applies here (date-only rule).
      where: {
        ...(status && { status }),
        ...(provider_id && { provider_id }),
        ...(product_id && { product_id }),
        ...((date_from || date_to) && {
          date: {
            ...(date_from && { gte: new Date(date_from) }),
            ...(date_to && { lte: new Date(date_to) }),
          },
        }),
      },
      select: {
        booking_number: true,
        date: true,
        start_time: true,
        end_time: true,
        status: true,
        channel: true,
        product: { select: { name: true } },
        provider: {
          select: {
            display_name: true,
            employee: { select: { first_name: true } },
            user: { select: { first_name: true } },
          },
        },
        customer: {
          select: { first_name: true, last_name: true, phone: true },
        },
        order: { select: { order_number: true, grand_total: true } },
      },
      orderBy: [{ date: 'asc' }, { start_time: 'asc' }],
      take: ReservationsExportService.EXPORT_ROW_LIMIT + 1,
    });

    const truncated = rows.length > ReservationsExportService.EXPORT_ROW_LIMIT;
    const page = truncated
      ? rows.slice(0, ReservationsExportService.EXPORT_ROW_LIMIT)
      : rows;

    return {
      rows: page.map((b) => ({
        booking_number: b.booking_number,
        date: b.date,
        start_time: b.start_time,
        end_time: b.end_time,
        service_name: b.product?.name ?? '',
        provider_name:
          b.provider?.display_name?.trim() ||
          b.provider?.user?.first_name?.trim() ||
          b.provider?.employee?.first_name?.trim() ||
          '',
        customer_first_name: b.customer?.first_name?.trim() ?? '',
        customer_last_name: b.customer?.last_name?.trim() ?? '',
        customer_phone: b.customer?.phone ?? '',
        status: b.status,
        channel: b.channel,
        order_number: b.order?.order_number ?? '',
        total: b.order?.grand_total != null ? Number(b.order.grand_total) : 0,
      })),
      truncated,
    };
  }

  /** Builds the `Reservas` worksheet from the raw export rows. */
  toSheet(rows: BookingExportRow[], tz: string): ReportSheet {
    return {
      name: 'Reservas',
      columns: BOOKING_EXPORT_COLUMNS,
      rows: rows.map((r) => ({
        ...r,
        customer_name:
          `${r.customer_first_name} ${r.customer_last_name}`.trim() ||
          'Sin cliente',
        status: BOOKING_STATUS_LABELS[r.status] ?? r.status,
        channel: BOOKING_CHANNEL_LABELS[r.channel] ?? r.channel,
      })),
      tz,
    };
  }
}
