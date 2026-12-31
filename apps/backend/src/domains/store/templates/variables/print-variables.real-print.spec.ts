/**
 * QUI-1199 r6 H1 / H8 · Variables del panel contra el papel REAL.
 *
 * Historia: como dueño de una tienda, cada variable que el panel me ofrece en
 * un formato de impresión sale con dato en el papel real, y cada dato que el
 * papel real trae el panel me lo ofrece. Si el panel ofreciera `{{store.name}}`
 * en la comanda de cocina (cuyo proveedor devuelve `store: { name: '' }`), la
 * plantilla guardaría una variable que imprime vacía.
 *
 * Pasos de la persona: abre el editor de un formato, mira las variables que el
 * panel le ofrece, imprime un documento real y comprueba que cada una trae dato.
 *
 * Los specs previos no podían detectarlo: armaban los datos de ejemplo desde el
 * propio catálogo (tautología) o solo revisaban los bloques cliente, proveedor
 * y fiscal contra `getSampleData`. Este spec llama al camino REAL de cada uno
 * de los 17 formatos, `provider.fetchDocumentData(storeId, documentId)`, con un
 * Prisma falso cuyas filas traen TODAS las columnas opcionales que el mapeo
 * lee (para que aparezcan los campos condicionales), y compara el resultado con
 * `buildPrintVariableCatalog(formato, provider.getAvailableTokens())`:
 *
 *  1. Toda variable `store.*`, `document.*`, `totals.*`, las listas `items` y
 *     `taxes` y los campos de sus filas que el catálogo ofrece resuelve a un
 *     valor NO vacío en los datos reales.
 *  2. (completitud) Todo `store.*` / `document.*` lleno en los datos reales que
 *     existe como variable de modelo en el catálogo de algún formato, lo ofrece
 *     TAMBIÉN el catálogo de este formato.
 *
 * Un formato puede traer varios documentos de prueba cuando el proveedor tiene
 * ramas que se excluyen entre sí (p. ej. tiquete POS: propina sugerida solo sin
 * propina real y sin factura; propina fuera del total solo con factura): una
 * variable cuenta como llena si lo está en al menos uno de ellos.
 *
 * Cubre r6 H1 (tabla `FORMAT_FILLED_FIELDS` del catálogo) y H8 (revisión: las
 * pruebas no verificaban variable por variable contra la impresión real).
 */
import { buildPrintVariableCatalog } from './print-variables.catalog';
import { PrintTemplateCompilerService } from '../../print-formats/services/print-template-compiler.service';
import { RNT_PRINT_FORMATS, withStoreRnt } from '../../print-formats/lib/print-rnt';
import type { IDocumentDataProvider } from '../../print-formats/interfaces/document-data-provider.interface';
import type { StandardPrintDataModel } from '../../print-formats/interfaces/standard-print-data.model';
import { KitchenTicketDataProvider } from '../../print-formats/providers/kitchen-ticket.provider';
import { TransferNoteDataProvider } from '../../print-formats/providers/transfer-note.provider';
import { DispatchRouteDataProvider } from '../../print-formats/providers/dispatch-route.provider';
import { WithholdingPracticedDataProvider } from '../../print-formats/providers/withholding-practiced.provider';
import { WithholdingSufferedDataProvider } from '../../print-formats/providers/withholding-suffered.provider';
import { WithholdingEmployeeCertificateDataProvider } from '../../print-formats/providers/withholding-employee.provider';
import { PurchaseOrderDataProvider } from '../../print-formats/providers/purchase-order.provider';
import { CashSessionCloseDataProvider } from '../../print-formats/providers/cash-session-close.provider';
import { DispatchNoteDataProvider } from '../../print-formats/providers/dispatch-note.provider';
import { DispatchTicketDataProvider } from '../../print-formats/providers/dispatch-ticket.provider';
import { QuotationDataProvider } from '../../print-formats/providers/quotation.provider';
import { SalesOrderInvoiceDataProvider } from '../../print-formats/providers/sales-order-invoice.provider';
import { PosSaleTicketDataProvider } from '../../print-formats/providers/pos-sale-ticket.provider';
import { PosElectronicInvoiceDataProvider } from '../../print-formats/providers/pos-electronic-invoice.provider';
import { FiscalInvoiceDataProvider } from '../../print-formats/providers/fiscal-invoice.provider';
import { FiscalCreditNoteDataProvider } from '../../print-formats/providers/fiscal-credit-note.provider';
import { CreditNoteDataProvider } from '../../print-formats/providers/credit-note.provider';
import { buildDefaultAiuProfileConfig } from '../../invoicing/profiles/invoice-profile-config.contract';
import { buildQuotationContractEconomicSnapshot } from '../../quotations/quotation-contract-economics';

const STORE_ID = 10;
const DOC_ID = 7;
const compiler = new PrintTemplateCompilerService();

/** Documents of one format: a variable counts as filled if it is in at least one. */
interface FormatCase {
  provider: IDocumentDataProvider;
  documents: StandardPrintDataModel[];
}

