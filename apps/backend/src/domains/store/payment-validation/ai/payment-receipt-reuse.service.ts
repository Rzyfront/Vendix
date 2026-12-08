import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { PaymentSourceType, ReceiptReading } from '../payment-validation.types';
import { normalizeReference } from '../services/payment-scoring';
import { buildReuseSummary, ReuseReason, ReuseSummary } from './payment-ai-signals';

/** Referencia mínima para considerarla huella (H9). */
export const MIN_REFERENCE_LENGTH = 4;

/**
 * Huellas de comprobantes y detección de reutilización (S6, H9). Es una regla,
 * no IA: mismo archivo (sha256) o misma referencia normalizada con el mismo
 * valor en otro pago de la MISMA tienda. Todas las consultas van con
 * `StorePrismaService` y el `store_id` del contexto.
 */
@Injectable()
export class PaymentReceiptReuseService {
  constructor(private readonly prisma: StorePrismaService) {}

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  /** Guarda o actualiza la huella de un comprobante leído. */
  async record(source: { type: PaymentSourceType; id: number }, sha: string, reading: ReceiptReading): Promise<void> {
    const storeId = this.storeId();
    const referenceNorm = normalizeReference(reading.reference).slice(0, 120) || null;
    const data = { reference_norm: referenceNorm, amount: reading.amount ?? null };
    const existing = await this.prisma.payment_receipt_fingerprints.findFirst({
      where: { store_id: storeId, source_type: source.type, source_id: source.id, receipt_sha256: sha },
      select: { id: true },
    });
    if (existing) {
      await this.prisma.payment_receipt_fingerprints.update({ where: { id: existing.id }, data });
      return;
    }
    await this.prisma.payment_receipt_fingerprints.create({
      data: { store_id: storeId, source_type: source.type, source_id: source.id, receipt_sha256: sha, ...data },
    });
  }

  /** ¿Otro pago de la tienda usó el mismo archivo, o la misma referencia con el mismo valor? */
  async find(source: { type: PaymentSourceType; id: number }, sha: string, reading: ReceiptReading | null): Promise<ReuseSummary> {
    const storeId = this.storeId();
    const referenceNorm = normalizeReference(reading?.reference);
    const byReference =
      referenceNorm.length >= MIN_REFERENCE_LENGTH && reading?.amount != null
        ? [{ reference_norm: referenceNorm, amount: reading.amount }]
        : [];
    const rows = (await this.prisma.payment_receipt_fingerprints.findMany({
      where: { store_id: storeId, OR: [{ receipt_sha256: sha }, ...byReference] },
      select: { source_type: true, source_id: true, receipt_sha256: true },
      orderBy: { id: 'asc' },
      take: 50,
    })) as Array<{ source_type: string; source_id: number; receipt_sha256: string }>;

    const seen = new Set<string>();
    const matches: Array<{ ref: string; reason: ReuseReason }> = [];
    for (const row of rows) {
      if (row.source_type === source.type && row.source_id === source.id) continue;
      const reason: ReuseReason = row.receipt_sha256 === sha ? 'same_image' : 'same_reference_amount';
      const ref = `${row.source_type}:${row.source_id}`;
      const key = `${ref}|${reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ ref, reason });
    }
    return buildReuseSummary(matches);
  }
}
