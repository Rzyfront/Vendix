import { Injectable, Logger, Optional } from '@nestjs/common';

import { PlatformAlertService } from '../../../../common/platform-alerts/platform-alert.service';
import type {
  PlatformAlertDetails,
  PlatformAlertSeverity,
} from '../../../../common/platform-alerts/platform-alert.types';

/** Motivos por los que una factura de suscripción pagada no se emite. */
export type SubscriptionInvoiceSkipReason =
  | 'subscription_fiscal_billing_disabled'
  | 'subscription_fiscal_auto_issue_disabled'
  | 'subscription_customer_fiscal_data_incomplete'
  | 'prevalidation_failed';

const SKIP_REASON_LABELS: Record<SubscriptionInvoiceSkipReason, string> = {
  subscription_fiscal_billing_disabled:
    'la facturación electrónica de suscripciones está apagada',
  subscription_fiscal_auto_issue_disabled:
    'la emisión automática está apagada',
  subscription_customer_fiscal_data_incomplete:
    'al comercio le faltan datos fiscales (NIT o razón social)',
  prevalidation_failed: 'la prevalidación DIAN encontró bloqueos',
};

/**
 * Los dos primeros son configuración (en staging se apagan a propósito): leve.
 * Los demás dejan una venta pagada sin factura y nadie la reintenta: grave
 * (ticket y correo a soporte por el bot de monitoreo).
 */
const SKIP_REASON_SEVERITY: Record<
  SubscriptionInvoiceSkipReason,
  PlatformAlertSeverity
> = {
  subscription_fiscal_billing_disabled: 'warning',
  subscription_fiscal_auto_issue_disabled: 'warning',
  subscription_customer_fiscal_data_incomplete: 'critical',
  prevalidation_failed: 'critical',
};

/**
 * Misma combinación (factura+motivo, o configurada+derivada) no se vuelve a
 * capturar en este proceso antes de esta ventana. La alerta abierta ya agrupa
 * por `groupKey` en `platform_alerts`; esto evita además martillar el búfer
 * desde `getSettings()`, que corre en casi todas las lecturas fiscales.
 */
export const FISCAL_ALERT_THROTTLE_MS = 6 * 60 * 60 * 1000;

const PROCESS = 'Facturación electrónica de suscripciones';
const MODULE = 'Súper Admin · Facturación de plataforma';

/**
 * Observabilidad de la facturación electrónica de suscripciones de la
 * plataforma. Solo registra alertas en `platform_alerts` (vía
 * `PlatformAlertService`, el bot de monitoreo): nunca lanza ni cambia lo que
 * hace la emisión.
 *
 * Nace del incidente del 18-nov-2026: la plataforma quedó con un alcance que
 * derivaba otra entidad fiscal, la resolución de facturación «no existía» y
 * una venta de suscripción quedó sin factura electrónica; todo pasó como
 * `logger.warn` y nadie se enteró.
 */
@Injectable()
export class SubscriptionFiscalAlertsService {
  private readonly logger = new Logger(SubscriptionFiscalAlertsService.name);
  private readonly lastCapturedAt = new Map<string, number>();

  constructor(@Optional() private readonly alerts?: PlatformAlertService) {}

  /**
   * La entidad contable derivada del alcance fiscal de la plataforma no
   * coincide con la configurada, o no se pudo derivar.
   */
  platformEntityMismatch(input: {
    configuredEntityId: number | null;
    derivedEntityId: number | null;
    platformOrganizationId: number | null;
  }): void {
    const { configuredEntityId, derivedEntityId } = input;
    const derivable = derivedEntityId != null;
    this.capture({
      groupKey: [
        'fiscal',
        'platform_entity_mismatch',
        configuredEntityId ?? 'none',
        derivedEntityId ?? 'none',
      ].join('|'),
      errorType: derivable
        ? 'platform_fiscal_entity_mismatch'
        : 'platform_fiscal_entity_underivable',
      severity: 'critical',
      title: derivable
        ? `Entidad fiscal de plataforma inconsistente: configurada ${configuredEntityId}, derivada ${derivedEntityId}`
        : 'No se pudo derivar la entidad fiscal de la plataforma',
      message: derivable
        ? 'El alcance fiscal de la organización plataforma deriva otra entidad contable que la configurada en la facturación de suscripciones. Se usa la derivada: las resoluciones de la configurada no se encontrarán y las facturas de suscripción pueden quedar sin emitir. Revisa fiscal_scope / operating_scope / account_type de la organización plataforma.'
        : 'La organización plataforma no resuelve su entidad contable (falta o no coincide con su fiscal_scope). Las facturas de suscripción no podrán emitirse.',
      details: {
        'Entidad configurada (id)': configuredEntityId,
        'Entidad derivada (id)': derivedEntityId,
      },
      organizationId: input.platformOrganizationId,
      action: 'leer la configuración fiscal de plataforma',
    });
  }

