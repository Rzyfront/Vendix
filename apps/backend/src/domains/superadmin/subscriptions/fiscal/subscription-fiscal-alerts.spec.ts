import {
  FISCAL_ALERT_THROTTLE_MS,
  SubscriptionFiscalAlertsService,
} from './subscription-fiscal-alerts.service';
import { SubscriptionFiscalListener } from './subscription-fiscal.listener';
import { SubscriptionFiscalService } from './subscription-fiscal.service';

/**
 * Como equipo de soporte de Vendix en Súper Admin › Monitoreo › Alertas,
 * quiero ver una alerta cuando una factura de suscripción pagada no se emite
 * (saltada, fallida o sin más reintentos) o cuando la entidad fiscal de la
 * plataforma no es la configurada, para corregirlo el mismo día y no
 * enterarnos semanas después (incidente del 18-nov-2026: la venta de Bombón
 * quedó sin factura y solo quedó un `WARN Non-blocking` en un log que se borró).
 *
 * Criterios:
 * - cada caso deja UNA alerta `fiscal` en `platform_alerts` (vía
 *   `PlatformAlertService.capture`) agrupada por factura+motivo o por
 *   configurada+derivada; repetir el mismo caso no la duplica. El área fiscal
 *   apagada es una condición global: una sola alerta para todas las facturas
 *   (leve si nunca se habilitó, grave si estuvo habilitada y se apagó);
 * - la emisión no cambia: mismos retornos, `getSettings()` sigue usando la
 *   derivada y el listener sigue sin lanzar.
 */

type Captured = Record<string, any>;

function alertsWithSpy() {
  const platformAlerts = { capture: jest.fn() };
  const service = new SubscriptionFiscalAlertsService(platformAlerts as any);
  const events = (): Captured[] =>
    platformAlerts.capture.mock.calls.map((call) => call[0]);
  return { service, platformAlerts, events };
}

