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
