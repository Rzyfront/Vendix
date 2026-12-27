import * as crypto from 'crypto';
import { BasePaymentProcessor } from '../../interfaces/base-processor.interface';
import {
  PaymentData,
  PaymentResult,
  RefundResult,
  PaymentStatus,
} from '../../interfaces';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { PaymentEncryptionService } from '../../services/payment-encryption.service';
import { readCreditOnlineNextStep } from '../../utils/credit-payment-legs.util';
import {
  type WompiLookup,
  assertNotPaidInPreviousAccount,
  wompiAccounts,
  wompiLookup,
  wompiOwner,
} from './wompi-accounts';
import { WompiClientFactory } from './wompi.factory';
import { WompiClient, WompiInvalidAcceptanceTokenError } from './wompi.client';
import {
  ErrorCodes,
  VendixHttpException,
} from '../../../../../common/errors';
import {
  WompiConfig,
  WompiEnvironment,
  WompiTransactionStatus,
  WompiTransactionData,
  WompiPaymentMethodData,
  WompiPaymentSourceData,
  WompiCreateTransactionRequest,
} from './wompi.types';

export class WompiProcessor extends BasePaymentProcessor {
  constructor(
    private readonly factory: WompiClientFactory,
    private readonly prisma: StorePrismaService,
    private readonly encryption: PaymentEncryptionService,
  ) {
    super({ enabled: true, testMode: false, credentials: {}, settings: {} });
  }

  // ── Proceso de pago ─────────────────────────

