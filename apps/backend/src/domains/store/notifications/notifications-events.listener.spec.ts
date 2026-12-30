import { INSTALLMENT_OVERDUE_STAFF_FAILED } from '../../../jobs/credit-installment-overdue.job';
import { NotificationsEventsListener } from './notifications-events.listener';
import { AppointmentQueueService } from '../reservations/appointment-queue/appointment-queue.service';

describe('NotificationsEventsListener — appointment redesign handlers', () => {
  function buildListener() {
    const notificationsService = {
      createAndBroadcast: jest.fn().mockResolvedValue({}),
      sendToUser: jest.fn().mockResolvedValue({}),
    } as any;
    const globalPrisma = {} as any;
    const emailService = {} as any;
    const s3Service = {} as any;
    const appointmentQueueService = {
      refreshAndBroadcastQueue: jest.fn().mockResolvedValue({ updated: 0, promoted: null }),
    } as any;
    // Sexta dependencia del constructor. Faltaba: la suite entera fallaba con
    // «Test suite failed to run» (TS2554), es decir CERO pruebas ejecutadas —
    // y un cero no aparece como rojo en el recuento de «Tests», sólo en el de
    // «Test Suites».
    const eventEmitter = { emit: jest.fn() } as any;
    // Séptima dependencia (InvoiceDeliveryService), añadida después: no la
    // ejercita ningún test de este bloque (son los handlers de citas), pero
    // el constructor real ya la exige.
    const invoiceDeliveryService = { deliver: jest.fn() } as any;

    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      emailService,
      s3Service,
      appointmentQueueService,
      eventEmitter,
      invoiceDeliveryService,
    );

    return {
      listener,
      notificationsService,
      appointmentQueueService,
      eventEmitter,
    };
  }

  it('the customer withdrawing a reschedule request tells the team under its own staff flow (variant staff)', async () => {
    const { listener, notificationsService } = buildListener();
    const event = { store_id: 1, booking_id: 42, booking_number: 'BKG-1', request_id: 7, customer_id: 30 };
    await listener.handleBookingRescheduleCancelled({ ...event, cancelled_by_user_id: null });
    await listener.handleBookingRescheduleCancelled({ ...event, cancelled_by_user_id: 30 });
    expect(notificationsService.sendToUser).toHaveBeenCalledTimes(2);
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(2);
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      1,
      'booking_reschedule_cancelled',
      'Solicitud de reprogramación retirada',
      expect.stringContaining('BKG-1'),
      expect.objectContaining({ booking_id: 42, request_id: 7, flow_variant: 'staff', route: '/admin/reservations' }),
    );
  });

  it('a reschedule request withdrawn by the team itself does not tell the team', async () => {
    const { listener, notificationsService } = buildListener();
    await listener.handleBookingRescheduleCancelled({
      store_id: 1, booking_id: 42, booking_number: 'BKG-1', request_id: 7, customer_id: 30, cancelled_by_user_id: 99,
    });
    expect(notificationsService.sendToUser).toHaveBeenCalledTimes(1);
    expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('handleAppointmentUpcoming emits appointment_upcoming with the right payload', async () => {
    const { listener, notificationsService } = buildListener();
    await listener.handleAppointmentUpcoming({
      store_id: 1,
      booking_id: 42,
      booking_number: 'BKG-1',
      proximity_minutes: 15,
      customer_name: 'Juan Pérez',
      service_name: 'Corte',
      date: '2026-07-18',
      start_time: '10:00',
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      1,
      'appointment_upcoming',
      'Tu cita está por comenzar',
      expect.stringContaining('Juan Pérez'),
      expect.objectContaining({
        booking_id: 42,
        proximity_minutes: 15,
        kind: 'proximity',
      }),
    );
  });

  it('handleAppointmentCheckedIn emits appointment_checked_in', async () => {
    const { listener, notificationsService } = buildListener();
    await listener.handleAppointmentCheckedIn({
      store_id: 2,
      booking_id: 99,
      booking_number: 'BKG-99',
      customer_name: 'Ana',
      service_name: 'Color',
      provider_id: 7,
    });
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      2,
      'appointment_checked_in',
      'Cliente en sala de espera',
      expect.stringContaining('Ana'),
      expect.objectContaining({ booking_id: 99, provider_id: 7, kind: 'arrival' }),
    );
  });

  it('handleBookingArrivalRecorded triggers queue refresh and survives queue errors', async () => {
    const { listener, appointmentQueueService } = buildListener();
    appointmentQueueService.refreshAndBroadcastQueue.mockRejectedValueOnce(
      new Error('queue blew up'),
    );

    await expect(
      listener.handleBookingArrivalRecorded({
        store_id: 3,
        booking_id: 100,
        date: '2026-07-18',
      }),
    ).resolves.toBeUndefined();

    expect(appointmentQueueService.refreshAndBroadcastQueue).toHaveBeenCalledWith(
      3,
      '2026-07-18',
    );
  });

  it('handleBookingDoubleBooking alerts staff with booking_attending', async () => {
    const { listener, notificationsService } = buildListener();
    await listener.handleBookingDoubleBooking({
      store_id: 4,
      booking_id: 50,
      booking_number: 'BKG-50',
    });
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      4,
      'booking_attending',
      'Doble booking detectado',
      expect.stringContaining('BKG-50'),
      expect.objectContaining({ booking_id: 50, kind: 'double_booking' }),
    );
  });
  /**
   * Asunto DIAN — Anexo Técnico FEV 1.9 §9.1. La función pura tiene su propio
   * spec (`dian-email-subject.util.spec.ts`); lo que se prueba aquí es el
   * CABLEADO: de qué columnas sale cada campo y qué pasa cuando la identidad
   * fiscal está incompleta. Se invoca el método privado a propósito: la
   * alternativa —conducir `handleInvoicePdfGenerated` completo— exige simular
   * Prisma, S3 y el servicio de correo, y probaría el envío, no la decisión.
   */
  describe('buildInvoiceEmailSubject', () => {
    function subjectOf(invoice: any, fallbackName = 'FALLBACK SAS'): string {
      const { listener } = buildListener();
      return (listener as any).buildInvoiceEmailSubject(invoice, fallbackName);
    }

    const ELECTRONIC = {
      invoice_number: 'FVET2254',
      invoice_type: 'sales_invoice',
      dian_status: 'accepted',
    };

    it('arma los cinco campos del anexo a partir de la organización', () => {
      expect(
        subjectOf({
          ...ELECTRONIC,
          organization: {
            name: 'Texmall Store',
            legal_name: 'TEXMALL SAS',
            tax_id: '901280137-1',
            fiscal_scope: 'ORGANIZATION',
            organization_settings: { settings: {} },
          },
          store: null,
        }),
      ).toBe('901280137;TEXMALL SAS;FVET2254;01;Texmall Store');
    });

    it('bajo fiscal_scope = STORE lee la identidad de los ajustes de la TIENDA', () => {
      // Éste es el defecto que el cableado cierra: el listener leía
      // `organizations.tax_id` a pelo, así que el asunto salía con el NIT de la
      // organización mientras el XML se firmaba con el de la tienda.
      const subject = subjectOf({
        ...ELECTRONIC,
        organization: {
          name: 'Grupo Matriz',
          legal_name: 'GRUPO MATRIZ SAS',
          tax_id: '900111222-1',
          fiscal_scope: 'STORE',
          organization_settings: { settings: { fiscal_data: { nit: '900111222' } } },
        },
        store: {
          name: 'Sucursal Chapinero',
          legal_name: 'SUCURSAL CHAPINERO SAS',
          tax_id: '901280137',
          store_settings: {
            settings: {
              fiscal_data: { nit: '901280137-1', legal_name: 'TEXMALL SAS' },
            },
          },
        },
      });
      expect(subject).toBe('901280137;TEXMALL SAS;FVET2254;01;Sucursal Chapinero');
      expect(subject).not.toContain('900111222');
    });

    it('el recibo interno (dian_status not_applicable) conserva el asunto legible', () => {
      expect(
        subjectOf({
          ...ELECTRONIC,
          dian_status: 'not_applicable',
          organization: {
            name: 'Texmall Store',
            legal_name: 'TEXMALL SAS',
            tax_id: '901280137-1',
            fiscal_scope: 'ORGANIZATION',
          },
          store: null,
        }),
      ).toBe('FALLBACK SAS - Factura FVET2254');
    });

    it('una identidad fiscal incompleta cae al asunto legible, NO tumba el correo', () => {
      expect(
        subjectOf({
          ...ELECTRONIC,
          organization: {
            name: null,
            legal_name: null,
            tax_id: null,
            fiscal_scope: 'ORGANIZATION',
            organization_settings: { settings: {} },
          },
          store: null,
        }),
      ).toBe('FALLBACK SAS - Factura FVET2254');
    });

    it('un tipo sin código de emisión cae al asunto legible en vez de inventarlo', () => {
      // `equivalent_adjustment_note` es '93' débito o '94' crédito según el
      // numeral 16.3, y el tipo interno no distingue: el resolvedor devuelve
      // undefined y el builder lanza, así que el asunto normativo no se emite.
      expect(
        subjectOf({
          ...ELECTRONIC,
          invoice_type: 'equivalent_adjustment_note',
          organization: {
            name: 'Texmall Store',
            legal_name: 'TEXMALL SAS',
            tax_id: '901280137-1',
            fiscal_scope: 'ORGANIZATION',
          },
          store: null,
        }),
      ).toBe('FALLBACK SAS - Factura FVET2254');
    });
  });
});

