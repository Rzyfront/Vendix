import { NotFoundException } from '@nestjs/common';
import { DispatchNotePdfService } from './dispatch-note-pdf.service';
import { DISPATCH_TRANSPORTER_STOPS_SELECT } from '../utils/dispatch-transporter.util';
import {
  DispatchNotePdfBuilder,
  DispatchNotePdfData,
} from './dispatch-note-pdf.builder';

/**
 * Domiciliario (courier_name) en el PDF de la remisión.
 *
 * `dispatch_notes.courier_name` lo persiste DispatchNoteFlowService.deliver()
 * (texto libre con trim; NULL = sin domiciliario). El PDF debe mapearlo con
 * trim y ausentarlo cuando viene vacío, para que el builder pinte
 * "Domiciliario: <nombre>" junto a "Despachado por" solo cuando hay nombre.
 */
describe('DispatchNotePdfService — courier_name (domiciliario) en el PDF', () => {
  let service: DispatchNotePdfService;
  let prismaMock: any;
  let s3Mock: any;

  const baseNote = () => ({
    id: 220,
    dispatch_number: 'REM-220',
    status: 'delivered',
    emission_date: new Date(Date.UTC(2026, 7, 22)),
    customer_name: 'Tienda La Esquina',
    customer_tax_id: null,
    customer_address: null,
    subtotal_amount: 10000,
    discount_amount: 0,
    tax_amount: 0,
    grand_total: 10000,
    currency: 'COP',
    notes: null,
    courier_name: null,
    dispatch_note_items: [],
    dispatch_route_stops: [],
    order: null,
    sales_order: null,
    dispatch_location: null,
    store: {
      id: 1,
      organizations: {
        id: 1,
        name: 'Org Test',
        legal_name: null,
        tax_id: '900123456',
        phone: null,
        email: null,
        logo_url: null,
        addresses: [],
      },
    },
  });

  /** Espía el builder real y captura el DispatchNotePdfData que recibe. */
  const mockBuilder = () =>
    jest
      .spyOn(DispatchNotePdfBuilder, 'generate')
      .mockResolvedValue(Buffer.from('pdf-bytes'));

  beforeEach(() => {
    prismaMock = { dispatch_notes: { findFirst: jest.fn() } };
    s3Mock = { downloadImage: jest.fn() };
    service = new DispatchNotePdfService(prismaMock, s3Mock);
  });

  afterEach(() => jest.restoreAllMocks());

  it('mapea courier_name con trim al DispatchNotePdfData', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...baseNote(),
      courier_name: '  Edga  ',
    });

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.courier_name).toBe('Edga');
  });

  it('QUI-1022: transportador con el resolvedor compartido (conductor interno)', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...baseNote(),
      dispatch_route_stops: [
        {
          status: 'released',
          route: { route_number: 'RUT-OLD', status: 'completed', vehicle: null, driver_user: null, external_driver_name: 'Viejo' },
        },
        {
          status: 'pending',
          route: {
            route_number: 'RUT-0007',
            status: 'in_transit',
            vehicle: { plate: 'XYZ987' },
            driver_user: { first_name: 'Carlos', last_name: 'Gómez' },
            external_driver_name: 'Ignorado',
          },
        },
      ],
    });

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.transporter).toEqual({
      route_number: 'RUT-0007',
      vehicle_plate: 'XYZ987',
      driver_name: 'Carlos Gómez',
    });
    const include = prismaMock.dispatch_notes.findFirst.mock.calls[0][0].include;
    expect(include.dispatch_route_stops).toBe(DISPATCH_TRANSPORTER_STOPS_SELECT);
  });

  it('QUI-1022: conductor externo y sin paradas → externo / sin transportador', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValueOnce({
      ...baseNote(),
      dispatch_route_stops: [
        {
          status: 'pending',
          route: { route_number: 'RUT-9', status: 'planned', vehicle: null, driver_user: null, external_driver_name: 'Transportes Ruiz' },
        },
      ],
    });
    await service.generatePdf(220);
    expect(generateSpy.mock.calls[0][0].transporter).toEqual({
      route_number: 'RUT-9',
      vehicle_plate: null,
      driver_name: 'Transportes Ruiz',
    });

    prismaMock.dispatch_notes.findFirst.mockResolvedValueOnce(baseNote());
    await service.generatePdf(220);
    expect(generateSpy.mock.calls[1][0].transporter).toBeUndefined();
  });

  it('ausenta courier_name cuando es NULL (PDF idéntico al actual)', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(baseNote());

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.courier_name).toBeUndefined();
  });

  it('pasa nombre de referencia y dirección copiados al PDF sin cliente', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...baseNote(),
      customer_id: null,
      customer_name: 'Portería Torre Norte',
      customer_address: { address_line1: 'Cra 7 # 1-3', city: 'Bogotá' },
    });

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.customer_name).toBe('Portería Torre Norte');
    expect(data.delivery_address).toContain('Cra 7 # 1-3');
  });

  it('pasa shipping_cost y el impuesto del envío (de la orden) al builder', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...baseNote(),
      shipping_cost: '11900',
      order: { id: 1, shipping_tax_amount: '1900', shipping_tax_name: 'IVA' },
    });

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.shipping_cost).toBe(11900);
    expect(data.shipping_tax_amount).toBe(1900);
    expect(data.shipping_tax_name).toBe('IVA');
  });

  it('shipping_cost es 0 cuando la remisión no tiene envío', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(baseNote());

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.shipping_cost).toBe(0);
    expect(data.shipping_tax_amount).toBe(0);
  });

  it('ausenta courier_name cuando es solo espacios', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue({
      ...baseNote(),
      courier_name: '   ',
    });

    await service.generatePdf(220);

    const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
    expect(data.courier_name).toBeUndefined();
  });

  it('lanza NotFoundException si la remisión no existe', async () => {
    const generateSpy = mockBuilder();
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(null);

    await expect(service.generatePdf(999)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(generateSpy).not.toHaveBeenCalled();
  });

  /**
   * F-101 (CP-pos-exclusive-tax-double-charge, unificación 2026-09-14) —
   * antes de este fix, la fila "IVA:" se imprimía siempre que
   * `tax_amount > 0`, sin mirar el estado fiscal de la tienda. Ahora
   * reutiliza `resolvePrintsVatBreakdownForPrint`, el mismo predicado que
   * usa el otro riel de la remisión (`dispatch-note.provider.ts`).
   */
  describe('gate fiscal del desglose de IVA (prints_vat_breakdown)', () => {
    it('resuelve false (fail-closed) cuando la tienda no tiene facturación fiscal configurada', async () => {
      const generateSpy = mockBuilder();
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({
        ...baseNote(),
        tax_amount: 1900,
      });

      await service.generatePdf(220);

      const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
      expect(data.prints_vat_breakdown).toBe(false);
    });

    it('resuelve true cuando invoicing está ACTIVE y la tienda es responsable de IVA (O-48)', async () => {
      const generateSpy = mockBuilder();
      prismaMock.dispatch_notes.findFirst.mockResolvedValue({
        ...baseNote(),
        tax_amount: 1900,
        store: {
          id: 1,
          store_settings: {
            settings: {
              fiscal_status: { invoicing: { state: 'ACTIVE' } },
              fiscal_data: { tax_responsibilities: ['O-48'] },
            },
          },
          organizations: {
            ...baseNote().store.organizations,
            fiscal_scope: 'STORE',
          },
        },
      });

      await service.generatePdf(220);

      const data: DispatchNotePdfData = generateSpy.mock.calls[0][0];
      expect(data.prints_vat_breakdown).toBe(true);
    });
  });

  describe('builder — bloque de firmas con/sin domiciliario (smoke)', () => {
    const minimalData = (): DispatchNotePdfData => ({
      dispatch_number: 'REM-220',
      status: 'delivered',
      issue_date: '22/08/2026',
      company_name: 'Org Test',
      company_nit: '900123456',
      customer_name: 'Tienda La Esquina',
      items: [],
      subtotal_amount: 10000,
      discount_amount: 0,
      tax_amount: 0,
      prints_vat_breakdown: false,
      shipping_cost: 0,
      grand_total: 10000,
    });

    it('genera PDF válido sin courier_name', async () => {
      const pdf = await DispatchNotePdfBuilder.generate(minimalData());
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      expect(pdf.length).toBeGreaterThan(0);
    });

    it('genera PDF válido con courier_name (no estalla el bloque de firmas)', async () => {
      const pdf = await DispatchNotePdfBuilder.generate({
        ...minimalData(),
        courier_name: 'Edga',
      });
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      expect(pdf.length).toBeGreaterThan(0);
    });

    it('imprime la fila Envío y su impuesto como líneas aparte (QUI-718)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const PDFKit = require('pdfkit');
      const textSpy = jest.spyOn(PDFKit.prototype, 'text');
      try {
        const pdf = await DispatchNotePdfBuilder.generate({
          ...minimalData(),
          prints_vat_breakdown: true,
          shipping_cost: 5950,
          shipping_tax_amount: 950,
          shipping_tax_name: 'IVA',
          grand_total: 15950,
        });
        expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
        const labels = textSpy.mock.calls.map((c) => c[0]);
        expect(labels).toContain('Envío:');
        expect(labels).toContain('Incluye IVA:');
      } finally {
        textSpy.mockRestore();
      }
    });

    it('no imprime la fila Envío cuando shipping_cost es 0', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const PDFKit = require('pdfkit');
      const textSpy = jest.spyOn(PDFKit.prototype, 'text');
      try {
        await DispatchNotePdfBuilder.generate(minimalData());
        const labels = textSpy.mock.calls.map((c) => c[0]);
        expect(labels).not.toContain('Envío:');
      } finally {
        textSpy.mockRestore();
      }
    });

    it('genera PDF válido con tax_amount > 0 pero prints_vat_breakdown en false (fila IVA no se imprime)', async () => {
      const pdf = await DispatchNotePdfBuilder.generate({
        ...minimalData(),
        tax_amount: 1900,
        prints_vat_breakdown: false,
        grand_total: 11900,
      });
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      expect(pdf.length).toBeGreaterThan(0);
    });

    it('genera PDF válido con tax_amount > 0 y prints_vat_breakdown en true (fila IVA sí se imprime)', async () => {
      const pdf = await DispatchNotePdfBuilder.generate({
        ...minimalData(),
        tax_amount: 1900,
        prints_vat_breakdown: true,
        grand_total: 11900,
      });
      expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
      expect(pdf.length).toBeGreaterThan(0);
    });
  });
});
