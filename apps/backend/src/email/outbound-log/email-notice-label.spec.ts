import {
  INVOICE_ZIP_DESCRIPTION,
  emailAttachmentDescription,
  emailNoticeLabel,
} from './email-notice-label';

describe('emailNoticeLabel (QUI-1198 r1 H4)', () => {
  it.each([
    ['invoice_delivery', 'Factura electrónica'],
    ['lodging_booking_confirmation', 'Confirmación de reserva'],
    ['booking_reschedule_rejected', 'Cambio de reserva rechazado'],
    ['credit_installment_reminder', 'Recordatorio de cuota'],
    ['scheduled_order_reminder', 'Recordatorio de pedido programado'],
    ['account_welcome', 'Bienvenida'],
    ['account_password_reset', 'Recuperación de contraseña'],
    ['pqr_received', 'PQR recibida'],
    ['signature_link', 'Enlace de firma'],
    ['membership_access_credentials', 'Credenciales de membresía'],
    ['order_created', 'Pedido creado'],
  ])('%s → %s', (key, label) => {
    expect(emailNoticeLabel(key)).toBe(label);
  });

  it.each([null, undefined, '', 'crm_direct', 'crm_campaign', 'crm_resend', 'unknown_key', 'constructor', '__proto__'])(
    'no label for %p (its origin already says what it is)',
    (key) => {
      expect(emailNoticeLabel(key as string | null | undefined)).toBeNull();
    },
  );
});

describe('emailAttachmentDescription (QUI-1198 r9 H13)', () => {
  it('names the DIAN ZIP of an invoice as the electronic invoice with its PDF and XML', () => {
    expect(emailAttachmentDescription('invoice_delivery', 'z0900123456000026000001.zip', 'application/zip')).toBe(
      INVOICE_ZIP_DESCRIPTION,
    );
    expect(emailAttachmentDescription('invoice_delivery', 'Factura-FE-77.ZIP', null)).toBe(INVOICE_ZIP_DESCRIPTION);
  });

  it('leaves any other attachment or origin without a description', () => {
    expect(emailAttachmentDescription('invoice_delivery', 'logo.png', 'image/png')).toBeNull();
    expect(emailAttachmentDescription('quotation', 'cotizacion.zip', 'application/zip')).toBeNull();
    expect(emailAttachmentDescription(null, 'f.zip', 'application/zip')).toBeNull();
  });
});
