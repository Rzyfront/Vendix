/**
 * QUI-1526 — como cajero de una tienda, quiero que el tiquete POS y la factura
 * de un pedido con alias digan a quién, a dónde y a qué teléfono se entrega.
 *
 * Una venta sin envío (mesa o mostrador) imprime exactamente lo de siempre.
 */
import { PosSaleTicketDataProvider } from '../pos-sale-ticket.provider';
import { SalesOrderInvoiceDataProvider } from '../sales-order-invoice.provider';
import { FiscalInvoiceDataProvider } from '../fiscal-invoice.provider';
import { PosElectronicInvoiceDataProvider } from '../pos-electronic-invoice.provider';
import {
  FISCAL_DOCUMENT_PRINT_INCLUDE,
  mapFiscalDocumentToPrintData,
} from '../fiscal-document-print.mapper';
import { factoryDefinition } from '../../services/__tests__/print-output.harness';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../../services/print-template-compiler.service';
import { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';

const RELATION = 'addresses_orders_shipping_address_idToaddresses';
const ADDRESS = {
  address_line1: 'Carrera 15 # 88-64',
  address_line2: 'Apto 301',
  city: 'Bogotá D.C.',
  state_province: 'Cundinamarca',
  phone_number: '3009998877',
};
const FULL_SHIPPING = {
  shipping_name: 'Carlos',
  shipping_address: 'Carrera 15 # 88-64, Apto 301, Bogotá D.C., Cundinamarca',
  shipping_address_line1: 'Carrera 15 # 88-64',
  shipping_address_line2: 'Apto 301',
  shipping_city: 'Bogotá D.C.',
  shipping_phone: '3009998877',
};
const SHIPPED = {
  customer_alias: 'Carlos',
  delivery_type: 'home_delivery',
  [RELATION]: ADDRESS,
};

/** Lo que guarda la caja al cobrar con un método «Recoger en tienda». */
const POS_PICKUP = {
  delivery_type: 'pickup',
  shipping_address_snapshot: {
    address_line1: 'Recogida en tienda',
    city: '',
    state_province: '',
    country_code: 'CO',
    recipient_name: 'Ana Ruiz',
    recipient_phone: '3001112233',
  },
  users: { id: 4, first_name: 'Ana', last_name: 'Ruiz', phone: '3001112233' },
};

const shippingOf = (model: StandardPrintDataModel): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(model.document).filter(([key]) => key.startsWith('shipping_')),
  );

const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
const definition = (format: 'thermal_80' | 'letter' = 'thermal_80'): PrintFormatDefinition =>
  ({
    v: 2,
    paper:
      format === 'thermal_80'
        ? { format, width_mm: 80, is_roll: true, margin_mm: 1.5, copies: 1 }
        : { format, width_mm: 216, height_mm: 279, is_roll: false, margin_mm: 10, copies: 1 },
    columns: [{ key: 'product_name', label: 'Producto', enabled: true, width_percent: 100 }],
    sections: ['document_info', 'customer_info', 'items_table', 'totals_summary'].map((type, i) => ({
      id: `sec_${type}`,
      type,
      title: '',
      enabled: true,
      order: i + 1,
    })),
  }) as unknown as PrintFormatDefinition;

const ORDER = {
  id: 1,
  order_number: 'POS-1',
  created_at: new Date('2026-12-08T15:00:00Z'),
  state: 'finished',
  subtotal_amount: 10000,
  discount_amount: 0,
  tax_amount: 0,
  shipping_cost: 0,
  grand_total: 10000,
  order_items: [{ id: 1, product_name: 'Café', quantity: 1, unit_price: 10000, total_price: 10000 }],
  stores: { name: 'Tienda', addresses: [], organizations: {} },
};