describe('SubscriptionFiscalAlertsService', () => {
  it('registra la alerta en platform_alerts con origen fiscal y la agrupa por factura+motivo', () => {
    const { service, events } = alertsWithSpy();

    service.invoiceSkipped({
      invoiceId: 50,
      reason: 'subscription_customer_fiscal_data_incomplete',
      organizationId: 7,
      detail: 'Faltan: tax_id',
    });

    expect(events()).toHaveLength(1);
    expect(events()[0]).toEqual(
      expect.objectContaining({
        source: 'fiscal',
        severity: 'critical',
        errorType:
          'subscription_invoice_skipped:subscription_customer_fiscal_data_incomplete',
        groupKey:
          'fiscal|subscription_invoice|50|skipped|subscription_customer_fiscal_data_incomplete',
        organizationId: 7,
        title: expect.stringContaining('#50'),
        context: expect.objectContaining({
          entityType: 'subscription_invoice',
          entityId: 50,
        }),
      }),
    );
  });

  it('no repite la misma combinación, pero sí registra otra factura u otro motivo', () => {
    const { service, events } = alertsWithSpy();

    service.emissionFailed({ invoiceId: 50, reason: 'exception', error: 'x' });
    service.emissionFailed({ invoiceId: 50, reason: 'exception', error: 'x' });
    service.emissionFailed({ invoiceId: 50, reason: 'rejected' });
    service.emissionFailed({ invoiceId: 51, reason: 'exception' });
    service.platformEntityMismatch({
      configuredEntityId: 95,
      derivedEntityId: 18,
      platformOrganizationId: 1,
    });
    service.platformEntityMismatch({
      configuredEntityId: 95,
      derivedEntityId: 18,
      platformOrganizationId: 1,
    });

    expect(events().map((e) => e.groupKey)).toEqual([
      'fiscal|subscription_invoice|50|failed|exception',
      'fiscal|subscription_invoice|50|failed|rejected',
      'fiscal|subscription_invoice|51|failed|exception',
      'fiscal|platform_entity_mismatch|95|18',
    ]);
  });

  it('la ventana del throttle queda por debajo del cierre por silencio (30 min) y vuelve a capturar al vencer', () => {
    jest.useFakeTimers({ now: new Date('2026-12-03T10:00:00Z') });
    try {
      const { service, events } = alertsWithSpy();
      const mismatch = {
        configuredEntityId: 95,
        derivedEntityId: 18,
        platformOrganizationId: 1,
      };
      expect(FISCAL_ALERT_THROTTLE_MS).toBeLessThan(30 * 60_000);

      service.platformEntityMismatch(mismatch);
      jest.advanceTimersByTime(FISCAL_ALERT_THROTTLE_MS - 1);
      service.platformEntityMismatch(mismatch);
      expect(events()).toHaveLength(1);

      jest.advanceTimersByTime(1);
      service.platformEntityMismatch(mismatch);
      expect(events()).toHaveLength(2);
      expect(events()[1].groupKey).toBe(events()[0].groupKey);
    } finally {
      jest.useRealTimers();
    }
  });

  it('emisión automática apagada sigue leve (modo manual elegido por el operador)', () => {
    const { service, events } = alertsWithSpy();
    service.invoiceSkipped({
      invoiceId: 52,
      reason: 'subscription_fiscal_auto_issue_disabled',
    });
    expect(events()[0]).toEqual(
      expect.objectContaining({ severity: 'warning' }),
    );
  });

  it('reintentos agotados es grave', () => {
    const { service, events } = alertsWithSpy();
    service.retryExhausted({ invoiceId: 49, retryCount: 5, maxRetries: 5 });
    expect(events()[0]).toEqual(
      expect.objectContaining({
        severity: 'critical',
        errorType: 'subscription_invoice_retry_exhausted',
        groupKey: 'fiscal|subscription_invoice|49|retry_exhausted',
      }),
    );
  });

  it('nunca lanza: sin bot de monitoreo o con el bot fallando', () => {
    const noBot = new SubscriptionFiscalAlertsService();
    expect(() =>
      noBot.retryExhausted({ invoiceId: 1, retryCount: 5, maxRetries: 5 }),
    ).not.toThrow();

    const failing = new SubscriptionFiscalAlertsService({
      capture: () => {
        throw new Error('boom');
      },
    } as any);
    expect(() =>
      failing.invoiceSkipped({
        invoiceId: 1,
        reason: 'prevalidation_failed',
      }),
    ).not.toThrow();
  });
});

/**
 * Construye el servicio real por posición (igual que el resto de specs de este
 * carril): prisma(1), dianProvider(4), platformOrg(9), fiscalAlerts(19).
 */
function buildFiscalService(opts: {
  prisma?: Record<string, any>;
  dianProvider?: Record<string, any>;
  platformOrg?: Record<string, any>;
  fiscalAlerts: SubscriptionFiscalAlertsService;
}) {
  const unused = {};
  const prisma = {
    withoutScope: () => opts.prisma ?? {},
    ...(opts.prisma ?? {}),
  };
  return Reflect.construct(SubscriptionFiscalService, [
    prisma,
    unused,
    unused,
    opts.dianProvider ?? unused,
    unused,
    unused,
    unused,
    unused,
    opts.platformOrg ?? unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    opts.fiscalAlerts,
  ]) as SubscriptionFiscalService;
}

