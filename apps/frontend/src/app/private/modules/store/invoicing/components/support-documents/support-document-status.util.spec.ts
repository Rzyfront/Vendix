import {
  canDownloadSupportPdf,
  canEmitSupportDocument,
  supportAttachmentProblem,
  supportStatusLabel,
  supportStatusVariant,
  supportTypeLabel,
  supportXmlFileName,
} from './support-document-status.util';

describe('support-document-status.util', () => {
  it('usa etiquetas masculinas de documento', () => {
    expect(supportStatusLabel('validated')).toBe('Validado');
    expect(supportStatusLabel('accepted')).toBe('Aceptado');
    expect(supportStatusLabel('otro')).toBe('otro');
  });

  it('alinea cancelado (gris) y anulado (ámbar) con la lista de facturas', () => {
    expect(supportStatusVariant('cancelled')).toBe('neutral');
    expect(supportStatusVariant('voided')).toBe('warning');
    expect(supportStatusVariant('rejected')).toBe('error');
  });

  it('distingue la etiqueta corta y larga de la nota de ajuste', () => {
    expect(supportTypeLabel('support_adjustment_note')).toBe('Nota de ajuste al documento soporte');
    expect(supportTypeLabel('support_adjustment_note', true)).toBe('Nota de ajuste');
  });

  it('distingue «no recibido» de un rechazo', () => {
    expect(supportStatusLabel('rejected', 'rejected')).toBe('Rechazado');
    expect(supportStatusLabel('rejected', 'error')).toBe('No recibido');
    expect(supportStatusLabel('sent')).toBe('En proceso');
  });

  it('valida el tipo y el peso del soporte del proveedor', () => {
    const file = (type: string, size = 1) =>
      Object.defineProperty(new File(['x'], 'a', { type }), 'size', { value: size });
    expect(supportAttachmentProblem(file('application/pdf'))).toBeNull();
    expect(supportAttachmentProblem(file('text/html'))).toContain('PDF');
    expect(supportAttachmentProblem(file('image/png', 11 * 1024 * 1024))).toContain('10 MB');
  });

  it('se emiten borrador y validado, y se reenvía el rechazado', () => {
    expect(canEmitSupportDocument('rejected')).toBeTrue();
    expect(canEmitSupportDocument('draft')).toBeTrue();
    expect(canEmitSupportDocument('validated')).toBeTrue();
    expect(canEmitSupportDocument('sent')).toBeFalse();
    expect(canEmitSupportDocument('accepted')).toBeFalse();
  });

  it('el PDF aplica al documento soporte y a su nota de ajuste', () => {
    expect(canDownloadSupportPdf('support_document')).toBeTrue();
    expect(canDownloadSupportPdf('support_adjustment_note')).toBeTrue();
    expect(canDownloadSupportPdf('purchase_invoice')).toBeFalse();
  });

  it('nombra el XML con el número del documento', () => {
    expect(supportXmlFileName('DS100')).toBe('DS100.xml');
  });
});
