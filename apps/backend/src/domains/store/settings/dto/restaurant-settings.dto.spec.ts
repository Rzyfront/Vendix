import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RestaurantSettingsDto } from './settings-schemas.dto';
import { getDefaultStoreSettings } from '../defaults/default-store-settings';

/**
 * QUI-1321 — `restaurant.table_search_by_categories`, el flag que enciende la
 * búsqueda por categorías en el modal de agregar productos de las mesas.
 */
const check = async (payload: unknown) =>
  validate(plainToInstance(RestaurantSettingsDto, payload));

describe('RestaurantSettingsDto.table_search_by_categories (QUI-1321)', () => {
  it('por defecto está apagado en los ajustes de la tienda', () => {
    expect(getDefaultStoreSettings().restaurant?.table_search_by_categories).toBe(false);
  });

  it('acepta el flag ausente, en true o en false', async () => {
    expect(await check({ enable_table_checkout: true })).toHaveLength(0);
    expect(await check({ table_search_by_categories: true })).toHaveLength(0);
    expect(await check({ table_search_by_categories: false })).toHaveLength(0);
  });

  it('rechaza un valor que no sea booleano', async () => {
    const errors = await check({ table_search_by_categories: 'true' });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].property).toBe('table_search_by_categories');
  });
});

/** QUI-1301 — tercer modo de cocina y ajustes de impresión del híbrido. */
describe('RestaurantSettingsDto · cocina híbrida (QUI-1301)', () => {
  it('por defecto la tienda sigue en virtual y el híbrido no imprime solo', () => {
    const restaurant = getDefaultStoreSettings().restaurant;
    expect(restaurant?.kitchen_mode).toBe('virtual');
    expect(restaurant?.hybrid_printing).toEqual({
      print_trigger: 'manual',
      screen_only_kds_ids: [],
    });
  });

  it('acepta los tres modos y rechaza otros', async () => {
    for (const kitchen_mode of ['virtual', 'physical', 'hybrid']) {
      expect(await check({ kitchen_mode })).toHaveLength(0);
    }
    const errors = await check({ kitchen_mode: 'mixed' });
    expect(errors[0]?.property).toBe('kitchen_mode');
  });

  it('acepta disparadores y estaciones válidos', async () => {
    for (const print_trigger of ['manual', 'on_fire', 'on_preparation']) {
      expect(
        await check({
          kitchen_mode: 'hybrid',
          hybrid_printing: { print_trigger, screen_only_kds_ids: [2, 5] },
        }),
      ).toHaveLength(0);
    }
  });

  it('rechaza un disparador desconocido o estaciones que no son ids', async () => {
    const badTrigger = await check({ hybrid_printing: { print_trigger: 'always' } });
    expect(badTrigger[0]?.property).toBe('hybrid_printing');
    const badIds = await check({ hybrid_printing: { screen_only_kds_ids: ['barra', 0] } });
    expect(badIds[0]?.property).toBe('hybrid_printing');
  });
});

/** QUI-1458 — «Entregas automáticas». */
describe('RestaurantSettingsDto · entregas automáticas (QUI-1458)', () => {
  it('nace apagado, acepta encender y apagar, y rechaza lo que no es sí o no', async () => {
    expect(getDefaultStoreSettings().restaurant?.auto_delivery).toBe(false);
    for (const auto_delivery of [true, false]) {
      expect(await check({ auto_delivery })).toHaveLength(0);
    }
    expect((await check({ auto_delivery: 'yes' }))[0]?.property).toBe('auto_delivery');
  });
});

/** QUI-1457 — confirmar «Iniciar» y «Listo» en la cocina. */
describe('RestaurantSettingsDto.kds_confirm_status_change', () => {
  it('viene encendido, se puede apagar y solo acepta sí o no', async () => {
    expect(getDefaultStoreSettings().restaurant?.kds_confirm_status_change).toBe(true);
    expect(await check({ kds_confirm_status_change: false })).toHaveLength(0);
    const errors = await check({ kds_confirm_status_change: 'no' });
    expect(errors[0]?.property).toBe('kds_confirm_status_change');
  });
});

describe('RestaurantSettingsDto.kds_deliverable_types (QUI-1505)', () => {
  it('por defecto cocina entrega todo menos mesa; acepta uno solo y rechaza lo que no sea sí o no', async () => {
    expect(getDefaultStoreSettings().restaurant?.kds_deliverable_types).toEqual({
      table: false,
      counter: true,
      takeaway: true,
      home_delivery: true,
      scheduled: true,
    });
    expect(await check({ kds_deliverable_types: { counter: false } })).toHaveLength(0);
    const errors = await check({ kds_deliverable_types: { counter: 'no' } });
    expect(errors[0]?.property).toBe('kds_deliverable_types');
  });
});