type ProviderFactory = () => Promise<FormatCase>;

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

const settingsRow = (settings: object = {}) => ({
  settings,
  stores: { timezone: 'America/Bogota' },
});
const s3Fake = () => ({
  signUrl: jest.fn(async (key: string) => `https://signed.example/${key}`),
});
const qrFake = () => ({
  generateBuffer: jest.fn().mockResolvedValue(Buffer.from('qr')),
});
/** QUI-1526 — dirección de entrega del pedido, con todas sus columnas. */
const SHIPPING_ADDRESS = {
  address_line1: 'Carrera 15 # 88-64',
  address_line2: 'Apto 301',
  city: 'Bogotá D.C.',
  state_province: 'Cundinamarca',
  phone_number: '3009998877',
};
const asProvider = (provider: unknown) => provider as IDocumentDataProvider;

// ---------------------------------------------------------------------------
// Fixtures per format (every optional column the mapping reads is populated)
// ---------------------------------------------------------------------------

const KITCHEN_ITEM = {
  id: 1,
  status: 'pending',
  quantity: 2,
  notes: 'Bien cocido',
  variant_label: 'Término: 3/4',
  product: { id: 10, name: 'Hamburguesa', sku: 'HAM-001' },
  order_item: { is_takeaway: true },
  exclusions: [{ component_product: { id: 5, name: 'Cebolla' } }],
};

const kitchen: ProviderFactory = async () => {
  const prisma = {
    kitchen_tickets: {
      findFirst: jest.fn().mockResolvedValue({
        id: 1,
        store_id: STORE_ID,
        order_id: 900,
        table_id: 7,
        status: 'pending',
        daily_number: 27,
        business_date: new Date('2026-12-08T00:00:00Z'),
        fired_at: new Date('2026-12-08T19:25:00Z'),
        created_at: new Date('2026-12-08T19:25:00Z'),
        ready_at: new Date('2026-12-08T19:40:00Z'),
        kds: { id: 1, name: 'Cocina caliente', code: 'hot' },
        table: { id: 7, name: '4', zone: 'Terraza' },
        order: {
          id: 900,
          order_number: 'ORD-900',
          notes: 'Alergia a nueces',
          delivery_type: 'dine_in',
          customer_alias: 'Carlos',
          users: { first_name: 'Ana', last_name: 'Pérez' },
          service_session: { station: { name: 'Barra' } },
        },
        items: [KITCHEN_ITEM],
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    table_sessions: {
      findFirst: jest.fn().mockResolvedValue({
        informal_notes: 'Celebración de cumpleaños',
        table: { id: 7, name: '4', zone: 'Terraza' },
        opener: { first_name: 'Mateo', last_name: 'Sánchez' },
      }),
    },
    store_settings: {
      findFirst: jest
        .fn()
        .mockResolvedValue(settingsRow({ restaurant: { kitchen_mode: 'virtual' } })),
    },
  };
  const provider = new KitchenTicketDataProvider(prisma as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, DOC_ID)] };
};

const transfer: ProviderFactory = async () => {
  const prisma = {
    stores: {
      findFirst: jest.fn().mockResolvedValue({ organization_id: 3, name: 'Tienda Demo' }),
    },
    stock_transfers: {
      findFirst: jest.fn().mockResolvedValue({
        id: 5,
        transfer_number: 'TR-0005',
        transfer_date: new Date('2026-12-08T15:00:00Z'),
        completed_date: new Date('2026-12-08T18:00:00Z'),
        created_at: new Date('2026-12-08T14:00:00Z'),
        status: 'completed',
        notes: 'Reposición semanal',
        approval_status: 'approved',
        from_location: { id: 12, name: 'Bodega Central', code: 'BOD-01' },
        to_location: { id: 14, name: 'Tienda Norte', code: 'BOD-02' },
        stock_transfer_items: [
          {
            quantity: 3,
            notes: 'Frágil',
            products: { id: 1, name: 'Camiseta', sku: 'CAM-001' },
            product_variants: { id: 2, sku: 'CAM-001-M', name: 'Talla M' },
          },
        ],
      }),
    },
  };
  const provider = new TransferNoteDataProvider(prisma as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 5)] };
};