/**
 * E.10 (2026-08-25) — la entrega PRIMARIA al adquiriente (Anexo Técnico 1.9
 * §9.1) vive en `handleInvoicePdfGenerated`. El hallazgo que motivó esto: se
 * estampaba `email_sent_at` con sólo mirar `result.success` del proveedor de
 * correo, así que un correo enviado con CERO adjuntos (PDF no descargable de
 * S3 + factura sin `xml_document`) quedaba contado como "entregado" — 16 de
 * 95 facturas así, sin ninguna fila en `invoice_delivery_events` para
 * auditarlo.
 *
 * F-160 (2026-09-13) — desde entonces el handler dejó de armar el zip y
 * llamar al proveedor de correo DIRECTAMENTE: delega TODO en
 * `InvoiceDeliveryService.deliver()` (comentario "Entrega normativa —
 * delegada, NO reimplementada", `notifications-events.listener.ts:830-874`).
 * Estos tres tests seguían mockeando `s3Service.downloadImage` /
 * `emailService.send*` / `globalPrisma.invoice_delivery_events.create`
 * directamente — un camino que el handler ya no ejecuta — así que corrían en
 * rojo con razón contra un `invoiceDeliveryService.deliver` sin
 * `mockResolvedValue` (de ahí el `TypeError: Cannot read properties of
 * undefined (reading 'zip_name')`). Reapuntados al colaborador real: se
 * mockea `invoice_delivery_service.deliver()` y se observa lo único que
 * SIGUE siendo responsabilidad de este handler — si `deliver()` devolvió un
 * `zip_name` real, estampar `email_sent_at`; si no (o si `deliver()` lanzó),
 * no estampar y no dejar escapar el error. El armado del zip, el envío por
 * proveedor y la fila de `invoice_delivery_events` son responsabilidad de
 * `InvoiceDeliveryService` y ya tienen su propia cobertura en
 * `invoice-delivery.service.spec.ts` — no se reimplementan acá.
 *
 * Se construye el listener con mocks completos (Prisma/S3/email) y se llama
 * al método PÚBLICO tal como lo dispara el event emitter real — no el
 * método privado — porque lo que se prueba aquí es la decisión que cruza
 * "¿`deliver()` devolvió zip?" con "¿estampar la idempotencia?", que vive en
 * el cuerpo del handler, no en una función pura extraíble.
 */
