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
 * Grave (ticket y correo a soporte por el bot de monitoreo): la venta queda
 * pagada sin factura electrónica y nadie la reintenta. La emisión automática
 * apagada queda leve: es el modo manual elegido por el operador (la factura se
 * emite a mano desde Súper Admin).
 *
 * El área fiscal apagada es grave solo si estuvo habilitada y se apagó; si
 * nunca se habilitó (entorno sin configurar, típico de staging) queda leve.
 * Ver `invoiceSkipped`.
 */
const SKIP_REASON_SEVERITY: Record<
  SubscriptionInvoiceSkipReason,
  PlatformAlertSeverity
> = {
  subscription_fiscal_billing_disabled: 'critical',
  subscription_fiscal_auto_issue_disabled: 'warning',
  subscription_customer_fiscal_data_incomplete: 'critical',
  prevalidation_failed: 'critical',
};

/**
 * Misma combinación (factura+motivo, o configurada+derivada) no se vuelve a
 * capturar en este proceso antes de esta ventana: evita martillar el búfer
 * desde `getSettings()`, que corre en casi todas las lecturas fiscales.
 *
 * La deduplicación real es por condición activa: el episodio agrupa por
 * `groupKey` y las alertas `fiscal` no se cierran por silencio
 * (`PlatformAlertService.sweepOpenAlerts`), así que mientras la condición siga
 * hay una sola alerta y un solo ticket; cada captura suma ocurrencias. La
 * ventana queda además por debajo del cierre por silencio por defecto
 * (`MONITOR_RESOLVE_AFTER_MINUTES`, 30 min).
 */
export const FISCAL_ALERT_THROTTLE_MS = 10 * 60 * 1000;

/** Tope del mapa de última captura por proceso: purga las entradas vencidas. */
const THROTTLE_MAP_MAX_ENTRIES = 1000;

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

  /**
   * Factura de suscripción pagada que la emisión automática saltó.
   *
   * El área fiscal apagada es una condición global, no de la factura: se
   * agrupa en una sola alerta (`fiscal|subscription_billing_disabled`) que suma
   * una ocurrencia por factura, con la última factura en `details`. Así un
   * entorno con el área apagada a propósito no abre un ticket ni manda un
   * correo por cada pago. `billingNeverEnabled` (la configuración nunca tuvo
   * `is_enabled`) la deja leve; sin ese dato se asume que estuvo habilitada y
   * se apagó, y es grave.
   */
  invoiceSkipped(input: {
    invoiceId: number;
    reason: SubscriptionInvoiceSkipReason;
    organizationId?: number | null;
    detail?: string | null;
    source?: string | null;
    billingNeverEnabled?: boolean;
  }): void {
    if (input.reason === 'subscription_fiscal_billing_disabled') {
      const neverEnabled = input.billingNeverEnabled === true;
      this.capture({
        groupKey: ['fiscal', 'subscription_billing_disabled'].join('|'),
        // Una captura por factura (no por condición) para que cada pago sume
        // su ocurrencia a la misma alerta.
        throttleKey: ['fiscal', 'subscription_billing_disabled', input.invoiceId].join('|'),
        errorType: `subscription_invoice_skipped:${input.reason}`,
        severity: neverEnabled ? 'warning' : 'critical',
        title: neverEnabled
          ? 'Facturas de suscripción pagadas sin factura electrónica: la facturación electrónica de suscripciones nunca se habilitó'
          : 'Facturas de suscripción pagadas sin factura electrónica: la facturación electrónica de suscripciones está apagada',
        message: neverEnabled
          ? 'La configuración fiscal de suscripciones nunca se habilitó en este entorno. Ninguna suscripción pagada recibe factura electrónica mientras siga así.'
          : 'La facturación electrónica de suscripciones estuvo habilitada y se apagó. Cada suscripción pagada queda sin factura electrónica mientras siga así.',
        details: {
          'Última factura de suscripción (id)': input.invoiceId,
          Motivo: input.reason,
          'Configuración nunca habilitada': neverEnabled,
          Origen: input.source ?? null,
        },
        organizationId: null,
        action: 'habilitar la facturación electrónica de suscripciones',
      });
      return;
    }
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

  /**
   * La emisión lanzó (p. ej. «No existe la resolución…»), la DIAN rechazó o
   * el envío quedó en error. Grave: la venta queda pagada sin factura
   * electrónica y el barrido de reintentos es manual.
   */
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
      severity: 'critical',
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
    /** Clave del throttle por proceso; por defecto, el `groupKey`. */
    throttleKey?: string;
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
      const throttleKey = input.throttleKey ?? input.groupKey;
      const last = this.lastCapturedAt.get(throttleKey);
      if (last !== undefined && now - last < FISCAL_ALERT_THROTTLE_MS) return;
      if (this.lastCapturedAt.size >= THROTTLE_MAP_MAX_ENTRIES) {
        for (const [key, at] of this.lastCapturedAt) {
          if (now - at >= FISCAL_ALERT_THROTTLE_MS) this.lastCapturedAt.delete(key);
        }
      }
      this.lastCapturedAt.set(throttleKey, now);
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