describe('SubscriptionFiscalService · getSettings() no sigue en silencio', () => {
  function settingsService(stored: Record<string, any>, derived: any) {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const service = buildFiscalService({
      prisma: {
        platform_settings: {
          findUnique: jest.fn().mockResolvedValue({ value: stored }),
        },
      },
      platformOrg: {
        getPlatformContext:
          derived instanceof Error
            ? jest.fn().mockRejectedValue(derived)
            : jest.fn().mockResolvedValue(derived),
      },
      fiscalAlerts,
    });
    const getSettings = () => (service as any).getSettings();
    return { getSettings, events };
  }

  it('derivada ≠ configurada: alerta una sola vez y sigue con la derivada', async () => {
    const { getSettings, events } = settingsService(
      { is_enabled: true, accounting_entity_id: 95 },
      { organization_id: 1, accounting_entity_id: 18 },
    );

    const first = await getSettings();
    const second = await getSettings();

    expect(first.accounting_entity_id).toBe(18);
    expect(second.accounting_entity_id).toBe(18);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toEqual(
      expect.objectContaining({
        source: 'fiscal',
        severity: 'critical',
        errorType: 'platform_fiscal_entity_mismatch',
        organizationId: 1,
        details: expect.objectContaining({
          'Entidad configurada (id)': 95,
          'Entidad derivada (id)': 18,
        }),
      }),
    );
  });

  it('no se puede derivar con la facturación configurada: alerta y no bloquea', async () => {
    const { getSettings, events } = settingsService(
      { is_enabled: true, accounting_entity_id: 95, platform_organization_id: 1 },
      new Error('fiscal entity missing'),
    );

    const settings = await getSettings();

    expect(settings.accounting_entity_id).toBe(95);
    expect(events()).toHaveLength(1);
    expect(events()[0].errorType).toBe('platform_fiscal_entity_underivable');
  });

  it('derivada = configurada, o entorno sin configurar: sin alerta', async () => {
    const same = settingsService(
      { is_enabled: true, accounting_entity_id: 95 },
      { organization_id: 1, accounting_entity_id: 95 },
    );
    await same.getSettings();
    expect(same.events()).toHaveLength(0);

    const fresh = settingsService({}, null);
    await fresh.getSettings();
    expect(fresh.events()).toHaveLength(0);
  });
});