const dispatchRoute: ProviderFactory = async () => {
  const prisma = {
    dispatch_route_stops: { findMany: async () => [] },
    dispatch_routes: {
      findFirst: jest.fn().mockResolvedValue({
        id: 4,
        route_number: 'RUTA-0004',
        created_at: new Date('2026-12-08T12:00:00Z'),
        planned_date: new Date('2026-12-08T13:00:00Z'),
        status: 'dispatched',
        notes: 'Entregar antes de las 5',
        total_to_collect: 150000,
        total_collected: 0,
        vehicle: { plate: 'ABC123', type: 'van', brand: 'Renault', model_name: 'Kangoo' },
        driver_user: { first_name: 'Carlos', last_name: 'Pérez', document_number: '1020304050' },
        external_carrier: { name: 'Transportes XYZ', code: 'XYZ', contact_person: 'Luis' },
        origin_location: { name: 'Bodega Central', code: 'BOD-01' },
        stops: [
          {
            stop_sequence: 1,
            status: 'pending',
            result: null,
            collected_amount: 0,
            withholding_amount: 0,
            is_prepaid: false,
            dispatch_note: {
              id: 9,
              dispatch_number: 'REM-0009',
              customer_name: 'Cliente Demo',
              customer: null,
              customer_address: { address_line1: 'Calle 100 # 15-20', city: 'Bogotá D.C.' },
              order: { users: { first_name: 'Ana', last_name: 'Ruiz', phone: '3001234567' } },
            },
          },
        ],
      }),
    },
  };
  const provider = new DispatchRouteDataProvider(prisma as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 4)] };
};

const calculationRow = (over: object = {}) => ({
  id: 21,
  created_at: new Date('2026-12-08T15:00:00Z'),
  year: 2026,
  base_amount: 1000000,
  withholding_amount: 25000,
  withholding_rate: 0.025,
  withholding_type: 'retefuente',
  uvt_value_used: 49799,
  concept: { code: 'RETEFTE-COM', name: 'Retención en la fuente compras', rate: 0.025, withholding_type: 'retefuente' },
  supplier: { name: 'Proveedor Demo S.A.S.', tax_id: '900555444', verification_digit: '1' },
  customer: {
    first_name: 'Laura',
    last_name: 'Gómez',
    document_number: '1020304050',
    email: 'laura@correo.com',
    addresses: [{ address_line1: 'Calle 1 # 2-3', city: 'Bogotá D.C.', state_province: 'Cundinamarca', country_code: 'CO' }],
  },
  invoice: { invoice_number: 'FV-1002', issue_date: new Date('2026-12-01T00:00:00Z') },
  ...over,
});

const withholdingPrisma = () => ({
  withholding_calculations: { findFirst: jest.fn().mockResolvedValue(calculationRow()) },
  store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
});

const withholdingPracticed: ProviderFactory = async () => {
  const provider = new WithholdingPracticedDataProvider(withholdingPrisma() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 21)] };
};
const withholdingSuffered: ProviderFactory = async () => {
  const provider = new WithholdingSufferedDataProvider(withholdingPrisma() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 21)] };
};
const withholdingEmployee: ProviderFactory = async () => {
  const provider = new WithholdingEmployeeCertificateDataProvider(withholdingPrisma() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 21)] };
};

const purchaseOrder: ProviderFactory = async () => {
  const prisma = {
    purchase_orders: {
      findFirst: jest.fn().mockResolvedValue({
        id: 214,
        po_number: 'OC-0214',
        created_at: new Date('2026-12-08T15:00:00Z'),
        state: 'ordered',
        notes: 'Entrega en bodega',
        subtotal_amount: 1440,
        discount_amount: 40,
        shipping_cost: 800,
        tax_amount: 273.6,
        total_amount: 2713.6,
        organizations: {
          name: 'Tienda Demo',
          legal_name: 'Tienda Demo S.A.S.',
          tax_id: '900123456-7',
          phone: '6015550000',
          email: 'hola@tiendademo.com',
          addresses: [{ address_line1: 'Calle 10 # 5-20', city: 'Bogotá D.C.' }],
          organization_settings: { settings: {} },
        },
        suppliers: {
          name: 'Textiles S.A.',
          tax_id: '890100200-5',
          phone: '6044440000',
          email: 'ventas@textiles.com',
          address: 'Zona Industrial Belén',
        },
        purchase_order_items: [
          { product_name: 'Tela Algodón', sku: 'TEL-001', quantity_ordered: 10, unit_cost: 144, total_cost: 1440 },
        ],
      }),
    },
  };
  const provider = new PurchaseOrderDataProvider(prisma as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 214)] };
};

const cashSessionClose: ProviderFactory = async () => {
  // The raw close report is what `SessionsService.getCloseReport` returns; the
  // provider's own sample already has exactly that shape.
  const base = await new CashSessionCloseDataProvider({} as never, {} as never).getSampleData();
  const report = {
    ...(base.custom_variables as { cash_report: Record<string, unknown> }).cash_report,
  } as { session: Record<string, unknown> };
  report.session = {
    ...report.session,
    id: 55,
    opened_at: '2026-12-08T13:00:00.000Z',
    closed_at: '2026-12-08T23:30:00.000Z',
    closing_notes: 'Cierre sin novedades',
  };
  const prisma = {
    cash_register_sessions: { findFirst: jest.fn().mockResolvedValue({ id: 55 }) },
    stores: {
      findFirst: jest.fn().mockResolvedValue({
        name: 'Tienda Demo',
        legal_name: 'Tienda Demo S.A.S.',
        logo_url: 'stores/logo.png',
        addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: 'Local 2', city: 'Bogotá D.C.', phone_number: '6015550000' }],
        organizations: { tax_id: '900123456-7', legal_name: 'Tienda Demo S.A.S.', email: 'hola@tiendademo.com', phone: '6015550000' },
      }),
    },
    store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
  };
  const moduleRef = { get: jest.fn().mockReturnValue({ getCloseReport: jest.fn().mockResolvedValue(report) }) };
  const provider = new CashSessionCloseDataProvider(prisma as never, moduleRef as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 55)] };
};