  async processPayment(paymentData: PaymentData): Promise<PaymentResult> {
    try {
      this.logTransaction('PROCESS_WOMPI_PAYMENT', paymentData);

      const wompiConfig = this.resolveConfig(paymentData);
      const client = this.factory.getClient(
        `store-${paymentData.storeId}`,
        wompiConfig,
      );

      const { acceptance_token: acceptanceToken, personal_auth_token } =
        await client.getAcceptanceTokens();

      const reference =
        typeof paymentData.metadata?.reference === 'string' &&
        paymentData.metadata.reference.length > 0
          ? paymentData.metadata.reference
          : `vendix_${paymentData.storeId}_${paymentData.orderId}_${Date.now()}`;

      const integritySignature = client.generateIntegritySignature(
        reference,
        this.formatAmount(paymentData.amount),
        paymentData.currency || 'COP',
      );

      const idempotencyKey =
        paymentData.idempotencyKey && paymentData.idempotencyKey.length > 0
          ? paymentData.idempotencyKey
          : crypto.randomUUID();

      // ── COF / MIT branch ──────────────────────────────────────────────
      // If a stored payment_source_id is supplied (recurrent SaaS billing),
      // charge against it with `recurrent: true`. This is mutually exclusive
      // with `payment_method` in the Wompi API. The original legal trail
      // (acceptance_token shown to user when registering the COF) is already
      // persisted on the payment_method record, so re-fetching a fresh
      // acceptance_token here is safe.
      if (paymentData.metadata?.payment_source_id !== undefined) {
        const rawId = paymentData.metadata.payment_source_id;
        const paymentSourceId = Number(rawId);
        if (!Number.isFinite(paymentSourceId) || paymentSourceId <= 0) {
          throw new VendixHttpException(
            ErrorCodes.PAYMENT_SOURCE_NOT_FOUND,
            'Invalid payment_source_id in metadata',
            { paymentSourceId: rawId },
          );
        }

        const cofRequest: WompiCreateTransactionRequest = {
          acceptance_token: acceptanceToken,
          accept_personal_auth: personal_auth_token,
          amount_in_cents: this.formatAmount(paymentData.amount),
          currency: paymentData.currency || 'COP',
          customer_email:
            paymentData.metadata?.customerEmail ||
            `cof-${paymentData.storeId}@vendix.app`,
          reference,
          payment_source_id: paymentSourceId,
          recurrent: true,
          signature: integritySignature,
          // NOTE: no `payment_method` — Wompi rejects when both are present.
        };

        try {
          const response = await client.createTransaction(
            cofRequest,
            idempotencyKey,
          );
          const txn = response.data;
          const cofResult = this.mapCofTransactionResult(
            txn,
            reference,
            integritySignature,
            wompiConfig.public_key,
          );
          if (cofResult) return cofResult;

          return {
            success:
              txn.status !== WompiTransactionStatus.ERROR &&
              txn.status !== WompiTransactionStatus.DECLINED,
            transactionId: txn.id,
            gatewayReference: reference,
            status: this.mapWompiStatus(txn.status),
            message: txn.status_message || `Wompi transaction ${txn.status}`,
            gatewayResponse: txn,
            nextAction: {
              type: 'none',
              data: {
                reference,
                integritySignature,
                publicKey: wompiConfig.public_key,
              },
            },
          };
        } catch (error: any) {
          const mapped = this.mapCofErrorToResult(error, reference);
          if (mapped) return mapped;
          throw error;
        }
      }

      // ── Legacy inline-token branch (one-shot widget tokenization) ─────
      const paymentMethodData = paymentData.metadata
        ?.paymentMethod as WompiPaymentMethodData;
      if (!paymentMethodData) {
        return {
          success: false,
          status: 'failed',
          message: 'Payment method data is required in metadata.paymentMethod',
        };
      }

      const request: WompiCreateTransactionRequest = {
        acceptance_token: acceptanceToken,
        accept_personal_auth: personal_auth_token,
        amount_in_cents: this.formatAmount(paymentData.amount),
        currency: paymentData.currency || 'COP',
        customer_email:
          paymentData.metadata?.customerEmail ||
          `pos-${paymentData.storeId}@vendix.app`,
        reference,
        payment_method: paymentMethodData,
        redirect_url: paymentData.returnUrl,
        signature: integritySignature,
      };

      const response = await client.createTransaction(request, idempotencyKey);
      const txn = response.data;

      return {
        success:
          txn.status !== WompiTransactionStatus.ERROR &&
          txn.status !== WompiTransactionStatus.DECLINED,
        transactionId: txn.id,
        gatewayReference: reference,
        status: this.mapWompiStatus(txn.status),
        message: txn.status_message || `Wompi transaction ${txn.status}`,
        gatewayResponse: txn,
        nextAction: {
          ...this.resolveNextAction(paymentMethodData.type, txn)!,
          data: {
            reference,
            integritySignature,
            publicKey: wompiConfig.public_key,
          },
        },
      };
    } catch (error) {
      // Re-throw VendixHttpException so the global filter maps it correctly.
      if (error instanceof VendixHttpException) {
        throw error;
      }
      return this.handleError(error, 'processPayment');
    }
  }