describe('SubscriptionFiscalService · facturas de suscripción saltadas o fallidas', () => {
  const enabled = {
    is_enabled: true,
    auto_issue: true,
    environment: 'production',
    platform_organization_id: 1,
    accounting_entity_id: 95,
    invoice_resolution_id: 12,
  };
  const paidInvoice = {
    id: 50,
    state: 'paid',
    store_subscription: { store: { organizations: { id: 7 } } },
  };

  it('área fiscal apagada: devuelve el mismo skipped y deja alerta grave', async () => {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const service = buildFiscalService({ fiscalAlerts });
    jest
      .spyOn(service as any, 'getSettings')
      .mockResolvedValue({ ...enabled, is_enabled: false });

    const result = await service.issueForInvoice(50, { source: 'payment_succeeded' });

    expect(result).toEqual({
      skipped: true,
      reason: 'subscription_fiscal_billing_disabled',
    });
    expect(events()).toEqual([
      expect.objectContaining({
        severity: 'critical',
        groupKey: 'fiscal|subscription_billing_disabled',
      }),
    ]);
  });

  /**
   * Como soporte de Vendix en Súper Admin › Monitoreo › Alertas, quiero UNA
   * sola alerta por «facturación de suscripciones apagada» (no una por pago)
   * para no recibir un ticket y un correo por cada suscripción pagada en un
   * entorno con el área apagada a propósito, como staging.
   */
  describe('área fiscal apagada: una alerta por condición, no por factura', () => {
    /** Agrupa las capturas como `PlatformAlertService` (por `groupKey`). */
    function alertsByGroup(events: Captured[]) {
      const groups = new Map<string, { severity: string; occurrences: number; details: any }>();
      for (const event of events) {
        const current = groups.get(event.groupKey);
        groups.set(event.groupKey, {
          severity:
            current?.severity === 'critical' ? 'critical' : event.severity,
          occurrences: (current?.occurrences ?? 0) + 1,
          details: event.details,
        });
      }
      return [...groups.values()];
    }

    function disabledService(stored: Record<string, any> | null) {
      const { service: fiscalAlerts, events } = alertsWithSpy();
      const service = buildFiscalService({
        prisma: {
          platform_settings: {
            findUnique: jest
              .fn()
              .mockResolvedValue(stored === null ? null : { value: stored }),
          },
        },
        fiscalAlerts,
      });
      jest
        .spyOn(service as any, 'getSettings')
        .mockResolvedValue({ ...enabled, is_enabled: false, auto_issue: false });
      return { service, events };
    }

    it('nunca configurada: dos facturas dejan UNA alerta leve con 2 ocurrencias', async () => {
      const { service, events } = disabledService(null);

      const first = await service.issueForInvoice(50, { source: 'payment_succeeded' });
      const second = await service.issueForInvoice(51, { source: 'payment_succeeded' });

      for (const result of [first, second]) {
        expect(result).toEqual({
          skipped: true,
          reason: 'subscription_fiscal_billing_disabled',
        });
      }
      expect(events()).toHaveLength(2);
      for (const event of events()) {
        expect(event).toEqual(
          expect.objectContaining({
            source: 'fiscal',
            severity: 'warning',
            groupKey: 'fiscal|subscription_billing_disabled',
            errorType:
              'subscription_invoice_skipped:subscription_fiscal_billing_disabled',
          }),
        );
        expect(event.context.entityId).toBeUndefined();
      }
      const alerts = alertsByGroup(events());
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual(
        expect.objectContaining({ severity: 'warning', occurrences: 2 }),
      );
      expect(alerts[0].details).toEqual(
        expect.objectContaining({
          'Última factura de suscripción (id)': 51,
          'Configuración nunca habilitada': true,
        }),
      );
    });

    it('configuración guardada sin is_enabled también cuenta como nunca habilitada', async () => {
      const { service, events } = disabledService({ auto_issue: true });
      await service.issueForInvoice(50);
      expect(events()[0]).toEqual(
        expect.objectContaining({ severity: 'warning' }),
      );
    });

    it('habilitada y luego apagada: la misma alerta única es grave', async () => {
      const { service, events } = disabledService({
        ...enabled,
        is_enabled: false,
      });

      await service.issueForInvoice(50);
      await service.issueForInvoice(51);

      const alerts = alertsByGroup(events());
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toEqual(
        expect.objectContaining({ severity: 'critical', occurrences: 2 }),
      );
      expect(events()[0].groupKey).toBe('fiscal|subscription_billing_disabled');
    });

    it('la misma factura repetida dentro del throttle no suma otra ocurrencia', async () => {
      const { service, events } = disabledService(null);
      await service.issueForInvoice(50);
      await service.issueForInvoice(50);
      expect(events()).toHaveLength(1);
    });
  });

  it('comercio sin NIT: devuelve el mismo skipped y deja alerta grave con la organización', async () => {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const service = buildFiscalService({ fiscalAlerts });
    jest.spyOn(service as any, 'getSettings').mockResolvedValue(enabled);
    jest
      .spyOn(service as any, 'loadSubscriptionInvoice')
      .mockResolvedValue(paidInvoice);
    jest
      .spyOn(service as any, 'missingCustomerFiscalData')
      .mockReturnValue(['tax_id', 'legal_name']);

    const result = await service.issueForInvoice(50);

    expect(result).toEqual({
      skipped: true,
      reason: 'subscription_customer_fiscal_data_incomplete',
      missing_fields: ['tax_id', 'legal_name'],
    });
    expect(events()).toEqual([
      expect.objectContaining({
        severity: 'critical',
        organizationId: 7,
        message: 'Faltan: tax_id, legal_name',
      }),
    ]);
  });

  it('la DIAN rechaza: devuelve la transmisión y deja alerta grave de emisión fallida', async () => {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const rejected = {
      id: 77,
      transmission_status: 'rejected',
      error_message: 'FAD06',
    };
    const service = buildFiscalService({
      fiscalAlerts,
      prisma: {
        fiscal_transmissions: {
          findUnique: jest.fn().mockResolvedValue(rejected),
        },
      },
      dianProvider: {
        sendInvoice: jest.fn().mockResolvedValue({ success: false }),
      },
    });
    const internals = service as any;
    jest.spyOn(internals, 'getSettings').mockResolvedValue(enabled);
    jest.spyOn(internals, 'loadSubscriptionInvoice').mockResolvedValue(paidInvoice);
    jest.spyOn(internals, 'missingCustomerFiscalData').mockReturnValue([]);
    jest.spyOn(internals, 'getActiveConfig').mockResolvedValue({ id: 15 });
    jest.spyOn(internals, 'loadInvoiceResolution').mockResolvedValue({ id: 12 });
    jest
      .spyOn(internals, 'evaluateEmitReadiness')
      .mockReturnValue({ emittable: true, blockers: [], warnings: [] });
    jest.spyOn(internals, 'ensureTransmission').mockResolvedValue({
      id: 77,
      transmission_status: 'queued',
      document_number: 'VEND17',
    });
    jest.spyOn(internals, 'markSubmitted').mockResolvedValue(undefined);
    jest.spyOn(internals, 'buildProviderData').mockReturnValue({});
    const markRejected = jest
      .spyOn(internals, 'markRejected')
      .mockResolvedValue(undefined);

    const result = await service.issueForInvoice(50);

    expect(markRejected).toHaveBeenCalledWith(77, { success: false });
    expect(result).toBe(rejected);
    expect(events()).toEqual([
      expect.objectContaining({
        severity: 'critical',
        errorType: 'subscription_invoice_emission_failed:rejected',
        message: 'FAD06',
        details: expect.objectContaining({ 'Transmisión (id)': 77 }),
      }),
    ]);
  });

  it('el barrido alerta las facturas con reintentos agotados (y sigue excluyéndolas)', async () => {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const transmissionsFindMany = jest
      .fn()
      .mockResolvedValueOnce([{ source_id: 49, retry_count: 5 }])
      .mockResolvedValueOnce([]);
    const service = buildFiscalService({
      fiscalAlerts,
      prisma: {
        subscription_invoices: {
          findMany: jest.fn().mockResolvedValue([{ id: 49 }]),
        },
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: 49 }]),
        fiscal_transmissions: { findMany: transmissionsFindMany },
        audit_logs: { create: jest.fn().mockResolvedValue({}) },
      },
    });
    const internals = service as any;
    jest.spyOn(internals, 'getSettings').mockResolvedValue(enabled);
    jest
      .spyOn(internals, 'runInPlatformContext')
      .mockImplementation(async (_settings: unknown, fn: any) => fn());
    const issue = jest.spyOn(service, 'issueForInvoice');

    const result = await service.sweepPendingInvoices();

    expect(issue).not.toHaveBeenCalled();
    expect(result.picked_up).toBe(0);
    expect(events()).toEqual([
      expect.objectContaining({
        severity: 'critical',
        groupKey: 'fiscal|subscription_invoice|49|retry_exhausted',
      }),
    ]);
  });
});

describe('SubscriptionFiscalListener · fallo no bloqueante con alerta', () => {
  it('la emisión lanza («No existe la resolución…»): no rompe el pago y deja alerta grave con el error', async () => {
    const { service: fiscalAlerts, events } = alertsWithSpy();
    const fiscalService = {
      issueForInvoice: jest
        .fn()
        .mockRejectedValue(
          new Error(
            'No existe la resolución 12 de factura de venta para la entidad contable de la plataforma',
          ),
        ),
    };
    const listener = new SubscriptionFiscalListener(
      fiscalService as any,
      fiscalAlerts,
    );

    await expect(
      listener.onSubscriptionPaymentSucceeded({ invoiceId: 50, paymentId: 67 }),
    ).resolves.toBeUndefined();

    expect(events()).toEqual([
      expect.objectContaining({
        source: 'fiscal',
        severity: 'critical',
        errorType: 'subscription_invoice_emission_failed:exception',
        groupKey: 'fiscal|subscription_invoice|50|failed|exception',
        message: expect.stringContaining('No existe la resolución 12'),
      }),
    ]);
  });
});