const dispatchNote: ProviderFactory = async () => {
  const prisma = {
    dispatch_notes: {
      findFirst: jest.fn().mockResolvedValue({
        id: 301,
        dispatch_number: 'REM-2026-00452',
        created_at: new Date('2026-12-08T15:00:00Z'),
        state: 'confirmed',
        notes: 'Entregar en portería',
        customer_id: null,
        customer_name: 'Mesa de la ventana',
        customer_tax_id: '800999777',
        customer_phone: '3205557788',
        customer_address: { address_line1: 'Calle 45 # 28-14', city: 'Barranquilla' },
        carrier_name: 'Coordinadora',
        tracking_number: '77221144',
        subtotal_amount: 1540000,
        discount_amount: 20000,
        shipping_cost: 15000,
        tax_amount: 292600,
        grand_total: 1827600,
        customer: null,
        store: {
          name: 'Tienda Demo',
          legal_name: 'Tienda Demo S.A.S.',
          phone: '6015550000',
          email: 'hola@tiendademo.com',
          addresses: [{ address_line1: 'Calle 10 # 5-20', city: 'Bogotá D.C.' }],
          store_settings: { settings: {} },
          organizations: { tax_id: '900123456-7', organization_settings: { settings: {} } },
        },
        dispatch_note_items: [
          {
            product_id: 1,
            product: { id: 1, name: 'Panel LED' },
            product_variant: { id: 2, sku: 'PAN-LED-60' },
            ordered_quantity: 20,
            dispatched_quantity: 18,
            unit_price: 45000,
            total_price: 900000,
            discount_amount: 10000,
            tax_amount: 169100,
          },
        ],
      }),
    },
  };
  const provider = new DispatchNoteDataProvider(prisma as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 301)] };
};

const dispatchTicket: ProviderFactory = async () => {
  const prisma = {
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        id: 77,
        order_number: 'ORD-1002',
        state: 'processing',
        notes: 'Frágil',
        customer_alias: 'Mesa de la ventana',
        order_items: [
          {
            id: 1,
            product_name: 'Camiseta',
            variant_sku: 'CAM-001',
            variant_attributes: '"Talla: M"',
            quantity: 3,
            stock_units_consumed: 18,
            order_item_options: [{ option_name: 'Estampado', note: null }],
            notes: 'Empacar por separado',
          },
        ],
        users: { id: 4, first_name: 'María', last_name: 'García', document_number: '1020304050', phone: '3001234567', email: 'maria@correo.com' },
        addresses_orders_shipping_address_idToaddresses: {
          address_line1: 'Carrera 15 # 88-64',
          address_line2: 'Apto 301',
          city: 'Bogotá D.C.',
          state_province: 'Cundinamarca',
        },
        stores: {
          name: 'Tienda Demo',
          legal_name: 'Tienda Demo S.A.S.',
          phone: '6015550000',
          email: 'hola@tiendademo.com',
          logo_url: 'stores/logo.png',
          addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: 'Oficina 301', city: 'Bogotá D.C.' }],
          organizations: { tax_id: '900123456-7', legal_name: 'Tienda Demo S.A.S.' },
        },
        dispatch_notes: [
          {
            confirmed_at: new Date('2026-12-08T15:30:00Z'),
            created_at: new Date('2026-12-08T15:00:00Z'),
            courier_name: 'Juan Pérez',
            dispatch_note_items: [{ sales_order_item_id: 1, dispatched_quantity: 2 }],
            dispatch_route_stops: [],
          },
        ],
      }),
    },
    store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
  };
  const provider = new DispatchTicketDataProvider(prisma as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 77)] };
};

const quotationStore = {
  name: 'Tienda Demo',
  legal_name: 'Tienda Demo S.A.S.',
  phone: '6015550000',
  email: 'hola@tiendademo.com',
  logo_url: 'stores/logo.png',
  addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: 'Oficina 2', city: 'Bogotá D.C.' }],
  store_settings: { settings: {} },
  organizations: { tax_id: '900123456-7', legal_name: 'Tienda Demo S.A.S.', organization_settings: { settings: {} } },
};
const quotationCustomer = {
  id: 9,
  first_name: 'María',
  last_name: 'García',
  legal_name: 'María García',
  document_number: '1020304050',
  phone: '3001234567',
  email: 'maria@correo.com',
  addresses: [{ address_line1: 'Carrera 15 # 88-64', city: 'Bogotá D.C.' }],
};

