import 'reflect-metadata';
import { getMetadataStorage } from 'class-validator';
import { UpdateProductDto } from './index';
import { BulkEditableChangesDto } from './bulk-edit-products.dto';

/**
 * QUI-1410 — Como encargado del catálogo, quiero poder cambiar en masa todo lo
 * que se configura en un producto, para no abrirlos uno por uno.
 *
 * Si este spec falla es porque se agregó una opción al producto sin decidir si
 * va en la edición masiva. Hay tres salidas:
 *   1. Va en masa → agrégala a `BulkEditableChangesDto` y, en la pantalla, a
 *      `bulk-editable-fields.constant.ts`.
 *   2. Va en masa con una acción propia → anótala en `BY_ACTION`.
 *   3. No tiene sentido en grupo → anótala en `NOT_IN_BULK` con el motivo.
 */
const BY_ACTION: Record<string, keyof BulkEditableChangesDto> = {
  category_ids: 'category_action',
  brand_id: 'brand_action',
  tax_category_ids: 'tax_category_action',
  tax_inclusive_map: 'tax_category_action',
  enabled_price_tier_ids: 'price_tier_action',
};

const NOT_IN_BULK: Record<string, string> = {
  name: 'Es único de cada producto.',
  description: 'Describe a un solo producto.',
  slug: 'Es la dirección web única de cada producto.',
  sku: 'Es único en la tienda.',
  barcode: 'Es único en la tienda.',
  scale_code: 'Es único en la tienda.',
  images: 'Las fotos son de cada producto (hay carga masiva de fotos aparte).',
  image_urls: 'Las fotos son de cada producto.',
  variants: 'Cada producto tiene sus propias variantes.',
  variant_removal_stock_mode: 'Solo aplica al quitar variantes.',
  combo_items: 'Cada combo lleva sus propios productos.',
  price: 'Es otro nombre de base_price, que sí va en masa.',
  stock_quantity: 'Las existencias se mueven con entradas y ajustes.',
  stock_by_location: 'Las existencias se mueven con entradas y ajustes.',
  stock_transfer_mode: 'Solo aplica al crear variantes.',
};

const propertiesOf = (dto: new () => object): Set<string> =>
  new Set(
    getMetadataStorage()
      .getTargetValidationMetadatas(dto, '', true, false)
      .map((metadata) => metadata.propertyName),
  );

describe('Edición masiva: cada opción del producto está decidida (QUI-1410)', () => {
  const product = propertiesOf(UpdateProductDto);
  const bulk = propertiesOf(BulkEditableChangesDto);

  it('toda opción del producto va en masa o dice por qué no', () => {
    expect(product.size).toBeGreaterThan(70);
    const undecided = [...product].filter(
      (key) =>
        !bulk.has(key) &&
        !(key in NOT_IN_BULK) &&
        !(key in BY_ACTION && bulk.has(BY_ACTION[key])),
    );
    expect(undecided).toEqual([]);
  });

  it('las listas no guardan opciones que ya no existen ni que se contradicen', () => {
    for (const key of [...Object.keys(NOT_IN_BULK), ...Object.keys(BY_ACTION)]) {
      expect(product).toContain(key);
      expect(bulk).not.toContain(key);
    }
  });
});