describe('NotificationsEventsListener.handleInvoicePdfGenerated (E.10)', () => {
  function buildInvoiceRow(overrides: Record<string, any> = {}) {
    return {
      id: 501,
      invoice_number: 'FVET9001',
      invoice_type: 'sales_invoice',
      invoice_items: [],
      subtotal_amount: 100,
      discount_amount: 0,
      tax_amount: 19,
      withholding_amount: 0,
      total_amount: 119,
      currency: 'COP',
      cufe: 'cufe-fake',
      notes: null,
      issue_date: new Date('2026-08-20'),
      due_date: null,
      xml_document: null,
      email_sent_at: null,
      organization_id: 6,
      store_id: 10,
      customer: { id: 200, first_name: 'Ana', last_name: 'Ríos', email: 'ana@example.com' },
      customer_name: null,
      organization: {
        id: 6, name: 'Roku', legal_name: 'ROKU SAS', tax_id: '900000000',
        phone: null, email: null, addresses: [], fiscal_scope: 'ORGANIZATION',
        document_type: null, person_type: null, organization_settings: null,
      },
      store: { id: 10, name: 'Roku Store', legal_name: null, tax_id: null, store_settings: null },
      ...overrides,
    };
  }

  function buildListenerWithMocks(invoiceRow: any) {
    const notificationsService = { createAndBroadcast: jest.fn() } as any;
    const invoicesUpdate = jest.fn().mockResolvedValue({});
    const globalPrisma = {
      invoices: {
        findUnique: jest.fn().mockResolvedValue(invoiceRow),
        update: invoicesUpdate,
      },
    } as any;
    // F-160: `s3Service`/`emailService` ya no los toca este handler — la
    // descarga del PDF, el armado del zip y el envío por proveedor viven
    // dentro de `InvoiceDeliveryService.deliver()`. Se dejan vacíos a
    // propósito para que ningún assert futuro vuelva a apoyarse en un
    // camino muerto.
    const emailService = {} as any;
    const s3Service = {} as any;
    const appointmentQueueService = {} as any;
    const eventEmitter = { emit: jest.fn() } as any;
    // Séptima dependencia — hoy el colaborador real que hace el trabajo de
    // entrega. Se resuelve/rechaza por test.
    const invoiceDeliveryService = { deliver: jest.fn() } as any;

    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      emailService,
      s3Service,
      appointmentQueueService,
      eventEmitter,
      invoiceDeliveryService,
    );

    return { listener, invoicesUpdate, invoiceDeliveryService };
  }

  it('deliver() sin zip (sin adjunto normativo): NO estampa email_sent_at', async () => {
    const invoiceRow = buildInvoiceRow();
    const { listener, invoicesUpdate, invoiceDeliveryService } =
      buildListenerWithMocks(invoiceRow);

    // Sin adjunto normativo, `deliver()` declara `zip_name: null` — esa
    // decisión hoy vive en `InvoiceDeliveryService`, no en este listener
    // (ver `invoice-delivery.service.spec.ts` para su cobertura).
    invoiceDeliveryService.deliver.mockResolvedValue({
      invoice_id: 501,
      invoice_number: 'FVET9001',
      recipient: 'ana@example.com',
      zip_name: null,
      message_id: undefined,
    });

    await listener.handleInvoicePdfGenerated({
      invoice_id: 501,
      pdf_key: 'invoices/does-not-exist.pdf',
    });

    expect(invoiceDeliveryService.deliver).toHaveBeenCalledWith(501, {
      email: 'ana@example.com',
    });
    expect(invoicesUpdate).not.toHaveBeenCalled();
  });

  it('deliver() con zip: estampa email_sent_at', async () => {
    const invoiceRow = buildInvoiceRow();
    const { listener, invoicesUpdate, invoiceDeliveryService } =
      buildListenerWithMocks(invoiceRow);

    invoiceDeliveryService.deliver.mockResolvedValue({
      invoice_id: 501,
      invoice_number: 'FVET9001',
      recipient: 'ana@example.com',
      zip_name: 'Factura-FVET9001.zip',
      message_id: 'm-2',
    });

    await listener.handleInvoicePdfGenerated({
      invoice_id: 501,
      pdf_key: 'invoices/501.pdf',
    });

    expect(invoiceDeliveryService.deliver).toHaveBeenCalledWith(501, {
      email: 'ana@example.com',
    });
    expect(invoicesUpdate).toHaveBeenCalledWith({
      where: { id: 501 },
      data: { email_sent_at: expect.any(Date) },
    });
  });

  // Release 1900 · P0-1: the guest's invoice has no linked customer.
  it('factura de invitado sin ficha vinculada: se entrega al correo que escribió el comprador', async () => {
    const { listener, invoiceDeliveryService } = buildListenerWithMocks(
      buildInvoiceRow({ customer: null, customer_id: null, order_id: 90, customer_email: 'compras@acme.co' }),
    );
    invoiceDeliveryService.deliver.mockResolvedValue({ zip_name: 'f.zip' });
    await listener.handleInvoicePdfGenerated({ invoice_id: 501, pdf_key: 'k' });
    expect(invoiceDeliveryService.deliver).toHaveBeenCalledWith(501, { email: 'compras@acme.co' });
  });

  it('factura manual sin ficha vinculada (sin orden): sigue sin envío automático', async () => {
    const { listener, invoiceDeliveryService } = buildListenerWithMocks(
      buildInvoiceRow({ customer: null, customer_id: null, order_id: null, customer_email: 'compras@acme.co' }),
    );
    await listener.handleInvoicePdfGenerated({ invoice_id: 501, pdf_key: 'k' });
    expect(invoiceDeliveryService.deliver).not.toHaveBeenCalled();
  });

  // The mock honours the query: the source order is only there if it was asked for.
  const buildNoteListener = (invoice_type: string, source_order_id: number | null) => {
    const row = buildInvoiceRow({
      invoice_type, customer: null, customer_id: null, order_id: null, related_invoice_id: 400,
      customer_email: 'compras@acme.co',
    });
    const mocks = buildListenerWithMocks(row);
    (mocks.listener as any).global_prisma.invoices.findUnique.mockImplementation(async ({ include }: any) => ({
      ...row,
      ...(include.related_invoice ? { related_invoice: { order_id: source_order_id } } : {}),
    }));
    mocks.invoiceDeliveryService.deliver.mockResolvedValue({ zip_name: 'n.zip' });
    return mocks;
  };

  it.each(['credit_note', 'debit_note'])(
    '%s de una factura de invitado: se entrega al correo guardado y queda estampada',
    async (invoice_type) => {
      const { listener, invoicesUpdate, invoiceDeliveryService } = buildNoteListener(invoice_type, 90);
      await listener.handleInvoicePdfGenerated({ invoice_id: 501, pdf_key: 'k' });
      expect(invoiceDeliveryService.deliver).toHaveBeenCalledWith(501, { email: 'compras@acme.co' });
      expect(invoicesUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['credit_note', 'debit_note'])(
    '%s de una factura manual sin ficha ni orden: sigue sin envío automático',
    async (invoice_type) => {
      const { listener, invoiceDeliveryService } = buildNoteListener(invoice_type, null);
      await listener.handleInvoicePdfGenerated({ invoice_id: 501, pdf_key: 'k' });
      expect(invoiceDeliveryService.deliver).not.toHaveBeenCalled();
    },
  );

  it('deliver() lanza (proveedor de correo falló): NO estampa y el error no escapa del handler', async () => {
    const invoiceRow = buildInvoiceRow();
    const { listener, invoicesUpdate, invoiceDeliveryService } =
      buildListenerWithMocks(invoiceRow);

    // `deliver()` ya escribió su propia fila en `invoice_delivery_events`
    // (status=error, provider_error) ANTES de lanzar — responsabilidad suya,
    // cubierta en `invoice-delivery.service.spec.ts`. Lo que sí es
    // responsabilidad de ESTE handler es no dejar escapar la excepción
    // (try/catch a nivel de listener, `notifications-events.listener.ts`
    // ~:908-913) y no estampar la idempotencia sobre una entrega que no
    // ocurrió.
    invoiceDeliveryService.deliver.mockRejectedValue(new Error('SMTP timeout'));

    await expect(
      listener.handleInvoicePdfGenerated({
        invoice_id: 501,
        pdf_key: 'invoices/501.pdf',
      }),
    ).resolves.toBeUndefined();

    expect(invoiceDeliveryService.deliver).toHaveBeenCalledWith(501, {
      email: 'ana@example.com',
    });
    expect(invoicesUpdate).not.toHaveBeenCalled();
  });
});

describe('NotificationsEventsListener — CRM SMS spend cap', () => {
  it('notifies the store that SMS were paused, with the spend data', async () => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    await listener.handleSmsSpendLimitReached({
      store_id: 10,
      channel_id: 7,
      period_start: '2026-10-01',
      limit: 20,
      used: 19.995,
      attempted_cost: 0.0075,
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'crm_sms_spend_limit_reached',
      'Tope de SMS alcanzado',
      'Los SMS de este mes se pausaron: se usaron 19.995 USD (20 USD). Sube el tope en Configuración → Conectores → Mensajes (SMS) para seguir enviando.',
      { channel_id: 7, period_start: '2026-10-01', limit: 20, used: 19.995 },
    );
  });
});

describe('NotificationsEventsListener — comprobante de transferencia por confirmar', () => {
  it('notifies the store with a link to the payment requests to review', async () => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    await listener.handlePaymentRequestReceiptSubmitted({
      store_id: 10,
      payment_request_id: 5,
      amount: 400000,
      purpose: 'service_deposit',
      description: 'Anticipo Cava 3',
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'payment_received',
      'Comprobante por confirmar',
      'Un cliente subió el comprobante de transferencia de «Anticipo Cava 3». Revísalo para confirmar el pago.',
      {
        payment_request_id: 5,
        amount: 400000,
        purpose: 'service_deposit',
        route: '/admin/reservations/payment-requests',
        flow_variant: 'receipt_submitted',
      },
    );
  });
});

describe('NotificationsEventsListener — comprobante de reserva sin revisar (QUI-1063c)', () => {
  it('reminds the store how long the receipt has waited and that the booking does not expire', async () => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    await listener.handlePaymentRequestReviewReminder({
      store_id: 10,
      payment_request_id: 70,
      purpose: 'lodging_hold:40',
      description: 'Reserva H-0040 · Doble',
      amount: 225000,
      days: 2,
      submitted_at: '2026-12-03T10:00:00.000Z',
      hold_open: true,
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'payment_received',
      'Comprobante sin revisar',
      'El comprobante de transferencia de «Reserva H-0040 · Doble» lleva 48 h en revisión. La reserva no vence mientras tanto: confírmalo o recházalo.',
      {
        payment_request_id: 70,
        amount: 225000,
        purpose: 'lodging_hold:40',
        review_reminder_day: 2,
        submitted_at: '2026-12-03T10:00:00.000Z',
        route: '/admin/reservations/payment-requests',
        flow_variant: 'receipt_submitted',
      },
      // QUI-1196: the job runs every hour and dedupes by the bell row;
      // with the bell off the stable key keeps the e-mail to one per day.
      { dedupe_key: 'payment_review_reminder:70:2026-12-03T10:00:00.000Z:2' },
    );
  });
});

describe('NotificationsEventsListener — comprobante sin revisar de una reserva ya confirmada (QUI-1063c, P3-7)', () => {
  it('does not claim the booking never expires once the desk confirmed it by hand', async () => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    await listener.handlePaymentRequestReviewReminder({
      store_id: 10,
      payment_request_id: 70,
      purpose: 'lodging_hold:40',
      description: 'Reserva H-0040 · Doble',
      amount: 225000,
      days: 1,
      submitted_at: '2026-12-03T10:00:00.000Z',
      hold_open: false,
    });

    const message = notificationsService.createAndBroadcast.mock.calls[0][3];
    expect(message).toBe(
      'El comprobante de transferencia de «Reserva H-0040 · Doble» lleva 24 h en revisión. La reserva ya no está pendiente de pago: confírmalo o recházalo para cerrar la solicitud.',
    );
    expect(message).not.toContain('no vence');
  });
});