const quotation: ProviderFactory = async () => {
  const config = buildDefaultAiuProfileConfig('Obra contractual');
  config.aiu!.accounting_model = 'no_sumada';
  const economic = buildQuotationContractEconomicSnapshot({
    frozen_at: '2026-10-10T12:00:00.000Z',
    invoice_profile: { profile_id: 81, version: 5, name: 'Perfil AIU congelado', config },
    quotation_profile: null,
    contract_object: 'Obra contractual',
    due_date: '2026-12-31',
    cost_lines: [{ description: 'Costo directo', quantity: '1', unit_price: '100.00', discount_amount: '10.00' }],
  });
  const row = (over: object) => ({
    id: 41,
    quotation_number: 'COT-0041',
    destination: 'sale',
    status: 'accepted',
    channel: 'store',
    subtotal_amount: '100.00',
    discount_amount: '10.00',
    tax_amount: '19.00',
    shipping_cost: '5.00',
    grand_total: '114.00',
    valid_until: new Date('2026-12-31T00:00:00Z'),
    created_at: new Date('2026-12-08T15:00:00Z'),
    notes: 'Condición acordada',
    internal_notes: 'No imprimir',
    terms_and_conditions: 'Pago 50 % anticipado',
    customer: quotationCustomer,
    store: quotationStore,
    quotation_items: [
      {
        id: 1,
        product_name: 'Camiseta',
        variant_sku: 'CAM-001',
        quantity: 2,
        unit_price: '50.00',
        discount_amount: '10.00',
        total_price: '90.00',
        tax_rate: '0.19000',
        tax_amount_item: '17.10',
        notes: 'Sin etiqueta',
      },
    ],
    ...over,
  });
  const build = async (data: object) => {
    const prisma = { quotations: { findFirst: jest.fn().mockResolvedValue(data) } };
    const provider = new QuotationDataProvider(prisma as never, s3Fake() as never);
    return { provider, doc: await provider.fetchDocumentData(STORE_ID, 41) };
  };
  // Sale quotation (legacy lines) and contract quotation (frozen presentation)
  // fill different row fields (`quotation.provider.ts:108` vs `:140`).
  const sale = await build(row({}));
  const contract = await build(row({ destination: 'contract', contract_economic_snapshot: economic }));
  return { provider: sale.provider, documents: [sale.doc, contract.doc] };
};

const salesOrderInvoice: ProviderFactory = async () => {
  const prisma = {
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        id: 88,
        order_number: 'ORD-0088',
        created_at: new Date('2026-12-08T15:00:00Z'),
        state: 'finished',
        channel: 'ecommerce',
        notes: 'Entregar en portería',
        internal_notes: 'Cliente frecuente',
        subtotal_amount: 80000,
        discount_amount: 5000,
        shipping_cost: 3000,
        tax_amount: 12500,
        tip_amount: 2000,
        grand_total: 90500,
        order_items: [
          {
            product_name: 'Camiseta básica',
            variant_sku: 'CAM-001',
            quantity: 2,
            unit_price: 40000,
            discount_amount: 5000,
            total_price: 75000,
            order_item_taxes: [{ tax_name: 'IVA', tax_rate: 0.19, tax_amount: 12500 }],
          },
        ],
        users: { id: 4, first_name: 'María', last_name: 'García', document_number: '1020304050', phone: '3001234567', email: 'maria@correo.com' },
        customer_alias: 'Carlos',
        delivery_type: 'home_delivery',
        addresses_orders_shipping_address_idToaddresses: SHIPPING_ADDRESS,
        stores: {
          name: 'Tienda Demo',
          legal_name: 'Tienda Demo S.A.S.',
          phone: '6015550000',
          email: 'hola@tiendademo.com',
          logo_url: 'stores/logo.png',
          addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: 'Oficina 2', city: 'Bogotá D.C.' }],
          store_settings: { settings: {} },
          organizations: { tax_id: '900123456-7', legal_name: 'Tienda Demo S.A.S.', organization_settings: { settings: {} } },
        },
      }),
    },
    refunds: { findMany: jest.fn().mockResolvedValue([]) },
    store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
  };
  const provider = new SalesOrderInvoiceDataProvider(prisma as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, 88)] };
};

