import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import {
  resolveLocalDateRange,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { PaymentNoticesQueryDto } from '../dto/payment-center-query.dto';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * Campos que se leen de un aviso. Nunca `raw_bucket`, `raw_key` ni contenido
 * del correo (asunto, cuerpo, remitente): no se seleccionan.
 */
const NOTICE_SELECT = {
  id: true,
  status: true,
  bank: true,
  amount: true,
  currency: true,
  occurred_at: true,
  destination_account_last4: true,
  payer_name: true,
  reference: true,
  parse_status: true,
  signature_method: true,
  signature_verified: true,
  forwarder_authorized: true,
  status_reason: true,
  received_at: true,
  use: { select: { source_type: true, source_id: true, used_at: true } },
} as const;

const toIso = (v: unknown): string | null =>
  v ? (v instanceof Date ? v : new Date(v as string)).toISOString() : null;

/** Bandeja de avisos del banco (solo lectura). */
@Injectable()
export class PaymentNoticesQueryService {
  constructor(private readonly prisma: StorePrismaService) {}

  private getStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  async list(query: PaymentNoticesQueryDto) {
    const storeId = this.getStoreId();
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit) || DEFAULT_LIMIT));

    const where: Record<string, unknown> = { store_id: storeId };
    if (query.status?.length) where.status = { in: query.status };
    if (query.bank?.length) where.bank = { in: query.bank };

    if (query.date_from || query.date_to) {
      const tz = await resolveStoreTimezone(this.prisma, storeId);
      const received: Record<string, Date> = {};
      if (query.date_from) {
        received.gte = resolveLocalDateRange({ date_from: query.date_from, date_to: query.date_from }, tz).startDate;
      }
      if (query.date_to) {
        received.lte = resolveLocalDateRange({ date_from: query.date_to, date_to: query.date_to }, tz).endDate;
      }
      where.received_at = received;
    }

    const amount: Record<string, number> = {};
    if (query.amount_min !== undefined) amount.gte = query.amount_min;
    if (query.amount_max !== undefined) amount.lte = query.amount_max;
    if (Object.keys(amount).length) where.amount = amount;

    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { payer_name: { contains: search, mode: 'insensitive' } },
        { reference: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      this.prisma.bank_payment_notices.findMany({
        where,
        select: NOTICE_SELECT,
        orderBy: [{ received_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.bank_payment_notices.count({ where }),
    ]);
    return { data: (rows as any[]).map((r) => this.toView(r)), total, page, limit };
  }

  async detail(id: number) {
    const storeId = this.getStoreId();
    const row = await this.prisma.bank_payment_notices.findFirst({
      where: { id, store_id: storeId },
      select: NOTICE_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_FOUND);
    return this.toView(row);
  }

  private toView(r: any) {
    // Un aviso descartado no es un aviso bancario: solo estado, motivo y fecha.
    if (r.status === 'discarded') {
      return {
        id: r.id,
        status: r.status,
        reason: r.status_reason ?? null,
        received_at: toIso(r.received_at),
      };
    }
    return {
      id: r.id,
      status: r.status,
      bank: r.bank ?? null,
      amount: r.amount != null ? Number(r.amount) : null,
      currency: r.currency ?? null,
      occurred_at: toIso(r.occurred_at),
      destination_account_last4: r.destination_account_last4 ?? null,
      payer_name: r.payer_name ?? null,
      reference: r.reference ?? null,
      parse_status: r.parse_status,
      // Formato desconocido: solo sugerencia, nunca valida solo.
      suggestion_only: r.parse_status === 'unrecognized',
      trust: {
        signature_method: r.signature_method,
        signature_verified: !!r.signature_verified,
        forwarder_authorized: !!r.forwarder_authorized,
        reason: r.status_reason ?? null,
      },
      received_at: toIso(r.received_at),
      used_by: r.use
        ? { payment_ref: `${r.use.source_type}:${r.use.source_id}`, used_at: toIso(r.use.used_at) }
        : null,
    };
  }
}