describe('NotificationsEventsListener — recordatorio de cuota de crédito (campana)', () => {
  const baseEvent = {
    store_id: 10,
    installment_id: 5,
    installment_number: 2,
    installments_total: 6,
    order_id: 42,
    order_number: 'POS-0042',
    channel: 'staff' as const,
    due_date: '2026-12-03',
    installment_balance: 166666.5,
    customer_name: 'Ana Pérez',
  };

  function build() {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );
    return { listener, notificationsService };
  }

  it('muestra la fecha como DD/MM/AAAA y los días de anticipación', async () => {
    const { listener, notificationsService } = build();

    await listener.handleCreditInstallmentReminder({ ...baseEvent, days_before: 3 });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'credit_installment_reminder',
      'Cuota de crédito por vencer',
      'Cuota 2 de 6 de POS-0042 (Ana Pérez) vence el 03/12/2026 (en 3 días): $166.666,5',
      { order_id: 42, order_number: 'POS-0042', installment_id: 5 },
    );
  });

  it('el mismo día dice "vence hoy"', async () => {
    const { listener, notificationsService } = build();

    await listener.handleCreditInstallmentReminder({ ...baseEvent, days_before: 0 });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      10,
      'credit_installment_reminder',
      'Cuota de crédito por vencer',
      'Cuota 2 de 6 de POS-0042 (Ana Pérez) vence hoy: $166.666,5',
      expect.any(Object),
    );
  });
});

