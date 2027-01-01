import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createHash, randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { S3Service } from '../../../../common/services/s3.service';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import { sniffBinaryMime, sniffHeicMime } from '../../../../common/utils/file-signature.util';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { ORDER_PAYMENTS_CHANGED_EVENT } from '../../orders/services/order-sse.service';
import { parseValidatableRef } from '../payment-validation.types';
import { PaymentMatchingService } from './payment-matching.service';
import { PaymentReceiptReuseService } from '../ai/payment-receipt-reuse.service';

/** 10 MB: una foto de celular pesa 3-8 MB (D10 en odd/tasks/qui-1197-comprobante-pago.md). */
export const STORE_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

/** 5 MB: el mismo tope de los comprobantes de la tienda en línea (QUI-1351). */
export const DINER_RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

/** Nombre que queda en el historial cuando el comensal no inició sesión. */
export const DINER_RECEIPT_ACTOR = 'Comensal';

/** Tipos admitidos, probados por la firma de bytes (nunca por el nombre). */
const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

/** Pagos anulados: no reciben comprobante (D4). */
const VOID_PAYMENT_STATES: Array<'cancelled' | 'failed'> = ['cancelled', 'failed'];

interface ReceiptUploadOptions {
  /** Subida del comensal: tope de la tienda en línea y solo pagos pendientes. */
  diner: boolean;
  /** Se guarda en la misma transacción que el comprobante: o quedan los dos, o ninguno. */
  alongside?: (tx: Prisma.TransactionClient) => Promise<void>;
}

export interface StoreReceiptUploadResult {
  payment_id: number;
  order_id: number;
  has_receipt: true;
  replaced: boolean;
  receipt_content_type: string;
  receipt_uploaded_at: string;
  /** Asistente de validación: huella y lectura con IA (S7). */
  assistant: {
    active: boolean;
    /** La IA leerá el comprobante en el próximo barrido (IA activa y pago por validar). */
    ai_will_read: boolean;
    /** Otros pagos de la tienda que usaron el mismo archivo (`order_payment:9`). */
    reused_in: string[];
  };
}

/**
 * QUI-1197 — la tienda adjunta o reemplaza el comprobante de un pago de orden,
 * desde el detalle de la orden o desde el módulo Pagos. Reutiliza el mismo
 * almacenamiento que el cliente (`payments.receipt_s3_key`, carpeta
 * `receipts/` de la tienda). El rastro (quién, cuándo, archivo anterior) va a
 * `order_events`; el objeto anterior nunca se borra (D1, D2).
 */
@Injectable()
export class PaymentReceiptUploadService {
  private readonly logger = new Logger(PaymentReceiptUploadService.name);
  private readonly paths = new S3PathHelper();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly history: OrderHistoryService,
    private readonly matching: PaymentMatchingService,
    private readonly reuse: PaymentReceiptReuseService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** Desde el detalle de la orden: el pago debe ser de ESA orden. */
  uploadForOrderPayment(
    orderId: number,
    paymentId: number,
    file: Express.Multer.File | undefined,
    alongside?: ReceiptUploadOptions['alongside'],
  ): Promise<StoreReceiptUploadResult> {
    return this.upload(paymentId, orderId, file, { diner: false, alongside });
  }

  /**
   * QUI-1351 — desde la mesa del comensal. Quien llama ya resolvió la sesión por
   * el token del QR: aquí el pago debe ser de ESA orden y seguir pendiente.
   */
  uploadForDiner(
    orderId: number,
    paymentId: number,
    file: Express.Multer.File | undefined,
    alongside?: ReceiptUploadOptions['alongside'],
  ): Promise<StoreReceiptUploadResult> {
    return this.upload(paymentId, orderId, file, { diner: true, alongside });
  }