const posStore = {
  name: 'Tienda Demo',
  legal_name: 'Tienda Demo S.A.S.',
  phone: '6015550000',
  email: 'hola@tiendademo.com',
  logo_url: 'stores/logo.png',
  addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: 'Oficina 2', city: 'Bogotá D.C.' }],
  organizations: { tax_id: '900123456-7', legal_name: 'Tienda Demo S.A.S.', organization_settings: { settings: {} } },
};
const posOrder = (over: object = {}, settings: object = {}) => ({
  id: DOC_ID,
  order_number: 'POS-1002',
  created_at: new Date('2026-12-08T19:25:00Z'),
  state: 'finished',
  channel: 'pos',
  notes: 'Sin cebolla',
  internal_notes: 'Cliente frecuente',
  customer_alias: 'Mesa de la ventana',
  delivery_type: 'home_delivery',
  addresses_orders_shipping_address_idToaddresses: SHIPPING_ADDRESS,
  subtotal_amount: 80000,
  discount_amount: 5000,
  shipping_cost: 3000,
  tax_amount: 12500,
  tip_amount: 0,
  grand_total: 90500,
  fulfillment_schedule: { id: 1 },
  order_items: [
    {
      id: 1,
      product_id: 1,
      product_variant_id: 2,
      product_name: 'Camiseta básica',
      variant_sku: 'CAM-001',
      variant_attributes: 'Talla M · Azul',
      quantity: 2,
      // Weight-sold line: `quantity_formatted` is only set with a sale unit,
      // weight or non-count stock unit (`ticket-line-quantity.util.ts`).
      sale_unit_code_snapshot: 'kg',
      sale_quantity_snapshot: 1.5,
      unit_price: 40000,
      discount_amount: 5000,
      total_price: 75000,
      tax_rate: '0.19000',
      tax_amount_item: 6250,
      notes: 'Sin etiqueta',
      order_item_taxes: [{ tax_name: 'IVA 19 %', tax_type: 'IVA', tax_rate: 0.19, tax_amount: 12500 }],
      order_item_options: [{ option_name: 'Papas', note: 'Bien doradas' }],
    },
  ],
  bookings: [
    {
      product_id: 1,
      product_variant_id: 2,
      date: new Date('2026-12-15T00:00:00Z'),
      start_time: '10:00',
      end_time: '11:00',
      provider: { display_name: 'Ana López', user: null, employee: null },
    },
  ],
  users: {
    id: 4,
    first_name: 'María',
    last_name: 'García',
    document_number: '1020304050',
    phone: '3001234567',
    email: 'maria@correo.com',
    addresses: [{ address_line1: 'Carrera 15 # 88-64', city: 'Bogotá D.C.' }],
  },
  table_sessions: [
    { table: { id: 7, name: '4', zone: 'Terraza' }, opener: { first_name: 'Mateo', last_name: 'Sánchez' } },
  ],
  // QUI-1284 — vendedor. El cajero del tiquete (quien cobró) sale solo con la
  // función encendida y no se ofrece como variable: ver pos-sale-ticket-customer-name.spec.
  users_orders_seller: { id: 11, first_name: 'Ana', last_name: 'Ruiz' },
  users_orders_created_by: { id: 11, first_name: 'Ana', last_name: 'Ruiz' },
  payments: [
    {
      state: 'succeeded',
      amount: 88000,
      withheld_amount: '2500',
      gateway_response: { change: 12500, metadata: { amount_received: 100000 } },
      store_payment_method: { display_name: 'Efectivo', system_payment_method: { type: 'cash', name: 'cash' } },
    },
  ],
  stores: {
    ...posStore,
    store_settings: { settings },
  },
  ...over,
});

const posSaleTicket: ProviderFactory = async () => {
  const build = async (order: object, invoice: object | null) => {
    const prisma = {
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      invoices: { findFirst: jest.fn().mockResolvedValue(invoice) },
      order_items: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, product_id: 1, product_variant_id: 2 }]),
      },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
    };
    const provider = new PosSaleTicketDataProvider(prisma as never, s3Fake() as never);
    return { provider, doc: await provider.fetchDocumentData(STORE_ID, DOC_ID) };
  };
  const scheduled = {
    scheduled_orders: {
      cancellation_policy: { mode: 'retain_all', show_on_ticket: true },
    },
    pos: { tips: { suggested_enabled: true, suggested_type: 'percentage', suggested_value: 10 } },
  };
  // No invoice, no real tip: suggested tip + pre-fiscal receipt
  // (`pos-sale-ticket.provider.ts:1303`, suggested only without real tip).
  const preFiscal = await build(posOrder({}, scheduled), null);
  // Issued invoice with a real tip: tip outside the fiscal total + total paid
  // (`pos-sale-ticket.provider.ts:330-345`; invoice removes the suggested tip).
  const invoiced = await build(posOrder({ tip_amount: 5000 }, scheduled), {
    id: 3,
    status: 'paid',
    subtotal_amount: 83000,
    discount_amount: 5000,
    tax_amount: 12500,
    shipping_amount: 3000,
    total_amount: 90500,
    invoice_taxes: [],
  });
  return { provider: preFiscal.provider, documents: [preFiscal.doc, invoiced.doc] };
};