describe('tiquete POS: datos de envío (QUI-1526)', () => {
  const provider = new PosSaleTicketDataProvider({} as never);
  const map = (order: object): StandardPrintDataModel =>
    (provider as any).mapOrderToStandardModel({ ...ORDER, ...order });

  it('pedido a domicilio con alias: nombre, dirección en dos líneas, ciudad y teléfono, antes de los productos', () => {
    const model = map(SHIPPED);
    expect(shippingOf(model)).toEqual(FULL_SHIPPING);

    const html = composer.compose(definition(), model);
    const block = html.slice(html.indexOf('section-order-shipping"'));
    for (const text of ['DATOS DE ENVÍO', 'Carlos', 'Carrera 15 # 88-64', 'Apto 301', 'Bogotá D.C.', '3009998877']) {
      expect(block).toContain(text);
    }
    expect(html.indexOf('section-order-shipping"')).toBeLessThan(html.indexOf('Café'));
  });

  it('para llevar con dirección también la imprime', () => {
    expect(shippingOf(map({ ...SHIPPED, delivery_type: 'pickup' }))).toEqual(FULL_SHIPPING);
  });

  it('prioridad: dirección vigente > snapshot de envío > snapshot de facturación', () => {
    const shipping_address_snapshot = { address_line1: 'Calle 2' };
    const billing_address_snapshot = { address_line1: 'Calle 3' };
    const line1 = (order: object) =>
      map({ ...SHIPPED, shipping_address_snapshot, billing_address_snapshot, ...order }).document
        .shipping_address_line1;
    expect(line1({})).toBe('Carrera 15 # 88-64');
    expect(line1({ [RELATION]: null })).toBe('Calle 2');
    expect(line1({ [RELATION]: null, shipping_address_snapshot: null })).toBe('Calle 3');
  });

  it('solo imprime las filas que tienen dato', () => {
    const model = map({ ...SHIPPED, [RELATION]: { address_line1: 'Calle 1', address_line2: '  ', city: '' } });
    expect(shippingOf(model)).toEqual({
      shipping_name: 'Carlos',
      shipping_address: 'Calle 1',
      shipping_address_line1: 'Calle 1',
    });
    const html = composer.compose(definition(), model);
    for (const label of ['Complemento', 'Ciudad', 'Tel']) expect(html).not.toContain(`${label}:`);
  });

  it.each([
    ['venta de mostrador', { customer_alias: 'Carlos', delivery_type: 'direct_delivery' }],
    ['mostrador con dirección de facturación', { delivery_type: 'direct_delivery', billing_address_snapshot: ADDRESS }],
    ['consumo en mesa', { ...SHIPPED, delivery_type: 'dine_in' }],
    ['recogida en tienda desde la caja', POS_PICKUP],
    ['recogida en tienda con alias', { ...POS_PICKUP, users: null, customer_alias: 'Carlos' }],
    ['domicilio sin dirección', { customer_alias: 'Carlos', delivery_type: 'home_delivery' }],
  ])('%s: ningún dato ni línea nueva', (_name, order) => {
    const model = map(order);
    expect(shippingOf(model)).toEqual({});
    expect(composer.compose(definition(), model)).not.toContain('section-order-shipping"');
  });

  it('cliente registrado cuya dirección y teléfono ya salen: no se repiten', () => {
    const users = { id: 4, first_name: 'Ana', last_name: 'Ruiz', phone: '3009998877', addresses: [ADDRESS] };
    const order = { users, delivery_type: 'home_delivery', [RELATION]: ADDRESS };
    expect(composer.compose(definition(), map(order))).not.toContain('section-order-shipping"');

    const other = { ...order, [RELATION]: { ...ADDRESS, address_line1: 'Calle 100 # 1-1' } };
    expect(composer.compose(definition(), map(other))).toContain('Calle 100 # 1-1');
  });

  it.each(['Calle 10 # 5-20', 'Calle 1 # 5-20'])(
    'envío a «Calle 1» y cliente en «%s»: son direcciones distintas y el envío sale',
    (address_line1) => {
      const users = { id: 4, first_name: 'Ana', last_name: 'Ruiz', phone: '3009998877', addresses: [{ address_line1 }] };
      const model = map({ users, delivery_type: 'home_delivery', [RELATION]: { address_line1: 'Calle 1' } });
      const html = composer.compose(definition(), model);
      expect(html.slice(html.indexOf('section-order-shipping"'))).toContain('Calle 1</span>');
    },
  );

  describe('la plantilla ya trae datos de envío en una sección', () => {
    const withDocInfo = (over: object): PrintFormatDefinition => {
      const def = definition();
      Object.assign(def.sections[0], over);
      return def;
    };
    const field = (key: string, enabled = true) => ({ id: `f_${key}`, key: `document.${key}`, label: key, enabled });
    const times = (html: string, text: string) => html.split(text).length - 1;
    const model = map(SHIPPED);

    it('todos los datos en la sección: sin bloque automático', () => {
      const html = composer.compose(
        withDocInfo({ fields: ['shipping_name', 'shipping_address', 'shipping_phone'].map((key) => field(key)) }),
        model,
      );
      expect(html).not.toContain('section-order-shipping"');
      expect(times(html, 'Carrera 15 # 88-64')).toBe(1);
      expect(times(html, '3009998877')).toBe(1);
    });

    it('solo el teléfono: el bloque conserva lo demás sin repetirlo', () => {
      const html = composer.compose(withDocInfo({ fields: [field('shipping_phone')] }), model);
      expect(html).toContain('section-order-shipping"');
      expect(times(html, 'Carrera 15 # 88-64')).toBe(1);
      expect(times(html, '3009998877')).toBe(1);
    });

    it('en el contenido propio de la sección tampoco se repite', () => {
      const custom_content = '<p>{{document.shipping_name}} · {{document.shipping_address}} · {{document.shipping_phone}}</p>';
      const html = composer.compose(withDocInfo({ custom_content }), model);
      expect(html).not.toContain('section-order-shipping"');
      expect(times(html, '3009998877')).toBe(1);
    });

    it('campo apagado: el bloque sale completo', () => {
      const html = composer.compose(withDocInfo({ fields: [field('shipping_phone', false)] }), model);
      expect(times(html, '3009998877')).toBe(1);
      expect(html.slice(html.indexOf('section-order-shipping"'))).toContain('3009998877');
    });
  });

  it('el texto del pedido se escapa', () => {
    const html = composer.compose(definition(), map({ ...SHIPPED, customer_alias: '<b>x</b>' }));
    const block = html.slice(html.indexOf('section-order-shipping"'));
    expect(block).not.toContain('<b>x</b>');
  });
});

