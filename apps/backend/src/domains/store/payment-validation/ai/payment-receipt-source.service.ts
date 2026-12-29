import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { PaymentSourceType } from '../payment-validation.types';

/** Comprobante de un pago validable (origen y llave S3). */
export interface PaymentReceiptInfo {
  source_type: PaymentSourceType;
  source_id: number;
  /** Llave S3 del comprobante; null si el cliente no subió ninguno. */
  key: string | null;
  uploaded_at: Date | null;
}

export type ReceiptRef = { source_type: PaymentSourceType; source_id: number };

/**
 * Dónde está el comprobante de cada origen (QUI-1197 F4):
 * - `order_payment`: `payments.receipt_s3_key` / `receipt_uploaded_at`;
 * - `payment_request`: `transfer_receipt_s3_key` / `transfer_submitted_at`.
 * Todo con `StorePrismaService`: nunca cruza tiendas.
 */
@Injectable()
export class PaymentReceiptSourceService {
  constructor(private readonly prisma: StorePrismaService) {}

  async load(ref: ReceiptRef): Promise<PaymentReceiptInfo> {
    if (ref.source_type === 'order_payment') {
      const storeId = RequestContextService.getStoreId();
      const row = await this.prisma.payments.findFirst({
        where: { id: ref.source_id, ...(storeId ? { orders: { store_id: storeId } } : {}) },
        select: { id: true, receipt_s3_key: true, receipt_uploaded_at: true },
      });
      if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
      return this.toInfo(ref, row.receipt_s3_key, row.receipt_uploaded_at);
    }
    // Los demás orígenes no guardan comprobante.
    if (ref.source_type !== 'payment_request') return this.toInfo(ref, null, null);
    const row = await this.prisma.payment_requests.findFirst({
      where: { id: ref.source_id },
      select: { id: true, transfer_receipt_s3_key: true, transfer_submitted_at: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    return this.toInfo(ref, row.transfer_receipt_s3_key, row.transfer_submitted_at);
  }

  /** Varios pagos a la vez (barrido): una consulta por origen. Clave del mapa: `type:id`. */
  async loadMany(refs: ReceiptRef[]): Promise<Map<string, PaymentReceiptInfo>> {
    const result = new Map<string, PaymentReceiptInfo>();
    const orderIds = refs.filter((r) => r.source_type === 'order_payment').map((r) => r.source_id);
    const requestIds = refs.filter((r) => r.source_type === 'payment_request').map((r) => r.source_id);
    const storeId = RequestContextService.getStoreId();
    if (orderIds.length) {
      const rows = (await this.prisma.payments.findMany({
        where: { id: { in: orderIds }, ...(storeId ? { orders: { store_id: storeId } } : {}) },
        select: { id: true, receipt_s3_key: true, receipt_uploaded_at: true },
      })) as Array<{ id: number; receipt_s3_key: string | null; receipt_uploaded_at: Date | null }>;
      for (const row of rows) {
        const info = this.toInfo({ source_type: 'order_payment', source_id: row.id }, row.receipt_s3_key, row.receipt_uploaded_at);
        result.set(`order_payment:${row.id}`, info);
      }
    }
    if (requestIds.length) {
      const rows = (await this.prisma.payment_requests.findMany({
        where: { id: { in: requestIds } },
        select: { id: true, transfer_receipt_s3_key: true, transfer_submitted_at: true },
      })) as Array<{ id: number; transfer_receipt_s3_key: string | null; transfer_submitted_at: Date | null }>;
      for (const row of rows) {
        const info = this.toInfo(
          { source_type: 'payment_request', source_id: row.id },
          row.transfer_receipt_s3_key,
          row.transfer_submitted_at,
        );
        result.set(`payment_request:${row.id}`, info);
      }
    }
    return result;
  }

  private toInfo(ref: ReceiptRef, key: string | null, uploadedAt: Date | null): PaymentReceiptInfo {
    const clean = typeof key === 'string' && key.trim() ? key.trim() : null;
    return { source_type: ref.source_type, source_id: ref.source_id, key: clean, uploaded_at: uploadedAt ?? null };
  }
}
