import AdmZip = require('adm-zip');
import {
  INVOICE_ZIP_DESCRIPTION,
  INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION,
  INVOICE_ZIP_WITH_PDF_DESCRIPTION,
  describeSentAttachment,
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

describe('emailAttachmentDescription (QUI-1198 r9 H13, r10 H3)', () => {
  it('shows the stored description, or a generic one that never promises the PDF', () => {
    expect(
      emailAttachmentDescription('invoice_delivery', 'z1.zip', 'application/zip', INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION),
    ).toBe(INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION);
    expect(emailAttachmentDescription('invoice_delivery', 'z0900123456000026000001.zip', 'application/zip')).toBe(
      INVOICE_ZIP_DESCRIPTION,
    );
    expect(emailAttachmentDescription('invoice_delivery', 'Factura-FE-77.ZIP', null, null)).toBe(INVOICE_ZIP_DESCRIPTION);
    expect(INVOICE_ZIP_DESCRIPTION).not.toContain('PDF');
  });

  it('leaves any other attachment or origin without a description', () => {
    expect(emailAttachmentDescription('invoice_delivery', 'logo.png', 'image/png')).toBeNull();
    expect(emailAttachmentDescription('quotation', 'cotizacion.zip', 'application/zip')).toBeNull();
    expect(emailAttachmentDescription(null, 'f.zip', 'application/zip')).toBeNull();
  });
});

describe('describeSentAttachment (QUI-1198 r10 H3)', () => {
  function zipWith(...names: string[]): Buffer {
    const zip = new AdmZip();
    for (const name of names) zip.addFile(name, Buffer.from('x'));
    return zip.toBuffer();
  }

  it('says the PDF is inside only when the sent ZIP holds it', () => {
    expect(
      describeSentAttachment('invoice_delivery', 'z1.zip', 'application/zip', zipWith('Factura-FE-77.pdf', 'Factura-FE-77.xml')),
    ).toBe(INVOICE_ZIP_WITH_PDF_DESCRIPTION);
    // Over 2 MB the PDF (and maybe the AttachedDocument) is dropped from the ZIP.
    expect(describeSentAttachment('invoice_delivery', 'z1.zip', 'application/zip', zipWith('Factura-FE-77.xml'))).toBe(
      INVOICE_ZIP_WITHOUT_PDF_DESCRIPTION,
    );
  });

  it('an unreadable ZIP or one without content gets the generic text and never throws', () => {
    expect(describeSentAttachment('invoice_delivery', 'z1.zip', 'application/zip', Buffer.from('not a zip'))).toBe(
      INVOICE_ZIP_DESCRIPTION,
    );
    expect(describeSentAttachment('invoice_delivery', 'z1.zip', 'application/zip', 'https://x/z1.zip')).toBe(
      INVOICE_ZIP_DESCRIPTION,
    );
  });

  it('describes nothing else', () => {
    expect(describeSentAttachment('quotation', 'c.zip', 'application/zip', zipWith('c.pdf'))).toBeNull();
    expect(describeSentAttachment('invoice_delivery', 'f.pdf', 'application/pdf', Buffer.from('%PDF'))).toBeNull();
  });
});