// Fiscal documents (POS electronic invoice, electronic invoice, credit notes)
const fiscalInvoiceRow = (over: object = {}) => ({
  id: DOC_ID,
  order_id: 19078,
  // Solo las facturas de venta la leen: una nota crédito no publica el envío.
  order: {
    order_number: 'ORD2612080001',
    channel: 'pos',
    delivery_type: 'home_delivery',
    customer_alias: 'Carlos',
    addresses_orders_shipping_address_idToaddresses: SHIPPING_ADDRESS,
  },
  invoice_type: 'credit_note',
  related_invoice_id: 3,
  invoice_number: 'SETP990001',
  issue_date: new Date('2026-12-08T15:00:00Z'),
  due_date: new Date('2026-12-31T00:00:00Z'),
  payment_form: '1',
  payment_means_code: '10',
  dian_status: 'accepted',
  cufe: 'a1b2c3d4e5f6',
  qr_code: 'NumFac:SETP990001',
  notes: 'Gracias por su compra',
  customer_name: 'Compañía Minera S.A.',
  customer_tax_id: '800123987',
  customer_phone: '6028881234',
  customer_email: 'fe@pacificomin.com',
  subtotal_amount: 100000,
  discount_amount: 5000,
  tax_amount: 19000,
  withholding_amount: 2500,
  total_amount: 114000,
  store: {
    name: 'Tienda Demo',
    legal_name: 'Tienda Demo S.A.S.',
    logo_url: 'stores/logo.png',
    addresses: [
      {
        address_line1: 'Calle 10 # 5-20',
        city: 'Bogotá D.C.',
        state_province: 'Bogotá D.C.',
        municipality_code: '11001',
        postal_code: '110111',
        phone_number: '6015550000',
      },
    ],
    store_settings: {
      settings: {
        fiscal_data: {
          tax_responsibilities: ['O-13', 'O-15'],
          municipality_code: '11001',
          department: 'Bogotá D.C.',
          city: 'Bogotá D.C.',
          fiscal_address: 'Calle 10 # 5-20',
        },
      },
    },
  },
  organization: {
    name: 'Tienda Demo',
    legal_name: 'Tienda Demo S.A.S.',
    tax_id: '900123456-7',
    email: 'hola@tiendademo.com',
    phone: '6015550000',
    fiscal_scope: 'STORE',
    organization_settings: { settings: {} },
  },
  customer: {
    first_name: 'Ana',
    last_name: 'Ruiz',
    legal_name: 'Compañía Minera S.A.',
    document_number: '800123987',
    addresses: [{ address_line1: 'Avenida Colombia # 1-50', city: 'Cali', state_province: 'Valle', country_code: 'CO' }],
  },
  resolution: {
    resolution_number: '18764000001234',
    prefix: 'SETP',
    range_from: 1,
    range_to: 100000,
    resolution_date: new Date('2026-01-01T00:00:00Z'),
    valid_from: new Date('2026-01-01T00:00:00Z'),
    valid_to: new Date('2027-01-01T00:00:00Z'),
  },
  invoice_items: [
    {
      description: 'Panel LED 60x60',
      sku: 'PAN-LED-60',
      quantity: 2,
      unit_price: 50000,
      discount_amount: 5000,
      tax_rate: 19,
      tax_amount: 19000,
      total_amount: 119000,
    },
  ],
  invoice_taxes: [{ tax_name: 'IVA 19 %', tax_type: 'IVA', tax_rate: 19, taxable_amount: 100000, tax_amount: 19000 }],
  ...over,
});

const invoicesFindFirst = (row: object) =>
  jest.fn(async (args: { where?: { id?: number } }) =>
    // The related invoice (referenced by a credit note) is looked up by id 3.
    args?.where?.id === 3 ? { invoice_number: 'FV-0003' } : row,
  );

const fiscalPrisma = (row: object, extra: object = {}) => ({
  invoices: { findFirst: invoicesFindFirst(row) },
  store_settings: { findFirst: jest.fn().mockResolvedValue(settingsRow()) },
  ...extra,
});

const posElectronicInvoice: ProviderFactory = async () => {
  const prisma = fiscalPrisma(fiscalInvoiceRow({ invoice_type: 'sales_invoice' }), {
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        tip_amount: 2000,
        users_orders_created_by: { id: 11, first_name: 'Laura', last_name: 'Gómez' },
        users_orders_seller: { id: 11, first_name: 'Laura', last_name: 'Gómez' },
        table_sessions: [{ table: { id: 7, name: 'Mesa 04', zone: 'Terraza' } }],
      }),
    },
    order_financial_accounts: { findFirst: jest.fn() },
  });
  const provider = new PosElectronicInvoiceDataProvider(prisma as never, qrFake() as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, DOC_ID)] };
};

const fiscalInvoice: ProviderFactory = async () => {
  const prisma = fiscalPrisma(fiscalInvoiceRow({ invoice_type: 'sales_invoice', related_invoice_id: null }));
  const provider = new FiscalInvoiceDataProvider(prisma as never, qrFake() as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, DOC_ID)] };
};

const fiscalCreditNote: ProviderFactory = async () => {
  const prisma = fiscalPrisma(fiscalInvoiceRow());
  const provider = new FiscalCreditNoteDataProvider(prisma as never, qrFake() as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, DOC_ID)] };
};

