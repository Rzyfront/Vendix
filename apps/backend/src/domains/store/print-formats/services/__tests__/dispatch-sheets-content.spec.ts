import { DispatchNoteDataProvider } from '../../providers/dispatch-note.provider';
import { DispatchRouteDataProvider } from '../../providers/dispatch-route.provider';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';
import { factoryDefinition } from './print-output.harness';

/**
 * QUI-1455 — Como dueño de una tienda con impresora de hojas, quiero que la guía
 * de ruta y la remisión salgan completas, para que el conductor sepa a dónde ir y
 * el cliente firme un papel con su nombre.
 *
 * Con el proveedor, la plantilla de fábrica y el compositor de verdad: lo que se
 * lee aquí es lo que sale en el papel.
 */
const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());

const htmlOf = (
  format: string,
  data: StandardPrintDataModel,
  change: (definition: ReturnType<typeof factoryDefinition>) => void = () => undefined,
) => {
  const definition = factoryDefinition(format);
  change(definition);
  return composer.compose(definition, data, 'dummy', 'America/Bogota');
};

/** El texto del papel, sin etiquetas ni estilos. */
const textOf = (html: string) =>
  html
    .slice(html.indexOf('<body'))
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|\s/g, ' ')
    .replace(/ +/g, ' ');

const count = (text: string, piece: string) => text.split(piece).length - 1;