describe('factura: datos de envío (QUI-1526)', () => {
  const invoice = (over: object = {}) => ({
    id: 9,
    invoice_type: 'sales_invoice',
    invoice_number: 'FV-9',
    issue_date: new Date('2026-12-08T15:00:00Z'),
    customer_name: 'Consumidor Final',
    customer_tax_id: '222222222222',
    subtotal_amount: 10000,
    discount_amount: 0,
    tax_amount: 1900,
    withholding_amount: 0,
    total_amount: 11900,
    store: {
      name: 'Tienda',
      addresses: [
        { address_line1: 'Calle 10 # 5-20', city: 'Bogotá D.C.', state_province: 'Bogotá D.C.', municipality_code: '11001' },
      ],
    },
    organization: { tax_id: '900123456-7', legal_name: 'Tienda S.A.S.' },
    resolution: {},
    invoice_items: [
      { description: 'Café', quantity: 1, unit_price: 10000, tax_amount: 1900, total_amount: 11900 },
    ],
    invoice_taxes: [{ tax_name: 'IVA', tax_rate: 19, taxable_amount: 10000, tax_amount: 1900 }],
    ...over,
  });

  it.each(['sales_invoice', 'pos_equivalent_document'])(
    '%s con envío: agrega el envío y deja idéntico todo lo fiscal',
    (invoice_type) => {
      const withShipping = mapFiscalDocumentToPrintData(invoice({ invoice_type, order: SHIPPED }));
      const without = mapFiscalDocumentToPrintData(invoice({ invoice_type }));

      expect(shippingOf(withShipping)).toEqual(FULL_SHIPPING);
      expect(withShipping).toEqual({
        ...without,
        document: { ...without.document, ...FULL_SHIPPING },
      });
      expect(withShipping.customer?.name).toBe('Consumidor Final');
      expect(composer.compose(definition('letter'), withShipping)).toContain('DATOS DE ENVÍO');
    },
  );

  it.each([
    ['sin pedido', { order: null }],
    ['de mesa', { order: { ...SHIPPED, delivery_type: 'dine_in' } }],
    ['recogida en tienda', { order: POS_PICKUP }],
    ['recogida en tienda, POS electrónica', { order: POS_PICKUP, invoice_type: 'pos_equivalent_document' }],
    ['sin dirección', { order: { customer_alias: 'Carlos', delivery_type: 'home_delivery' } }],
    ['nota crédito', { order: SHIPPED, invoice_type: 'credit_note' }],
  ])('%s: ningún dato de envío', (_name, over) => {
    const model = mapFiscalDocumentToPrintData(invoice(over));
    expect(shippingOf(model)).toEqual({});
    expect(composer.compose(definition('letter'), model)).not.toContain('section-order-shipping"');
  });

  it('las facturas piden el envío a la base; las notas crédito siguen sin pedirlo', async () => {
    expect(FISCAL_DOCUMENT_PRINT_INCLUDE).not.toHaveProperty('order');
    for (const Provider of [FiscalInvoiceDataProvider, PosElectronicInvoiceDataProvider]) {
      const findFirst = jest.fn().mockResolvedValue(invoice({ order: SHIPPED }));
      const prisma = {
        invoices: { findFirst },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const model = await new Provider(prisma as never, {} as never).fetchDocumentData(1, 9);
      expect(shippingOf(model)).toEqual(FULL_SHIPPING);
      expect(findFirst.mock.calls[0][0].include.order.select).toHaveProperty(RELATION);
    }
  });

  it('factura de venta (pedido): con alias imprime el envío; con cliente registrado queda como hoy', async () => {
    const fetch = (order: object) =>
      new SalesOrderInvoiceDataProvider({
        orders: { findFirst: jest.fn().mockResolvedValue({ ...ORDER, ...order }) },
        refunds: { findMany: jest.fn().mockResolvedValue([]) },
        store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never).fetchDocumentData(1, 1);

    const alias = await fetch(SHIPPED);
    expect(shippingOf(alias)).toEqual(FULL_SHIPPING);
    expect(composer.compose(definition('letter'), alias)).toContain('DATOS DE ENVÍO');

    const registered = await fetch({
      delivery_type: 'home_delivery',
      [RELATION]: { ...ADDRESS, phone_number: null },
      users: { id: 4, first_name: 'Ana', last_name: 'Ruiz', phone: '3001112233' },
    });
    expect(composer.compose(definition('letter'), registered)).not.toContain('section-order-shipping"');

    // La plantilla de fábrica muestra la dirección del cliente, pero no su teléfono.
    const factory = composer.compose(factoryDefinition('sales_order_invoice'), registered);
    expect(factory.split('Carrera 15 # 88-64')).toHaveLength(2);
    expect(factory.split('3001112233')).toHaveLength(2);
    expect(factory).toContain('DATOS DE ENVÍO');

    const pickup = await fetch(POS_PICKUP);
    expect(shippingOf(pickup)).toEqual({});
    expect(composer.compose(factoryDefinition('sales_order_invoice'), pickup)).not.toContain('DATOS DE ENVÍO');
  });
});