  /** Factura de suscripción pagada que la emisión automática saltó. */
  invoiceSkipped(input: {
    invoiceId: number;
    reason: SubscriptionInvoiceSkipReason;
    organizationId?: number | null;
    detail?: string | null;
    source?: string | null;
  }): void {
    this.capture({
      groupKey: ['fiscal', 'subscription_invoice', input.invoiceId, 'skipped', input.reason].join('|'),
      errorType: `subscription_invoice_skipped:${input.reason}`,
      severity: SKIP_REASON_SEVERITY[input.reason],
      title: `Factura de suscripción #${input.invoiceId} pagada sin factura electrónica: ${SKIP_REASON_LABELS[input.reason]}`,
      message: input.detail ?? null,
      details: {
        'Factura de suscripción (id)': input.invoiceId,
        Motivo: input.reason,
        Origen: input.source ?? null,
      },
      organizationId: input.organizationId ?? null,
      entityId: input.invoiceId,
      action: 'emitir la factura electrónica de la suscripción',
    });
  }

  /** La emisión lanzó, la DIAN rechazó o el envío quedó en error. */
  emissionFailed(input: {
    invoiceId: number;
    reason: string;
    error?: string | null;
    transmissionId?: number | null;
    source?: string | null;
  }): void {
    this.capture({
      groupKey: ['fiscal', 'subscription_invoice', input.invoiceId, 'failed', input.reason].join('|'),
      errorType: `subscription_invoice_emission_failed:${input.reason}`,
      severity: 'warning',
      title: `Falló la factura electrónica de la suscripción #${input.invoiceId} (${input.reason})`,
      message: input.error ?? null,
      details: {
        'Factura de suscripción (id)': input.invoiceId,
        'Transmisión (id)': input.transmissionId ?? null,
        Motivo: input.reason,
        Origen: input.source ?? null,
      },
      entityId: input.invoiceId,
      action: 'emitir la factura electrónica de la suscripción',
    });
  }

  /** El barrido ya no reintenta esta factura: agotó sus reintentos. */
  retryExhausted(input: {
    invoiceId: number;
    retryCount: number;
    maxRetries: number;
  }): void {
    this.capture({
      groupKey: ['fiscal', 'subscription_invoice', input.invoiceId, 'retry_exhausted'].join('|'),
      errorType: 'subscription_invoice_retry_exhausted',
      severity: 'critical',
      title: `Factura de suscripción #${input.invoiceId} agotó sus reintentos de emisión (${input.retryCount}/${input.maxRetries})`,
      message:
        'El barrido de facturas de suscripción ya no la vuelve a intentar: queda pagada sin factura electrónica hasta que alguien la emita a mano.',
      details: {
        'Factura de suscripción (id)': input.invoiceId,
        Reintentos: input.retryCount,
        'Máximo de reintentos': input.maxRetries,
      },
      entityId: input.invoiceId,
      action: 'reintentar la factura electrónica de la suscripción',
    });
  }

  private capture(input: {
    groupKey: string;
    errorType: string;
    severity: PlatformAlertSeverity;
    title: string;
    message?: string | null;
    details?: PlatformAlertDetails;
    organizationId?: number | null;
    entityId?: number | null;
    action: string;
  }): void {
    if (!this.alerts) return;
    try {
      const now = Date.now();
      const last = this.lastCapturedAt.get(input.groupKey);
      if (last !== undefined && now - last < FISCAL_ALERT_THROTTLE_MS) return;
      this.lastCapturedAt.set(input.groupKey, now);
      this.alerts.capture({
        source: 'fiscal',
        process: PROCESS,
        errorType: input.errorType,
        severity: input.severity,
        title: input.title,
        message: input.message ?? null,
        details: input.details,
        organizationId: input.organizationId ?? null,
        storeId: null,
        groupKey: input.groupKey,
        context: {
          module: MODULE,
          action: input.action,
          origin: 'fiscal:subscription_invoices',
          ...(input.entityId != null
            ? { entityType: 'subscription_invoice' as const, entityId: input.entityId }
            : {}),
        },
      });
    } catch (error) {
      // Observabilidad pura: una alerta que no se pudo registrar nunca rompe
      // la facturación.
      this.logger.warn(
        `Alerta fiscal no registrada (${input.groupKey}): ${(error as Error)?.message}`,
      );
    }
  }
}