describe('Guía de ruta', () => {
  const item = (product_id: number, name: string, dispatched_quantity: number) => ({
    product_id,
    product_variant_id: null,
    dispatched_quantity,
    product: { name, sku: `SKU-${product_id}`, barcode: null, stock_unit: 'UND' },
    product_variant: null,
  });
  const stop = (sequence: number, note: object, over: object = {}) => ({
    stop_sequence: sequence,
    status: 'pending',
    result: null,
    is_prepaid: false,
    collected_amount: 0,
    anticipo_amount: 0,
    withholding_amount: 0,
    undelivered_amount: 0,
    ...over,
    dispatch_note: {
      id: sequence,
      dispatch_number: `REM-${sequence}`,
      customer: null,
      needs_collection: true,
      invoice: null,
      ...note,
    },
  });
  const order = (remaining_balance: number, over: object = {}) => ({
    state: 'processing',
    remaining_balance,
    payments: [],
    users: { phone: '3001234567' },
    ...over,
  });
  const route = (over: object = {}) => ({
    id: 7,
    route_number: 'RUT-7',
    status: 'dispatched',
    planned_date: new Date('2026-12-28T15:00:00Z'),
    // 9:30 p. m. del 27 en Colombia.
    dispatch_started_at: new Date('2026-12-28T02:30:00Z'),
    created_at: new Date('2026-12-28T12:00:00Z'),
    notes: 'Faltó un billete',
    total_to_collect: 300000,
    total_prepaid: 200000,
    vehicle: { plate: 'WXB-987', brand: 'Chevrolet', model_name: 'NPR' },
    driver_user: { first_name: 'Carlos', last_name: 'Pérez', document_number: '79123456' },
    external_carrier: null,
    origin_location: { name: 'Bodega Norte', code: 'BOD-1' },
    assistants: [{ external_name: 'Luis Gil', external_id_number: '80111', role: 'cargue' }],
    store: {
      name: 'Mi Tienda',
      legal_name: null,
      tax_id: null,
      logo_url: 'stores/1/logo.png',
      addresses: [{ address_line1: 'Cll 10 # 5-20', city: 'Bogotá' }],
      organizations: { legal_name: 'Mi Tienda S.A.S.', tax_id: '900123456-7', logo_url: null },
    },
    stops: [
      stop(1, {
        customer_name: 'Ana <Ruiz>',
        grand_total: 300000,
        customer_address: { address_line1: 'Calle 100 # 15-20', city: 'Bogotá' },
        order: order(300000),
        dispatch_note_items: [item(1, 'Arroz', 3), item(2, 'Aceite', 1)],
      }),
      stop(2, {
        customer_name: 'Beto Díaz',
        grand_total: 80000,
        customer_address: null,
        order: order(0, { shipping_address_snapshot: { address_line1: 'Cra 7 # 1-2' } }),
        dispatch_note_items: [item(1, 'Arroz', 2)],
      }),
      stop(3, {
        customer_name: 'Caro Mesa',
        grand_total: 120000,
        customer_address: 'Av 19 # 120-30',
        order: order(0, {
          grand_total: 120000,
          payments: [
            {
              state: 'pending',
              amount: 120000,
              store_payment_method: { system_payment_method: { type: 'voucher' } },
            },
          ],
        }),
        dispatch_note_items: [],
      }),
    ],
    ...over,
  });
  const dataOf = (row: object) =>
    new DispatchRouteDataProvider({
      dispatch_routes: { findFirst: async () => row },
      dispatch_route_stops: { findMany: async () => [] },
    } as never, { signUrl: async (key: string) => `https://s3.test/${key}` } as never).fetchDocumentData(1, 7);
  const sheet = async (over?: object) => htmlOf('dispatch_route', await dataOf(route(over)));

  it('dice de qué tienda es, con su logo, y que es una guía de ruta', async () => {
    const html = await sheet();
    const text = textOf(html);
    for (const piece of [
      'Mi Tienda', 'NIT: 900123456-7', 'Cll 10 # 5-20, Bogotá', 'Guía de ruta #RUT-7',
    ]) {
      expect(text).toContain(piece);
    }
    expect(html).toContain('src="https://s3.test/stores/1/logo.png"');
    expect(html).not.toContain('vlogomono.png');
  });

  it('trae vehículo, conductor y cada parada con su cliente, dirección y valor', async () => {
    const html = await sheet();
    const text = textOf(html);
    for (const piece of [
      '#RUT-7', 'Vehículo: WXB-987 Chevrolet NPR', 'Conductor: Carlos Pérez (CC 79123456)',
      'Origen: BOD-1 - Bodega Norte', 'Estado: Despachada', 'Luis Gil (CC 80111) - cargue',
      'REM-1', 'Calle 100 # 15-20, Bogotá', '$ 300.000',
      'REM-2', 'Beto Díaz', 'Cra 7 # 1-2', '$ 80.000',
      'REM-3', 'Caro Mesa', 'Av 19 # 120-30', '$ 120.000',
    ]) {
      expect(text).toContain(piece);
    }
    expect(text).not.toContain('Sin ítems registrados');
    // Lo que escribió alguien se lee, no se interpreta.
    expect(html).toContain('Ana &lt;Ruiz&gt;');
    // La hora es la de la tienda.
    expect(text).toMatch(/Despachada: 27\/12\/2026/);
  });

  it('dice qué se cobra en cada parada: por cobrar, ya pagada o con datáfono', async () => {
    const text = textOf(await sheet());
    expect(count(text, 'Pagada')).toBe(1);
    expect(count(text, 'N/A')).toBe(2);
    expect(text).toContain('Por cobrar con datáfono $ 120.000');
    expect(text).toContain('Total a recaudar: $ 300.000');
    expect(text).toContain('Por cobrar con datáfono: $ 120.000');
    // Lo del datáfono aún no está pagado: no cuenta como prepagado.
    expect(text).toContain('Total prepagado: $ 80.000');
    // En la calle, casillas vacías; la nota del cierre todavía no va.
    expect(text).not.toContain('✓');
    expect(text).not.toContain('Faltó un billete');
  });

  it('en otra página, los artículos que salen de la bodega sumados por producto', async () => {
    const html = await sheet();
    expect(html).toMatch(/section-route-articles" style="break-before: page;"/);
    const text = textOf(html);
    expect(text).toMatch(/SKU-1 Arroz UND 5/);
    expect(text).toMatch(/SKU-2 Aceite UND 1/);
    expect(text).toContain('TOTAL ARTÍCULOS: 2 TOTAL UNIDADES: 6');
  });

  it('cerrada, muestra lo que pasó y lo recaudado', async () => {
    const [first, second, third] = route().stops;
    const text = textOf(
      await sheet({
        status: 'closed',
        closed_at: new Date('2026-12-28T23:00:00Z'),
        total_collected: 200000,
        declared_cash: 190000,
        cash_variance: -10000,
        stops: [
          { ...first, status: 'partial', result: 'partial', collected_amount: 200000, undelivered_amount: 100000 },
          { ...second, status: 'delivered', result: 'delivered' },
          { ...third, status: 'rejected', result: 'rejected' },
        ],
      }),
    );
    expect(text).toContain('Parcial · no entr. $ 100.000');
    expect(text).toContain('Total recaudado: $ 200.000');
    expect(text).toContain('Diferencia de caja: -$ 10.000 (FALTA)');
    expect(text).toContain('(Rechazada)');
    expect(text).not.toContain('Av 19 # 120-30');
    expect(text).toContain('Notas: Faltó un billete');
    // Entrega y recaudo de la primera, entrega de la segunda.
    expect(count(text, '✓')).toBe(3);
  });

  it('la vista previa enseña la misma hoja', async () => {
    const sample = await new DispatchRouteDataProvider({} as never).getSampleData();
    const text = textOf(htmlOf('dispatch_route', sample));
    for (const piece of ['REM-2026-00452', 'Cliente Demo 3', 'Pagada', 'WXB-987', 'DEMO-1']) {
      expect(text).toContain(piece);
    }
  });
});

describe('Remisión', () => {
  const note = (over: object = {}) => ({
    id: 9,
    dispatch_number: 'REM-9',
    created_at: new Date('2026-12-20T15:00:00Z'),
    emission_date: new Date('2026-12-28T00:00:00Z'),
    customer_id: 4,
    customer_name: 'Ferretería El Tornillo',
    customer_tax_id: '800222333',
    customer_address: { address_line1: 'Cll 80 # 40-10', city: 'Bogotá' },
    customer: { phone: '3201112233' },
    notes: 'Entregar en portería',
    store: { name: 'Mi Tienda', addresses: [], organizations: {} },
    dispatch_note_items: [
      { product_id: 1, product: { name: 'Taladro' }, dispatched_quantity: 2, unit_price: 1, total_price: 2 },
    ],
    dispatch_route_stops: [
      {
        status: 'pending',
        route: {
          route_number: 'RUT-7',
          status: 'dispatched',
          vehicle: { plate: 'WXB-987' },
          driver_user: null,
          external_driver_name: 'Carlos Pérez',
        },
      },
    ],
    ...over,
  });
  const dataOf = (over?: object) =>
    new DispatchNoteDataProvider({
      dispatch_notes: { findFirst: async () => note(over) },
    } as never).fetchDocumentData(1, 9);

  it('de fábrica dice qué remisión es, de quién, para dónde y quién la lleva', async () => {
    const text = textOf(htmlOf('dispatch_note', await dataOf()));
    for (const piece of [
      'Remisión: REM-9', 'Fecha: 28/12/2026', 'Cliente: Ferretería El Tornillo', 'NIT / CC: 800222333',
      'Teléfono: 3201112233', 'Dirección: Cll 80 # 40-10, Bogotá',
      'Transportadora: Carlos Pérez · Placa WXB-987 · Ruta RUT-7', 'Notas: Entregar en portería', 'Taladro',
    ]) {
      expect(text).toContain(piece);
    }
  });

  it('sin dirección copiada usa la de la orden, y lo que no hay no deja renglón', async () => {
    const text = textOf(
      htmlOf(
        'dispatch_note',
        await dataOf({
          customer_address: null,
          order: { shipping_address_snapshot: { address_line1: 'Cra 7 # 1-2' } },
          notes: null,
          dispatch_route_stops: [],
        }),
      ),
    );
    expect(text).toContain('Dirección: Cra 7 # 1-2');
    for (const label of ['Transportadora:', 'Guía:', 'Notas:']) expect(text).not.toContain(label);
  });

  it('respeta lo que la tienda apagó y no repite lo que ya imprime otra sección', async () => {
    const data = await dataOf();
    const text = textOf(
      htmlOf('dispatch_note', data, (definition) => {
        const shipping = definition.sections.find((s) => s.type === 'shipping_info')!;
        shipping.fields = [
          { id: 'f_cphone', key: 'customer.phone', label: 'Teléfono', enabled: false },
        ] as never;
        definition.sections.push({
          id: 'sec_doc', type: 'document_info', title: 'Documento', enabled: true, order: 2,
        } as never);
      }),
    );
    expect(text).not.toContain('Teléfono:');
    expect(text).toContain('Cliente: Ferretería El Tornillo');
    expect(count(text, 'REM-9')).toBe(1);
  });
});