const creditNote: ProviderFactory = async () => {
  const prisma = fiscalPrisma(fiscalInvoiceRow());
  const provider = new CreditNoteDataProvider(prisma as never, s3Fake() as never);
  return { provider, documents: [await provider.fetchDocumentData(STORE_ID, DOC_ID)] };
};

/** The 17 `print_format_type_enum` values, each driven through `fetchDocumentData`. */
const FORMATS: Record<string, ProviderFactory> = {
  pos_sale_ticket: posSaleTicket,
  pos_electronic_invoice: posElectronicInvoice,
  sales_order_invoice: salesOrderInvoice,
  dispatch_note: dispatchNote,
  quotation,
  credit_note: creditNote,
  purchase_order: purchaseOrder,
  transfer_note: transfer,
  fiscal_electronic_invoice: fiscalInvoice,
  fiscal_credit_note: fiscalCreditNote,
  kitchen_ticket: kitchen,
  dispatch_ticket: dispatchTicket,
  dispatch_route: dispatchRoute,
  withholding_practiced: withholdingPracticed,
  withholding_suffered: withholdingSuffered,
  withholding_employee_certificate: withholdingEmployee,
  cash_session_close: cashSessionClose,
};

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

/** Not undefined / null / '' (a list needs at least one element; 0 and false are values). */
const hasValue = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
};

const filledInSomeDocument = (documents: StandardPrintDataModel[], key: string): boolean =>
  documents.some((doc) => hasValue(compiler.resolvePath(doc, key)));

const filledRowField = (
  documents: StandardPrintDataModel[],
  list: 'items' | 'taxes',
  field: string,
): boolean =>
  documents.some((doc) => {
    const first = (doc[list] as unknown as Array<Record<string, unknown>> | undefined)?.[0];
    return hasValue(first?.[field]);
  });

const catalogVariables = (format: string, provider: IDocumentDataProvider) =>
  buildPrintVariableCatalog(format, provider.getAvailableTokens()).groups.flatMap(
    (group) => group.variables,
  );

const CHECKED_PREFIXES = ['store.', 'document.', 'totals.'];

describe('variables de impresión vs papel real (QUI-1199 r6 H1/H8)', () => {
  const cases = new Map<string, FormatCase>();
  const modelKeysOfAnyFormat = new Set<string>();

  beforeAll(async () => {
    for (const [format, factory] of Object.entries(FORMATS)) {
      const built = await factory();
      // QUI-1441 — the gateway adds the store's RNT to these formats, not the provider.
      if (RNT_PRINT_FORMATS.has(format)) {
        built.documents = built.documents.map((document) => withStoreRnt(document, '12345'));
      }
      cases.set(format, built);
      for (const variable of catalogVariables(format, built.provider)) {
        if (variable.collection || variable.kind === 'list') continue;
        if (variable.key.startsWith('store.') || variable.key.startsWith('document.')) {
          modelKeysOfAnyFormat.add(variable.key);
        }
      }
    }
  });

  it('cubre los 17 formatos del enum', () => {
    expect(Object.keys(FORMATS)).toHaveLength(17);
    expect([...cases.keys()].sort()).toEqual(Object.keys(FORMATS).sort());
  });

  it.each(Object.keys(FORMATS))(
    '%s: toda variable que el panel ofrece sale con dato en la impresión real',
    (format) => {
      const { provider, documents } = cases.get(format)!;
      const offeredButEmpty: string[] = [];

      for (const variable of catalogVariables(format, provider)) {
        const { key, collection } = variable;
        let filled: boolean;
        let label: string;
        if (collection === 'items' || collection === 'taxes') {
          filled = filledRowField(documents, collection, key);
          label = `${collection}[].${key}`;
        } else if (key === 'items' || key === 'taxes') {
          filled = filledInSomeDocument(documents, key);
          label = key;
        } else if (!collection && CHECKED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
          filled = filledInSomeDocument(documents, key);
          label = key;
        } else {
          continue;
        }
        if (!filled) offeredButEmpty.push(label);
      }

      expect(offeredButEmpty).toEqual([]);
    },
  );

  it.each(Object.keys(FORMATS))(
    '%s: todo store.* / document.* lleno en la impresión real que algún formato modela, este formato lo ofrece',
    (format) => {
      const { provider, documents } = cases.get(format)!;
      const offered = new Set(
        catalogVariables(format, provider)
          .filter((variable) => !variable.collection)
          .map((variable) => variable.key),
      );
      const filledButNotOffered = new Set<string>();

      for (const doc of documents) {
        for (const block of ['store', 'document'] as const) {
          for (const [field, value] of Object.entries(doc[block] as unknown as Record<string, unknown>)) {
            const key = `${block}.${field}`;
            if (hasValue(value) && modelKeysOfAnyFormat.has(key) && !offered.has(key)) {
              filledButNotOffered.add(key);
            }
          }
        }
      }

      expect([...filledButNotOffered].sort()).toEqual([]);
    },
  );
});
