import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateShippingRateDto } from './dto/shipping.dto';
import { UpdateRateDto } from './dto/store-shipping-zones.dto';
import { ShippingCalculatorService } from './shipping-calculator.service';
import { StoreShippingZonesService } from './services/store-shipping-zones.service';

/**
 * QUI-1373: lo que se edita en «Gestionar zonas» es lo que después se cobra.
 * `calculateRates` es la cotización que comparten tienda en línea y POS.
 */
describe('Editar zonas y tarifas cambia lo que se cobra', () => {
  const method = { id: 5, name: 'Domicilio', type: 'own_fleet', is_active: true, display_order: 1 };
  const iva19 = { id: 92, name: 'IVA 19%', tax_type: 'iva', tax_rates: [{ id: 7, name: 'IVA 19%', rate: 0.19 }] };
  const medellin = { country_code: 'CO', state_province: 'Antioquia', city: 'Medellín' };
  const cali = { country_code: 'CO', state_province: 'Valle del Cauca', city: 'Cali' };

  let zones: any[];
  let rates: any[];
  let inclusive: boolean | null;
  let zonesService: StoreShippingZonesService;
  let calculator: ShippingCalculatorService;

  beforeEach(() => {
    inclusive = null;
    const zone = (id: number, region: string, city: string) => ({
      id, store_id: 1, name: city, countries: ['CO'], regions: [region], cities: [city],
      zip_codes: [], is_active: true, is_system: false,
    });
    zones = [zone(1, 'Antioquia', 'Medellín'), zone(2, 'Valle del Cauca', 'Cali')];
    rates = [{
      id: 100, shipping_zone_id: 1, shipping_method_id: 5, name: 'Local', type: 'flat',
      base_cost: 10000, free_shipping_threshold: null, is_active: true, tax_category_id: null,
      distance_tiers: null,
    }];
    const table = (rows: () => any[]) => ({
      findFirst: async ({ where }: any) => {
        const row = rows().find((r) => r.id === where.id);
        return row ? { ...row, shipping_zone: zones.find((z) => z.id === row.shipping_zone_id) } : null;
      },
      update: async ({ where, data }: any) => Object.assign(rows().find((r) => r.id === where.id), data),
    });
    const prisma: any = {
      shipping_zones: {
        ...table(() => zones),
        findMany: async () => zones.filter((z) => z.is_active),
      },
      shipping_rates: {
        ...table(() => rates),
        findMany: async ({ where }: any) => {
          const wanted: number[] | undefined = where.shipping_zone_id?.in;
          return rates
            .filter((r) => r.is_active && (!wanted || wanted.includes(r.shipping_zone_id)))
            .map((r) => ({ ...r, shipping_method: method }));
        },
      },
      addresses: { findMany: async () => [] },
    };
    const tax: any = {
      assertCategoryAssignable: async () => undefined,
      loadRateTaxContext: async (ids: number[]) =>
        new Map(inclusive === null ? [] : ids.map((id) => [id, {
          rate_id: id, tax_is_inclusive: inclusive, category: iva19,
          vat_responsible: true, inc_responsible: true,
        }])),
    };
    zonesService = new StoreShippingZonesService(prisma, tax);
    calculator = new (ShippingCalculatorService as any)(
      prisma,
      { getStoreCurrency: async () => 'COP' },
      tax,
    );
  });

  const costs = async (address: any) =>
    (await calculator.calculateRates(1, [{ product_id: 1, quantity: 1, price: 50000 }], address))
      .filter((o: any) => !o.is_fallback)
      .map((o: any) => o.cost);

  it('sin cambios cobra lo de siempre', async () => {
    expect(await costs(medellin)).toEqual([10000]);
    expect(await costs(cali)).toEqual([]);
  });

  it('mover la tarifa de zona: se cobra en la nueva y deja de ofrecerse en la anterior', async () => {
    await zonesService.updateStoreRate(100, { shipping_zone_id: 2 } as any);
    expect(await costs(cali)).toEqual([10000]);
    expect(await costs(medellin)).toEqual([]);
  });

  it.each([
    ['incluido', true, 10000],
    ['agregado', false, 11900],
  ])('mover la tarifa conserva el impuesto %s', async (_mode, mode, expected) => {
    inclusive = mode;
    expect(await costs(medellin)).toEqual([expected]);
    await zonesService.updateStoreRate(100, { shipping_zone_id: 2 } as any);
    expect(await costs(cali)).toEqual([expected]);
  });

  it('editar la cobertura de una zona con tarifas se respeta al cobrar', async () => {
    await zonesService.updateStoreZone(1, { regions: ['Valle del Cauca'], cities: ['Cali'] });
    expect(await costs(cali)).toEqual([10000]);
    expect(await costs(medellin)).toEqual([]);
  });

  // Mismas opciones que el ValidationPipe global (`main.ts`).
  const asReceived = <T extends object>(dto: new () => T, body: object): T =>
    plainToInstance(dto, body, { enableImplicitConversion: true });

  it.each([
    ['0 = gratis siempre', 0, 0],
    ['vacío = se cobra', null, 10000],
    ['texto vacío = se cobra', '', 10000],
    ['por encima del pedido = se cobra', 60000, 10000],
    ['alcanzado = gratis', 50000, 0],
  ])('envío gratis desde: %s', async (_case, free_shipping_threshold, expected) => {
    const dto = asReceived(UpdateRateDto, { free_shipping_threshold });
    expect(validateSync(dto)).toEqual([]);
    await zonesService.updateStoreRate(100, dto);
    expect(await costs(medellin)).toEqual([expected]);
  });

  it('las rutas antiguas tratan igual el envío gratis desde 0', () => {
    const threshold = (value: unknown) =>
      asReceived(CreateShippingRateDto, { free_shipping_threshold: value }).free_shipping_threshold;
    expect([threshold(0), threshold(null), threshold('')]).toEqual([0, null, null]);
  });

  it('desactivar la zona deja de ofrecerla y activarla la devuelve igual', async () => {
    await zonesService.updateStoreZone(1, { is_active: false });
    expect(await costs(medellin)).toEqual([]);
    await zonesService.updateStoreZone(1, { is_active: true });
    expect(await costs(medellin)).toEqual([10000]);
  });
});
