/** QUI-1526 — el PDF legal muestra el envío del pedido sin tocar lo fiscal. */
import { PDFDocument } from '@common/pdf/pdfkit';
import { InvoicePdfBuilder, InvoicePdfData } from './invoice-pdf.builder';
import { buildFiscalInvoicePdfData } from '../../print-formats/services/fiscal-invoice-pdf-render.service';

const SHIPPING = {
  shipping_name: 'Carlos',
  shipping_address: 'Carrera 15 # 88-64, Apto 301, Cali',
  shipping_address_line1: 'Carrera 15 # 88-64',
  shipping_address_line2: 'Apto 301',
  shipping_city: 'Cali',
  shipping_phone: '3009998877',
};

const data = (overrides: Partial<InvoicePdfData> = {}): InvoicePdfData =>
  ({
    company_name: 'Tienda',
    company_nit: '900000001',
    customer_name: 'Consumidor Final',
    invoice_number: 'FV-1',
    invoice_type: 'sales_invoice',
    issue_date: '01/10/2026',
    items: [],
    taxes: [],
    subtotal_amount: 100000,
    discount_amount: 0,
    tax_amount: 0,
    withholding_amount: 0,
    total_amount: 100000,
    tz: 'America/Bogota',
    ...overrides,
  }) as InvoicePdfData;

async function texts(d: InvoicePdfData): Promise<string[]> {
  const calls: string[] = [];
  const orig = (PDFDocument as any).prototype.text;
  const spy = jest
    .spyOn((PDFDocument as any).prototype, 'text')
    .mockImplementation(function (this: any, t: any, ...rest: any[]) {
      calls.push(String(t));
      return orig.call(this, t, ...rest);
    });
  try {
    await InvoicePdfBuilder.generate(d);
  } finally {
    spy.mockRestore();
  }
  return calls;
}

describe('InvoicePdfBuilder: datos de envío', () => {
  it.each(['letter', 'thermal_80'] as const)('%s con envío pinta el bloque', async (format) => {
    const t = await texts(data({ format, ...SHIPPING }));
    expect(t).toEqual(
      expect.arrayContaining([
        'DATOS DE ENVIO',
        'Entregar a: Carlos',
        'Direccion: Carrera 15 # 88-64, Apto 301, Cali',
        'Telefono: 3009998877',
        'Nombre: Consumidor Final',
      ]),
    );
  });

  it('cliente registrado que recibe en su dirección: no la repite y conserva el teléfono', async () => {
    const same = { ...SHIPPING, shipping_name: undefined, customer_address: `${SHIPPING.shipping_address}, Colombia` };
    const t = await texts(data(same));
    expect(t.filter((line) => line.includes('Carrera 15 # 88-64'))).toHaveLength(1);
    expect(t).toContain('Telefono: 3009998877');

    const noPhone = await texts(data({ ...same, shipping_phone: undefined }));
    expect(noPhone.join('\n')).not.toMatch(/ENVIO|Telefono/);
  });

  it('sin envío no pinta nada', async () => {
    expect((await texts(data())).join('\n')).not.toMatch(/ENVIO|Entregar a|Telefono/);
  });
});

describe('InvoicePdfBuilder: código de la orden (QUI-1536)', () => {
  it.each(['letter', 'thermal_58'] as const)('%s lo pinta solo si viene', async (format) => {
    const reference = 'Orden POS: #ORD2612300001';
    expect(await texts(data({ format, order_reference: reference }))).toContain(reference);
    expect((await texts(data({ format }))).join('\n')).not.toContain('Orden');
  });
});

describe('buildFiscalInvoicePdfData: datos de envío', () => {
  const invoice = (over: object) => ({
    invoice_type: 'sales_invoice',
    invoice_number: 'FV-1',
    issue_date: new Date('2026-10-01T15:00:00Z'),
    subtotal_amount: 100000,
    total_amount: 100000,
    ...over,
  });
  const order = {
    delivery_type: 'home_delivery',
    customer_alias: 'Carlos',
    addresses_orders_shipping_address_idToaddresses: {
      address_line1: 'Carrera 15 # 88-64',
      address_line2: 'Apto 301',
      city: 'Cali',
      phone_number: '3009998877',
    },
  };
  const build = (over: object) => buildFiscalInvoicePdfData(invoice(over), {} as never, {});

  it('solo agrega el envío: lo demás queda igual', () => {
    expect(build({ order })).toEqual({ ...build({}), ...SHIPPING });
  });

  it('recogida en tienda: el relleno que guarda la caja no es un envío', () => {
    const pickup = {
      delivery_type: 'pickup',
      shipping_address_snapshot: { address_line1: 'Recogida en tienda', city: '', recipient_phone: '3001112233' },
      users: { phone: '3001112233' },
    };
    expect(build({ order: pickup })).toEqual(build({}));
  });

  it('una nota crédito no lo lleva', () => {
    expect(build({ order, invoice_type: 'credit_note' })).toEqual(build({ invoice_type: 'credit_note' }));
  });
});