  /** Desde Pagos: solo pagos de orden; los cobros por enlace los sube el cliente (D6). */
  async uploadForRef(ref: string, file: Express.Multer.File | undefined): Promise<StoreReceiptUploadResult> {
    const parsed = parseValidatableRef(ref);
    if (parsed.source_type !== 'order_payment') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_REQUEST_SOURCE);
    }
    return this.upload(parsed.source_id, null, file);
  }

  /** Tamaño y tipo real del archivo, sin guardar nada. */
  assertReceiptFile(
    file: Express.Multer.File | undefined,
    options: ReceiptUploadOptions,
  ): { buffer: Buffer; contentType: string } {
    const buffer = file?.buffer;
    if (!buffer?.length) throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_FILE_REQUIRED);
    const maxBytes = options.diner ? DINER_RECEIPT_MAX_BYTES : STORE_RECEIPT_MAX_BYTES;
    if (buffer.length > maxBytes || (file?.size ?? 0) > maxBytes) {
      throw new VendixHttpException(
        options.diner ? ErrorCodes.PAYVAL_RECEIPT_DINER_TOO_LARGE : ErrorCodes.PAYVAL_RECEIPT_TOO_LARGE,
      );
    }
    const contentType = sniffBinaryMime(buffer) ?? sniffHeicMime(buffer);
    if (!contentType) throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_FILE_TYPE);
    return { buffer, contentType };
  }

  private async upload(
    paymentId: number,
    orderId: number | null,
    file: Express.Multer.File | undefined,
    options: ReceiptUploadOptions = { diner: false },
  ): Promise<StoreReceiptUploadResult> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const payment = await this.loadPayment(storeId, paymentId, orderId);
    if ((VOID_PAYMENT_STATES as string[]).includes(payment.state)) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_PAYMENT_VOID);
    }
    if (options.diner && payment.state !== 'pending') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_DINER_NOT_PENDING);
    }

    const { buffer, contentType } = this.assertReceiptFile(file, options);

    const store = payment.orders.stores;
    const fileName = this.fileName(file?.originalname, contentType);
    const now = new Date();
    const key = [
      this.paths.buildReceiptPath(
        { id: store.organizations.id, slug: store.organizations.slug },
        { id: store.id, slug: store.slug },
      ),
      String(now.getUTCFullYear()),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      `${randomUUID()}-${fileName}`,
    ].join('/');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const replaced = !!payment.receipt_s3_key;

    await this.s3.uploadFile(buffer, key, contentType);

    let committed = false;
    try {
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await options.alongside?.(tx);
        // CAS: solo si nadie cambió el comprobante desde que lo leímos (D3).
        const result = await tx.payments.updateMany({
          where: {
            id: payment.id,
            order_id: payment.order_id,
            receipt_s3_key: payment.receipt_s3_key,
            state: options.diner ? 'pending' : { notIn: VOID_PAYMENT_STATES },
          },
          data: { receipt_s3_key: key, receipt_uploaded_at: now, updated_at: now },
        });
        if (result.count !== 1) throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_CONFLICT);
        await this.history.record(tx, {
          orderId: payment.order_id,
          storeId,
          organizationId: store.organization_id ?? null,
          type: replaced ? 'payment_receipt_replaced' : 'payment_receipt_uploaded',
          paymentId: payment.id,
          // Sin sesión iniciada el historial dice «Comensal»; con sesión, su nombre.
          ...(options.diner && !RequestContextService.getUserId()
            ? { actorLabel: DINER_RECEIPT_ACTOR, actorType: 'customer' as const, source: 'http' as const }
            : {}),
          payload: {
            content_type: contentType,
            size_bytes: buffer.length,
            sha256,
            file_name: fileName,
            ...(replaced
              ? {
                  previous_receipt_key: payment.receipt_s3_key,
                  previous_uploaded_at: payment.receipt_uploaded_at?.toISOString() ?? null,
                }
              : {}),
          },
        });
        committed = true;
      });
    } catch (error) {
      const aborted = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
      if (!committed || aborted) {
        // Solo se borra el objeto NUEVO: el anterior sigue intacto (D2).
        await this.s3.deleteFile(key).catch((cleanupError: Error) =>
          this.logger.warn(`Orphan store receipt cleanup failed for key ${key}: ${cleanupError?.message}`),
        );
      } else {
        this.logger.warn(`Store receipt commit outcome uncertain for key ${key}; retained for reconciliation.`);
      }
      throw error;
    }

    this.events?.emit(ORDER_PAYMENTS_CHANGED_EVENT, { store_id: storeId, order_id: payment.order_id });
    const assistant = await this.runAssistant(payment.id, sha256, key);
    return {
      payment_id: payment.id,
      order_id: payment.order_id,
      has_receipt: true,
      replaced,
      receipt_content_type: contentType,
      receipt_uploaded_at: now.toISOString(),
      assistant,
    };
  }

  /** El pago, solo si su orden es de la tienda del contexto (S8). */
  private async loadPayment(storeId: number, paymentId: number, orderId: number | null) {
    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId, ...(orderId != null ? { order_id: orderId } : {}), orders: { store_id: storeId } },
      select: {
        id: true,
        order_id: true,
        state: true,
        receipt_s3_key: true,
        receipt_uploaded_at: true,
        orders: {
          select: {
            store_id: true,
            stores: {
              select: {
                id: true,
                slug: true,
                organization_id: true,
                organizations: { select: { id: true, slug: true } },
              },
            },
          },
        },
      },
    });
    if (!payment || payment.orders?.store_id !== storeId || !payment.orders.stores?.organizations) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    }
    return payment;
  }

  /**
   * S7: con el asistente activo, huella del archivo y chequeo inmediato de
   * reutilización (regla, sin IA ni costo); con la IA activa y el pago por
   * validar, el barrido existente lo lee (misma ruta que el comprobante del cliente).
   * Apagado: solo se guarda. Un fallo aquí no deshace la subida.
   */
  private async runAssistant(
    paymentId: number,
    sha256: string,
    key: string,
  ): Promise<StoreReceiptUploadResult['assistant']> {
    const out: StoreReceiptUploadResult['assistant'] = { active: false, ai_will_read: false, reused_in: [] };
    try {
      const settings = await this.matching.getSettings();
      if (!settings.enabled) return out;
      out.active = true;
      const source = { type: 'order_payment' as const, id: paymentId };
      await this.reuse.recordImage(source, sha256);
      const summary = await this.reuse.find(source, sha256, null, key);
      out.reused_in = [...new Set(summary.matches.map((m) => m.ref))];
      // La lectura con IA la hace el barrido (cada 2 min) con su propia llave
      // (comprobante + aviso candidato): encolar aquí con otra llave podría
      // leer dos veces y cobrar doble. Solo se informa si se leerá.
      out.ai_will_read = settings.ai_enabled && (await this.matching.isPendingValidation(`order_payment:${paymentId}`));
    } catch (error) {
      this.logger.warn(`PAYVAL store receipt assistant step failed payment=${paymentId}: ${(error as Error)?.message}`);
    }
    return out;
  }

  /** Nombre seguro (`[a-zA-Z0-9._-]`) con la extensión del tipo real (D8). */
  private fileName(original: string | undefined, contentType: string): string {
    const base = (original ?? '').split(/[\\/]/).pop() ?? '';
    const stem = base.replace(/\.[^.]*$/, '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'comprobante';
    return `${stem}.${EXTENSION_BY_MIME[contentType]}`;
  }
}