describe('NotificationsEventsListener.handleBookingStarted — proveedor como usuario', () => {
  function build(provider: any) {
    const notificationsService = {
      sendToUser: jest.fn().mockResolvedValue({}),
      createAndBroadcast: jest.fn().mockResolvedValue({}),
    } as any;
    const globalPrisma = {
      service_providers: { findUnique: jest.fn().mockResolvedValue(provider) },
    } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      {} as any,
      {} as any,
      { refreshAndBroadcastQueue: jest.fn() } as any,
      { emit: jest.fn() } as any,
      { deliver: jest.fn() } as any,
    );
    return { listener, notificationsService };
  }

  const event = {
    store_id: 1,
    booking_id: 42,
    booking_number: 'BKG-1',
    customer_name: 'Juan',
    service_name: 'Corte',
    provider_id: 9,
    date: '2026-11-04',
    start_time: '10:00',
  };

  it('avisa al usuario del proveedor (user_id directo)', async () => {
    const { listener, notificationsService } = build({ user_id: 31, employee: null });
    await listener.handleBookingStarted(event);
    expect(notificationsService.sendToUser).toHaveBeenCalledWith(
      1, 31, 'booking_attending', 'Tu turno: Juan', expect.any(String), expect.any(Object),
    );
  });

  it('proveedor legado de empleado: avisa al usuario del empleado', async () => {
    const { listener, notificationsService } = build({ user_id: null, employee: { user_id: 40 } });
    await listener.handleBookingStarted(event);
    expect(notificationsService.sendToUser).toHaveBeenCalledWith(
      1, 40, 'booking_attending', expect.any(String), expect.any(String), expect.any(Object),
    );
  });
});

describe('NotificationsEventsListener.handleOrderCreated', () => {
  function build() {
    const notificationsService = {
      createAndBroadcast: jest.fn().mockResolvedValue({}),
    } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { deliver: jest.fn() } as any,
    );
    return { listener, notificationsService };
  }

  const event = { store_id: 1, order_id: 10, order_number: 'ORD-1', grand_total: 5000, currency: 'COP' };

  it.each([
    ['ecommerce', 'ecommerce'],
    ['whatsapp', 'whatsapp'],
    ['agent', 'agent'],
  ])('QUI-1196: an order from %s goes through its channel flow, with the same text as before', async (channel, variant) => {
    const { listener, notificationsService } = build();
    await listener.handleOrderCreated({ ...event, channel } as any);
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      1,
      'new_order',
      'Nueva Orden',
      'Orden #ORD-1 por $5000 COP',
      { order_id: 10, order_number: 'ORD-1', flow_variant: variant },
    );
  });

  it.each([['pos'], ['marketplace'], [undefined]])(
    'an order from %s keeps the base flow «Nuevas órdenes», as before',
    async (channel) => {
      const { listener, notificationsService } = build();
      await listener.handleOrderCreated({ ...event, customer_name: 'Ana', channel } as any);
      expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
        1,
        'new_order',
        'Nueva Orden',
        'Orden #ORD-1 de Ana por $5000 COP',
        { order_id: 10, order_number: 'ORD-1' },
      );
    },
  );
});

describe('NotificationsEventsListener.handleOrderStatusChanged', () => {
  function build() {
    const notificationsService = {
      createAndBroadcast: jest.fn().mockResolvedValue({}),
    } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { deliver: jest.fn() } as any,
    );
    return { listener, notificationsService };
  }

  it('does not notify when old_state equals new_state', async () => {
    const { listener, notificationsService } = build();
    await listener.handleOrderStatusChanged({
      store_id: 1,
      order_id: 10,
      order_number: 'SVC-1',
      old_state: 'created',
      new_state: 'created',
    } as any);
    expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('still notifies a real transition', async () => {
    const { listener, notificationsService } = build();
    await listener.handleOrderStatusChanged({
      store_id: 1,
      order_id: 10,
      order_number: 'SVC-1',
      old_state: 'created',
      new_state: 'finished',
    } as any);
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      1,
      'order_status_change',
      'Estado de Orden Actualizado',
      'Orden #SVC-1: created → finished',
      { order_id: 10, order_number: 'SVC-1' },
    );
  });

  it.each([
    ['cancelled', 'cancelled'],
    ['refunded', 'refunded'],
  ])('QUI-1196: a %s order goes through its own flow, with the same text as before', async (new_state, variant) => {
    const { listener, notificationsService } = build();
    await listener.handleOrderStatusChanged({
      store_id: 1,
      order_id: 10,
      order_number: 'SVC-1',
      old_state: 'processing',
      new_state,
    } as any);
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      1,
      'order_status_change',
      'Estado de Orden Actualizado',
      `Orden #SVC-1: processing → ${new_state}`,
      { order_id: 10, order_number: 'SVC-1', flow_variant: variant },
    );
  });
});