  /**
   * PSE, Bancolombia y similares no traen la página del banco en la respuesta
   * inicial: Wompi pide volver a consultar la transacción hasta que aparezca.
   * Espera como máximo `budgetMs`; si no alcanza, devuelve lo último que se supo
   * y «Verificar pago» lo intenta de nuevo. Nunca lanza.
   */
  async waitForNextStep(
    result: PaymentResult,
    paymentData: PaymentData,
    budgetMs = 10_000,
    intervalMs = 1_000,
  ): Promise<PaymentResult> {
    const transactionId = result.transactionId;
    const needsStep = (txn: WompiTransactionData) =>
      txn.status === WompiTransactionStatus.PENDING &&
      readCreditOnlineNextStep(txn).preparing;
    if (!transactionId || !result.gatewayResponse || !needsStep(result.gatewayResponse)) {
      return result;
    }
    const client = this.factory.getClient(
      `store-${paymentData.storeId}`,
      this.resolveConfig(paymentData),
    );
    let latest: WompiTransactionData = result.gatewayResponse;
    const deadline = Date.now() + budgetMs;
    while (needsStep(latest) && Date.now() + intervalMs < deadline) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      let timer: NodeJS.Timeout | undefined;
      try {
        const response = await Promise.race([
          client.getTransaction(transactionId),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), Math.max(deadline - Date.now(), 0));
          }),
        ]);
        if (response?.data?.id) latest = response.data;
      } catch {
        // Un fallo de red al consultar no cambia el pago: se reintenta.
      } finally {
        clearTimeout(timer);
      }
    }
    const status = this.mapWompiStatus(latest.status);
    return {
      ...result,
      success: !['failed', 'cancelled'].includes(status),
      status,
      message: latest.status_message || result.message,
      gatewayResponse: latest,
    };
  }

  // ── Card-On-File / Recurrent (MIT) ─────────────

  /**
   * Tokenizes a card on Wompi's `/payment_sources` endpoint, creating a
   * persistent CARD payment_source that can be charged later via
   * `payment_source_id` + `recurrent: true` (no SCA / 3DS roundtrip).
   *
   * The widget-supplied `acceptanceToken` and `personalAuthToken` MUST be
   * forwarded bit-exact (legal trail). This method does NOT re-fetch them.
   */
  async createPaymentSourceFromCardToken(input: {
    storeId: number;
    cardTokenFromWidget: string;
    acceptanceToken: string;
    personalAuthToken: string;
    customerEmail: string;
    wompiConfig: WompiConfig;
    idempotencyKey: string;
  }): Promise<{
    paymentSourceId: string;
    acceptanceTokenUsed: string;
    publicData: WompiPaymentSourceData['public_data'];
  }> {
    const client = this.factory.getClient(
      `store-${input.storeId}-pm`,
      input.wompiConfig,
    );

    try {
      const response = await client.createPaymentSource(
        {
          type: 'CARD',
          token: input.cardTokenFromWidget,
          customer_email: input.customerEmail,
          acceptance_token: input.acceptanceToken,
          accept_personal_auth: input.personalAuthToken,
        },
        input.idempotencyKey,
      );

      const data = response.data;
      if (data.status !== 'AVAILABLE') {
        throw new VendixHttpException(
          ErrorCodes.PAYMENT_SOURCE_NOT_AVAILABLE,
          `Wompi payment_source returned status=${data.status}`,
          { status: data.status, paymentSourceId: data.id },
        );
      }

      return {
        paymentSourceId: String(data.id),
        acceptanceTokenUsed: input.acceptanceToken,
        publicData: data.public_data,
      };
    } catch (error) {
      if (error instanceof WompiInvalidAcceptanceTokenError) {
        throw new VendixHttpException(
          ErrorCodes.PAYMENT_SOURCE_INVALID_ACCEPTANCE_TOKEN,
          error.message,
          { gatewayStatus: error.statusCode },
        );
      }
      throw error;
    }
  }

  /** QUI-1405 · Rechaza repetir un cobro que puede seguir vivo en la cuenta anterior. */
  assertRetryable(payment: {
    store_id: number;
    gateway_reference: string;
    created_at: Date | null;
    custom_config: unknown;
  }): Promise<void> {
    return assertNotPaidInPreviousAccount(
      this.factory,
      `store-${payment.store_id}`,
      wompiAccounts(payment.custom_config, this.encryption),
      payment,
    );
  }

  // ── Reembolso (void) ────────────────────────

  /** Espera entre consultas mientras Wompi confirma una anulación. */
  private readonly voidConfirmDelayMs: number = 1500;
  private static readonly VOID_CONFIRM_ATTEMPTS = 4;
  /**
   * Límite de cada llamada. En el peor caso son 6 consultas, la anulación y las
   * pausas: 49,5 s, por debajo de los 60 s que espera el proxy.
   */
  private static readonly REFUND_QUERY_TIMEOUT_MS = 5_000;
  private static readonly REFUND_VOID_TIMEOUT_MS = 15_000;

  /**
   * QUI-1359 — devuelve el pago anulando la transacción en Wompi.
   *
   *   - Wompi solo anula el pago COMPLETO de una tarjeta: un monto distinto se
   *     rechaza aquí, porque la anulación devolvería toda la venta.
   *   - Primero consulta la transacción: si ya está anulada no la pide otra vez.
   *   - `failed` significa que el dinero NO salió. Si no se sabe (red caída,
   *     error 5xx, respuesta vacía) el resultado es `pending`, nunca `failed`.
   */
  async refundPayment(
    paymentId: string,
    amount?: number,
  ): Promise<RefundResult> {
    const rejected = (message: string, gatewayResponse?: unknown): RefundResult => ({
      success: false,
      amount: amount || 0,
      status: 'failed',
      message,
      ...(gatewayResponse !== undefined ? { gatewayResponse } : {}),
    });

    const queryTimeoutMs = WompiProcessor.REFUND_QUERY_TIMEOUT_MS;
    let client: WompiClient;
    let current: WompiTransactionData;
    try {
      this.logTransaction('REFUND_WOMPI_PAYMENT', { paymentId, amount });

      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: paymentId },
        include: { store_payment_method: true },
      });

      if (!payment?.store_payment_method) {
        return rejected('No se encontró el método de pago de esta venta.');
      }

      client = await wompiOwner(
        this.factory,
        `store-${payment.store_id}`,
        wompiAccounts(payment.store_payment_method.custom_config, this.encryption),
        {
          transaction_id: paymentId,
          gateway_reference: payment.gateway_reference,
          created_at: payment.created_at,
        },
        queryTimeoutMs,
      );
      current = (await client.getTransaction(paymentId, queryTimeoutMs)).data;
    } catch (error) {
      // Todavía no se ha pedido nada: reintentar es seguro.
      return rejected(
        `No se pudo consultar el pago en Wompi (${error instanceof Error ? error.message : String(error)}).`,
      );
    }

    const voided = (txn: WompiTransactionData): RefundResult => ({
      success: true,
      refundId: `void_${paymentId}`,
      amount: amount || this.parseAmount(txn.amount_in_cents),
      status: 'succeeded',
      message: txn.status_message || 'Transaction VOIDED',
      gatewayResponse: txn,
    });

    if (amount != null && Math.round(amount * 100) !== Number(current.amount_in_cents)) {
      return rejected('Wompi solo devuelve el pago completo.', current);
    }
    if (current.status === WompiTransactionStatus.VOIDED) return voided(current);
    if (current.status !== WompiTransactionStatus.APPROVED) {
      return rejected(`El pago no está aprobado en Wompi (estado ${current.status}).`, current);
    }
    if (current.payment_method_type && current.payment_method_type !== 'CARD') {
      return rejected('Wompi solo devuelve pagos hechos con tarjeta.', current);
    }

    let rejection: string | null = null;
    let voidResponse: unknown;
    try {
      const response = await client.voidTransaction(
        paymentId,
        undefined,
        WompiProcessor.REFUND_VOID_TIMEOUT_MS,
      );
      voidResponse = response;
      const own = response?.data?.status;
      if (own === WompiTransactionStatus.ERROR || own === WompiTransactionStatus.DECLINED) {
        rejection = response?.data?.status_message || `estado ${own}`;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = (error as { statusCode?: number })?.statusCode;
      voidResponse = { error: message, statusCode: status ?? null };
      // Solo un 4xx es un «no» definitivo; 408 y 409 no dicen si se ejecutó.
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 409) {
        rejection = message;
      }
    }

    // La transacción manda sobre la respuesta: queda VOIDED unos segundos después.
    const attempts = rejection ? 1 : WompiProcessor.VOID_CONFIRM_ATTEMPTS;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.voidConfirmDelayMs));
      }
      try {
        const { data } = await client.getTransaction(paymentId, queryTimeoutMs);
        if (data.status === WompiTransactionStatus.VOIDED) return voided(data);
      } catch {
        // Sin respuesta: se vuelve a consultar o queda por confirmar.
      }
    }

    if (rejection) return rejected(`Wompi respondió: ${rejection}.`, voidResponse);
    return {
      success: false,
      amount: amount || this.parseAmount(current.amount_in_cents),
      status: 'pending',
      message: 'Wompi todavía no confirma la devolución.',
      gatewayResponse: voidResponse,
    };
  }

  // ── Validación ──────────────────────────────

  async validatePayment(paymentData: PaymentData): Promise<boolean> {
    try {
      const hasAmount = paymentData.amount > 0;
      const hasOrder = Boolean(paymentData.orderId);
      const hasStore = Boolean(paymentData.storeId);
      const hasPaymentMethod = Boolean(paymentData.metadata?.paymentMethod);
      const hasCredentials = Boolean(
        this.config.credentials?.public_key &&
        this.config.credentials?.private_key,
      );

      return (
        hasAmount && hasOrder && hasStore && hasPaymentMethod && hasCredentials
      );
    } catch {
      return false;
    }
  }

  // ── Consulta de estado ──────────────────────

  async getPaymentStatus(transactionId: string, timeoutMs?: number): Promise<PaymentStatus> {
    try {
      const payment = await this.prisma.payments.findFirst({
        where: { transaction_id: transactionId },
        include: { store_payment_method: true },
      });

      if (!payment?.store_payment_method) {
        return { status: 'failed', transactionId };
      }

      const client = wompiLookup(
        this.factory,
        `store-${payment.store_id}`,
        wompiAccounts(payment.store_payment_method.custom_config, this.encryption),
        payment.created_at,
      );

      const response = await client.getTransaction(transactionId, timeoutMs);
      const txn = response.data;

      return {
        status: this.mapWompiStatus(txn.status),
        transactionId: txn.id,
        amount: this.parseAmount(txn.amount_in_cents),
        paidAt:
          txn.status === WompiTransactionStatus.APPROVED
            ? new Date(txn.created_at)
            : undefined,
        gatewayResponse: txn,
      };
    } catch {
      return {
        status: 'failed',
        transactionId,
      };
    }
  }

  /**
   * Fetch the latest Wompi transaction by Vendix-generated reference
   * using store credentials resolved from the payment record.
   */
  async getTransactionByReference(
    reference: string,
  ): Promise<WompiTransactionData | null> {
    try {
      // Attempt to resolve the store from a payment with this reference
      const payment = await this.prisma.payments.findFirst({
        where: { gateway_reference: reference },
        include: { store_payment_method: true },
      });

      if (payment?.store_payment_method) {
        const client = wompiLookup(
          this.factory,
          `store-${payment.store_id}`,
          wompiAccounts(payment.store_payment_method.custom_config, this.encryption),
          payment.created_at,
        );
        return this.fetchLatestByReference(client, reference);
      }

      // Fallback: no store context, cannot build client — return null
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Same as getTransactionByReference but uses an explicitly provided
   * config (used by PaymentsService.confirmPosWompiPayment to avoid a
   * second DB round-trip after it already decrypted the credentials).
   */
  async getTransactionByReferenceWithConfig(
    reference: string,
    config: WompiConfig,
  ): Promise<WompiTransactionData | null> {
    try {
      const client = this.factory.getClient(`ref-${reference}`, config);
      return this.fetchLatestByReference(client, reference);
    } catch {
      return null;
    }
  }

  /**
   * Same as getPaymentStatus but uses an explicitly provided config.
   */
  async getPaymentStatusWithConfig(
    transactionId: string,
    config: WompiConfig,
  ): Promise<PaymentStatus> {
    try {
      const client = this.factory.getClient(`txn-${transactionId}`, config);
      const response = await client.getTransaction(transactionId);
      const txn = response.data;

      return {
        status: this.mapWompiStatus(txn.status),
        transactionId: txn.id,
        amount: this.parseAmount(txn.amount_in_cents),
        paidAt:
          txn.status === WompiTransactionStatus.APPROVED
            ? new Date(txn.created_at)
            : undefined,
        gatewayResponse: txn,
      };
    } catch {
      return { status: 'failed', transactionId };
    }
  }

  /**
   * Validate a Wompi webhook signature using an explicitly provided config.
   */
  validateWebhookWithConfig(body: string, config: WompiConfig): boolean {
    try {
      const event = JSON.parse(body);
      const client = this.factory.getClient(
        `webhook-${config.public_key}`,
        config,
      );
      return client.validateWebhookSignature(event);
    } catch {
      return false;
    }
  }

  // ── Webhook (legacy interface, kept for compat) ─────────────────

  async validateWebhook(signature: string, body: string): Promise<boolean> {
    try {
      const event = JSON.parse(body);
      // Without a config we cannot validate — callers should use
      // validateWebhookWithConfig instead.
      if (!this.config.credentials?.public_key) {
        return false;
      }
      const client = this.factory.getClient('legacy-webhook', {
        public_key: this.config.credentials.public_key as string,
        private_key: this.config.credentials.private_key as string,
        events_secret: this.config.credentials.events_secret as string,
        integrity_secret: this.config.credentials.integrity_secret as string,
        environment:
          (this.config.credentials.environment as WompiEnvironment) ||
          WompiEnvironment.SANDBOX,
      });
      return client.validateWebhookSignature(event);
    } catch {
      return false;
    }
  }

  // ── Helpers privados ────────────────────────

  /**
   * Maps a COF transaction response into a `PaymentResult`. Returns `null`
   * when the transaction does not match a known terminal-failure case so the
   * caller falls back to the standard mapping.
   *
   * Wompi marks revoked / unknown payment_source charges with
   * `status_message` containing `INVALID_PAYMENT_SOURCE` (or similar). When
   * detected we surface a stable `errorCode` so the SaaS billing layer can
   * trigger PM-revoked dunning.
   */
  private mapCofTransactionResult(
    txn: WompiTransactionData,
    reference: string,
    integritySignature: string,
    publicKey: string,
  ): PaymentResult | null {
    const reason = (txn.status_message || '').toUpperCase();
    const isTerminal =
      txn.status === WompiTransactionStatus.DECLINED ||
      txn.status === WompiTransactionStatus.ERROR;

    if (isTerminal && reason.includes('INVALID_PAYMENT_SOURCE')) {
      return {
        success: false,
        transactionId: txn.id,
        gatewayReference: reference,
        status: 'failed',
        message: txn.status_message || 'Payment source rejected by gateway',
        errorCode: 'PAYMENT_SOURCE_REVOKED',
        gatewayResponse: txn,
        nextAction: {
          type: 'none',
          data: { reference, integritySignature, publicKey },
        },
      };
    }
    return null;
  }

  /**
   * Maps a thrown error from a COF transaction into a failed PaymentResult
   * when the underlying gateway response indicates the payment_source is
   * gone (404) or revoked. Returns `null` to delegate to the default
   * `handleError` path otherwise.
   */
  private mapCofErrorToResult(
    error: any,
    reference: string,
  ): PaymentResult | null {
    const message = String(error?.message ?? '');
    const upper = message.toUpperCase();
    const looks404 = /404|NOT[_ ]FOUND/.test(upper);
    const looksRevoked = upper.includes('INVALID_PAYMENT_SOURCE');

    if (looks404 || looksRevoked) {
      return {
        success: false,
        gatewayReference: reference,
        status: 'failed',
        message: message || 'Payment source revoked by issuer',
        errorCode: 'PAYMENT_SOURCE_REVOKED',
        gatewayResponse: error,
      };
    }
    return null;
  }

  private resolveConfig(paymentData: PaymentData): WompiConfig {
    const creds = paymentData.metadata?.wompiConfig || this.config.credentials;

    return {
      public_key: creds.public_key,
      private_key: creds.private_key,
      events_secret: creds.events_secret || '',
      integrity_secret: creds.integrity_secret || '',
      environment: creds.environment || WompiEnvironment.SANDBOX,
    };
  }

  private mapWompiStatus(
    status: WompiTransactionStatus,
  ): PaymentResult['status'] {
    const statusMap: Record<WompiTransactionStatus, PaymentResult['status']> = {
      [WompiTransactionStatus.PENDING]: 'pending',
      [WompiTransactionStatus.APPROVED]: 'succeeded',
      [WompiTransactionStatus.DECLINED]: 'failed',
      [WompiTransactionStatus.VOIDED]: 'cancelled',
      [WompiTransactionStatus.ERROR]: 'failed',
    };
    return statusMap[status] || 'pending';
  }

  private resolveNextAction(
    paymentMethodType: string,
    txn: WompiTransactionData,
  ): PaymentResult['nextAction'] {
    if (txn.status === WompiTransactionStatus.APPROVED) {
      return { type: 'none' };
    }
    if (
      txn.status === WompiTransactionStatus.DECLINED ||
      txn.status === WompiTransactionStatus.ERROR
    ) {
      return { type: 'none' };
    }

    switch (paymentMethodType) {
      case 'NEQUI':
        return { type: 'await' };

      case 'PSE':
        return {
          type: 'redirect',
          url: txn.redirect_url,
        };

      case 'BANCOLOMBIA_TRANSFER':
        return {
          type: 'redirect',
          url: txn.payment_method?.extra?.async_payment_url || txn.redirect_url,
        };

      case 'CARD':
        return txn.status === WompiTransactionStatus.PENDING
          ? { type: '3ds', url: txn.redirect_url }
          : { type: 'none' };

      case 'BANCOLOMBIA_QR':
        return {
          type: 'await',
          data: txn.payment_method?.extra?.qr_image
            ? { qrImage: txn.payment_method.extra.qr_image }
            : undefined,
        };

      case 'DAVIPLATA':
        return { type: 'await' };

      case 'BANCOLOMBIA_BNPL':
      case 'SU_PLUS':
      case 'PCOL':
        return { type: 'redirect', url: txn.redirect_url };

      case 'BANCOLOMBIA_COLLECT':
        return { type: 'await' };

      default:
        return { type: 'none' };
    }
  }

  private fetchLatestByReference(
    client: WompiLookup,
    reference: string,
  ): Promise<WompiTransactionData | null> {
    return client
      .getTransactionsByReference(reference)
      .then((response: any) => {
        const txns = response?.data ?? [];
        if (txns.length === 0) return null;
        return txns.reduce((latest: any, candidate: any) => {
          if (!latest) return candidate;
          return new Date(candidate.created_at) > new Date(latest.created_at)
            ? candidate
            : latest;
        }, txns[0]);
      })
      .catch(() => null);
  }

  private simulateTestPayment(
    paymentData: PaymentData,
    transactionId: string,
  ): PaymentResult {
    const shouldFail = Math.random() < 0.1;

    if (shouldFail) {
      return {
        success: false,
        status: 'failed',
        message: 'Test Wompi payment failed (simulated)',
        gatewayResponse: {
          status: WompiTransactionStatus.DECLINED,
          status_message: 'Declined by test simulation',
        },
      };
    }

    const paymentMethodType =
      paymentData.metadata?.paymentMethod?.type || 'CARD';

    const simulatedTxn: WompiTransactionData = {
      id: transactionId,
      created_at: new Date().toISOString(),
      status: WompiTransactionStatus.APPROVED,
      amount_in_cents: this.formatAmount(paymentData.amount),
      currency: paymentData.currency || 'COP',
      reference: `vendix_test_${paymentData.orderId}_${Date.now()}`,
      payment_method_type: paymentMethodType,
      payment_method: {},
      redirect_url: paymentData.returnUrl,
    };

    return {
      success: true,
      transactionId,
      status: this.mapWompiStatus(simulatedTxn.status),
      message: `Test Wompi payment ${simulatedTxn.status.toLowerCase()}`,
      gatewayResponse: simulatedTxn,
      nextAction: this.resolveNextAction(paymentMethodType, simulatedTxn),
    };
  }
}