describe('NotificationsEventsListener — customer order notifications (QUI-854)', () => {
  function buildListener(order: { customer_id: number | null } | null) {
    const notificationsService = {
      createAndBroadcast: jest.fn().mockResolvedValue({}),
      sendToUser: jest.fn().mockResolvedValue({}),
    } as any;
    const globalPrisma = {
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
    } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      {} as any,
      {} as any,
      { refreshAndBroadcastQueue: jest.fn() } as any,
      { emit: jest.fn() } as any,
      { deliver: jest.fn() } as any,
    );
    return { listener, notificationsService, globalPrisma };
  }

  const statusEvent = {
    store_id: 3,
    order_id: 77,
    order_number: 'ORD-77',
    old_state: 'pending_payment',
    new_state: 'shipped',
  };

  it('sends the order status change to the order customer, scoped to the store', async () => {
    const { listener, notificationsService, globalPrisma } = buildListener({
      customer_id: 12,
    });

    await listener.handleOrderStatusChanged(statusEvent);

    expect(globalPrisma.orders.findFirst).toHaveBeenCalledWith({
      where: { id: 77, store_id: 3 },
      select: { customer_id: true },
    });
    expect(notificationsService.sendToUser).toHaveBeenCalledWith(
      3,
      12,
      'order_status_change',
      'Tu pedido fue actualizado',
      'Tu pedido #ORD-77 ahora está: Enviado',
      {
        order_id: 77,
        order_number: 'ORD-77',
        new_state: 'shipped',
        audience: 'customer',
        flow_variant: 'customer',
        route: '/account/orders/77',
      },
    );
    // Staff broadcast is unchanged.
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      3,
      'order_status_change',
      'Estado de Orden Actualizado',
      'Orden #ORD-77: pending_payment → shipped',
      { order_id: 77, order_number: 'ORD-77' },
    );
  });

  it('does not notify anyone extra when the order has no customer', async () => {
    const { listener, notificationsService } = buildListener({
      customer_id: null,
    });
    await listener.handleOrderStatusChanged(statusEvent);
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('does not notify the customer when the order belongs to another store', async () => {
    const { listener, notificationsService } = buildListener(null);
    await listener.handleOrderStatusChanged(statusEvent);
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });

  it('skips the customer for draft orders and kitchen bridge transitions', async () => {
    const { listener, notificationsService, globalPrisma } = buildListener({
      customer_id: 12,
    });
    await listener.handleOrderStatusChanged({
      ...statusEvent,
      old_state: 'created',
      new_state: 'draft',
    });
    await listener.handleOrderStatusChanged({
      ...statusEvent,
      source: 'kitchen_bridge',
    });
    expect(globalPrisma.orders.findFirst).not.toHaveBeenCalled();
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });

  it('keeps the staff broadcast when the customer lookup fails', async () => {
    const { listener, notificationsService, globalPrisma } = buildListener(null);
    globalPrisma.orders.findFirst.mockRejectedValueOnce(new Error('db down'));
    await expect(
      listener.handleOrderStatusChanged(statusEvent),
    ).resolves.toBeUndefined();
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });

  it('una parada de ruta saldada solo con retención no avisa un pago de $0', async () => {
    const { listener, notificationsService } = buildListener(null);
    const event = {
      store_id: 1, order_id: null as any, order_number: 'ORD-1', currency: 'COP',
      payment_method: 'cash', source_type: 'dispatch_route',
    };
    await listener.handlePaymentReceived({ ...event, amount: 0 });
    expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
    await listener.handlePaymentReceived({ ...event, amount: 500 });
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('QUI-1528: una venta que el cupón deja en $0 no avisa un pago, ni a la tienda ni al cliente', async () => {
    const { listener, notificationsService } = buildListener({ customer_id: 12 });
    await listener.handlePaymentReceived({
      store_id: 3, order_id: 77, order_number: 'ORD-77', amount: 0, currency: 'COP', payment_method: 'cash',
    });
    expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });

  it('sends the payment received to the order customer', async () => {
    const { listener, notificationsService } = buildListener({
      customer_id: 12,
    });
    await listener.handlePaymentReceived({
      store_id: 3,
      order_id: 77,
      order_number: 'ORD-77',
      amount: 50000,
      currency: 'COP',
      payment_method: 'wompi',
    });
    expect(notificationsService.sendToUser).toHaveBeenCalledWith(
      3,
      12,
      'payment_received',
      'Recibimos tu pago',
      'Registramos tu pago de $50000 COP para el pedido #ORD-77',
      {
        order_id: 77,
        order_number: 'ORD-77',
        audience: 'customer',
        flow_variant: 'customer',
        route: '/account/orders/77',
      },
    );
    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      3,
      'payment_received',
      'Pago Recibido',
      'Pago de $50000 COP para orden #ORD-77',
      { order_id: 77, payment_method: 'wompi' },
    );
  });

  it('does not look up a customer for payments without an order', async () => {
    const { listener, notificationsService, globalPrisma } = buildListener({
      customer_id: 12,
    });
    await listener.handlePaymentReceived({
      store_id: 3,
      order_id: undefined as unknown as number,
      order_number: '',
      amount: 1000,
      currency: 'COP',
      payment_method: 'cash',
    });
    expect(globalPrisma.orders.findFirst).not.toHaveBeenCalled();
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });
});

describe('NotificationsEventsListener — pago tardío sin cupo («el pago gana siempre»)', () => {
  it('tells the admin the payment entered but the slot was taken, so they re-book or refund', async () => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

    await listener.handleLatePaymentBookingUnavailable({
      store_id: 3,
      order_id: 300,
      order_number: 'ORD-300',
      booking_id: 12,
      booking_number: 'RSV-12',
      customer_name: 'Ana Ruiz',
      service_name: 'Tour Cocora',
      date: '2026-12-20',
      start_time: '08:00',
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenCalledWith(
      3,
      'payment_received',
      'Pago recibido sin cupo',
      'Pago recibido de Ana Ruiz para Tour Cocora (2026-12-20 08:00), pero el cupo ya se ocupó: re-agéndalo o devuelve el dinero. Pedido ORD-300.',
      { order_id: 300, order_number: 'ORD-300', booking_id: 12, booking_number: 'RSV-12', reason: 'late_payment_booking_unavailable', flow_variant: 'late_payment' },
    );

    // A booking the team cancelled on purpose gets its own wording (#1512 r2 P1-1).
    await listener.handleLatePaymentBookingUnavailable({
      store_id: 3,
      order_id: 300,
      order_number: 'ORD-300',
      booking_id: 12,
      booking_number: 'RSV-12',
      customer_name: 'Ana Ruiz',
      service_name: 'Tour Cocora',
      date: '2026-12-20',
      start_time: '08:00',
      reason: 'cancelled_by_team',
    });

    expect(notificationsService.createAndBroadcast).toHaveBeenLastCalledWith(
      3,
      'payment_received',
      'Pago recibido de cita cancelada',
      'Pago recibido de Ana Ruiz para Tour Cocora (2026-12-20 08:00), pero la cita fue cancelada por el equipo: re-agéndala o devuelve el dinero. Pedido ORD-300.',
      { order_id: 300, order_number: 'ORD-300', booking_id: 12, booking_number: 'RSV-12', reason: 'late_payment_booking_cancelled_by_team', flow_variant: 'late_payment' },
    );
  });
});

describe('NotificationsEventsListener — correos a clientes con su flujo (QUI-1196)', () => {
  function build(sendDefault: boolean | null) {
    const globalPrisma = {
      users: {
        findUnique: jest.fn().mockResolvedValue({ email: 'ana@shop.co', first_name: 'Ana', last_name: 'Ruiz' }),
      },
      stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Sol' }) },
    } as any;
    const emailService = { sendEmail: jest.fn().mockResolvedValue({ success: true }) } as any;
    const customerFlows =
      sendDefault === null
        ? undefined
        : ({
            send: jest.fn().mockResolvedValue({
              send_default_email: sendDefault,
              email: null,
              whatsapp: null,
            }),
          } as any);
    const listener = new NotificationsEventsListener(
      {
        createAndBroadcast: jest.fn().mockResolvedValue({}),
        sendToUser: jest.fn().mockResolvedValue({}),
      } as any,
      globalPrisma,
      emailService,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      customerFlows,
    );
    jest.spyOn(listener as any, 'resolveFromForAction').mockResolvedValue(null);
    jest.spyOn(listener as any, 'buildPublicFormUrl').mockResolvedValue('https://tienda.test/form/tok');
    return { listener, emailService, customerFlows };
  }

  const approved = {
    store_id: 7,
    booking_id: 3,
    booking_number: 'RES-3',
    request_id: 1,
    new_date: '2026-12-20',
    new_start_time: '10:00',
    new_end_time: '11:00',
    customer_id: 9,
    decision_reason: null,
    decided_by_user_id: 2,
  };
  const rejected = { ...approved, decision_reason: 'Sin cupo' };
  const submission = { store_id: 7, submission_id: 5, token: 'tok', booking_id: 3, customer_id: 9 };

  it('reprogramación aprobada: pregunta a su flujo con la reserva y manda el correo de siempre', async () => {
    const { listener, emailService, customerFlows } = build(true);
    await listener.handleBookingRescheduleApproved(approved);
    expect(customerFlows.send).toHaveBeenCalledWith({
      storeId: 7,
      flow_key: 'booking_reschedule_approved',
      recipient: { customer_id: 9, email: 'ana@shop.co' },
      context: { customer_id: 9, booking_id: 3 },
    });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('flujo apagado o plantilla enviada: sin el correo de siempre', async () => {
    const off = build(false);
    await off.listener.handleBookingRescheduleApproved(approved);
    await off.listener.handleBookingRescheduleRejected(rejected);
    await off.listener.handleSubmissionCreated(submission);
    expect(off.customerFlows.send.mock.calls.map(([call]: any[]) => call.flow_key)).toEqual([
      'booking_reschedule_approved',
      'booking_reschedule_rejected',
      'data_collection_form',
    ]);
    expect(off.emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('formulario de preconsulta encendido: sale el correo con el enlace', async () => {
    const { listener, emailService } = build(true);
    await listener.handleSubmissionCreated(submission);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail.mock.calls[0][2]).toContain('https://tienda.test/form/tok');
  });

  it('formulario de preconsulta: el enlace viaja como variable obligatoria del flujo', async () => {
    const { listener, customerFlows } = build(true);
    await listener.handleSubmissionCreated(submission);
    expect(customerFlows.send).toHaveBeenCalledWith(
      expect.objectContaining({
        flow_key: 'data_collection_form',
        context: expect.objectContaining({
          extra: { data_collection: { form_url: 'https://tienda.test/form/tok' } },
        }),
      }),
    );
  });

  it('r20 H10: cliente sin correo: el formulario pasa igual por su remitente (WhatsApp), sin el correo de siempre', async () => {
    const { listener, emailService, customerFlows } = build(true);
    (listener as any).global_prisma.users.findUnique.mockResolvedValue({ email: null, first_name: 'Ana', last_name: 'Ruiz' });
    await listener.handleSubmissionCreated(submission);
    expect(customerFlows.send).toHaveBeenCalledWith(
      expect.objectContaining({
        flow_key: 'data_collection_form',
        recipient: { customer_id: 9, email: null },
      }),
    );
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  it('sin el módulo de flujos (cableado antiguo) los correos salen como antes', async () => {
    const { listener, emailService } = build(null);
    await listener.handleBookingRescheduleRejected(rejected);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
  });
});

// QUI-1196 (S8.4): the copies the store chose for the flow get one notice per
// order, not one per carrier.
describe('NotificationsEventsListener.handleOrderAwaitingCarrier', () => {
  it('avisa a todos los repartidores en una sola llamada', async () => {
    const notificationsService = {
      sendToUsers: jest.fn().mockResolvedValue([]),
      createAndBroadcast: jest.fn().mockResolvedValue({}),
    } as any;
    const globalPrisma = {
      store_users: { findMany: jest.fn().mockResolvedValue([{ user_id: 11 }, { user_id: 12 }]) },
      orders: { findUnique: jest.fn().mockResolvedValue({ order_number: 'ORD-7' }) },
    } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { deliver: jest.fn() } as any,
    );
    await listener.handleOrderAwaitingCarrier({ order_id: 7, store_id: 1 });
    expect(notificationsService.sendToUsers).toHaveBeenCalledTimes(1);
    expect(notificationsService.sendToUsers).toHaveBeenCalledWith(
      1,
      [11, 12],
      'order_awaiting_carrier',
      'Pedido disponible para reparto',
      'El pedido #ORD-7 está disponible para tomar',
      expect.objectContaining({ order_id: 7 }),
    );
    expect(notificationsService.createAndBroadcast).not.toHaveBeenCalled();
  });
});

describe('NotificationsEventsListener — pago rechazado (QUI-1197)', () => {
  const build = (order: unknown) => {
    const notificationsService = { sendToUser: jest.fn().mockResolvedValue({}) } as any;
    const globalPrisma = { orders: { findFirst: jest.fn().mockResolvedValue(order) } } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      globalPrisma,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );
    return { listener, notificationsService, globalPrisma };
  };

  const event = {
    store_id: 10,
    organization_id: 1,
    order_id: 55,
    order_number: 'ORD-77',
    payment_id: 9,
    amount: 59500,
    reason: 'Monto no coincide',
  };

  it('avisa al cliente de la orden con el motivo y la ruta del pedido', async () => {
    const { listener, notificationsService, globalPrisma } = build({ customer_id: 42 });

    await listener.handlePaymentRejected(event);

    expect(globalPrisma.orders.findFirst).toHaveBeenCalledWith({
      where: { id: 55, store_id: 10 },
      select: { customer_id: true },
    });
    expect(notificationsService.sendToUser).toHaveBeenCalledWith(
      10,
      42,
      'payment_rejected',
      'No pudimos confirmar tu pago',
      'Revisamos el comprobante de tu pedido #ORD-77 y no pudimos confirmarlo. Motivo: Monto no coincide. Puedes subir un nuevo comprobante desde tu pedido.',
      expect.objectContaining({
        order_id: 55,
        payment_id: 9,
        reason: 'Monto no coincide',
        audience: 'customer',
        route: '/account/orders/55',
      }),
    );
  });

  it('orden sin cliente: no notifica', async () => {
    const { listener, notificationsService } = build({ customer_id: null });
    await listener.handlePaymentRejected(event);
    expect(notificationsService.sendToUser).not.toHaveBeenCalled();
  });

  it('un fallo al notificar no rompe el flujo del personal', async () => {
    const { listener, notificationsService } = build({ customer_id: 42 });
    notificationsService.sendToUser.mockRejectedValue(new Error('push caído'));
    await expect(listener.handlePaymentRejected(event)).resolves.toBeUndefined();
  });
});

describe('NotificationsEventsListener — cuota vencida', () => {
  const overdue = (audiences?: { staff: boolean; customer: boolean }) => ({
    store_id: 3,
    credit_id: 41,
    credit_number: 'ORD-41',
    installment_id: 1,
    installment_number: 1,
    customer_id: 9,
    amount: 1500.5,
    due_date: new Date('2026-12-07T00:00:00Z'),
    ...(audiences && { audiences }),
  });
  const build = (createAndBroadcast: jest.Mock) =>
    new NotificationsEventsListener(
      { createAndBroadcast } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );

  it('desde el job: si la campana no se escribe, lo dice para que el job libere la reserva', async () => {
    const createAndBroadcast = jest.fn().mockRejectedValue(new Error('db down'));
    const result = await build(createAndBroadcast).handleInstallmentOverdue(overdue({ staff: true, customer: false }));
    expect(result).toBe(INSTALLMENT_OVERDUE_STAFF_FAILED);
    expect(createAndBroadcast.mock.calls[0][5]).toEqual({ rethrow: true });
  });

  it('desde el job: con el aviso escrito no devuelve nada', async () => {
    const createAndBroadcast = jest.fn().mockResolvedValue(null);
    const result = await build(createAndBroadcast).handleInstallmentOverdue(overdue({ staff: true, customer: false }));
    expect(result).toBeUndefined();
  });

  it('sin el job (otro emisor): no pide relanzar, como antes', async () => {
    const createAndBroadcast = jest.fn().mockResolvedValue({});
    await build(createAndBroadcast).handleInstallmentOverdue(overdue());
    expect(createAndBroadcast.mock.calls[0][5]).toEqual({ rethrow: false });
  });
});

describe('NotificationsEventsListener — pago en línea de más (QUI-1343)', () => {
  it.each([
    ['asentado en parte', { amount: 10000, received_amount: 60000 }],
    ['normal', { amount: 60000 }],
  ])('pago %s: el aviso dice lo que entró de verdad', async (_case, money) => {
    const notificationsService = { createAndBroadcast: jest.fn().mockResolvedValue({}) } as any;
    const listener = new NotificationsEventsListener(
      notificationsService,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );
    const toCustomer = jest.spyOn(listener as any, 'notifyOrderCustomer').mockResolvedValue(undefined);
    await listener.handlePaymentReceived({
      store_id: 3, order_id: 12, order_number: 'P-12', currency: 'COP', payment_method: 'Wompi', ...money,
    });
    expect(notificationsService.createAndBroadcast.mock.calls[0][3]).toContain('$60000 COP');
    expect(toCustomer.mock.calls[0][4]).toContain('$60000 COP');
  });
});
