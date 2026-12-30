/**
 * Catálogo rico de campos por sección: el logo no vive en secciones
 * (`definition.logo` lo maneja) y los totales exponen envío/propina/
 * retención para elegir en factura.
 */
import {
  SECTION_FIELD_CATALOG,
  catalogFieldsForSectionType,
} from '../section-field-catalog';

describe('section-field-catalog', () => {
  it('ninguna sección ofrece f_logo como fila (pintaba la URL cruda)', () => {
    for (const [type, fields] of Object.entries(SECTION_FIELD_CATALOG)) {
      expect(fields.map((f) => f.id)).not.toContain('f_logo');
      expect(fields.map((f) => f.key)).not.toContain('store.logo_url');
    }
  });

  it('totals expone envío, propina, retención y valor en letras', () => {
    const ids = catalogFieldsForSectionType('totals_summary').map((f) => f.id);
    for (const id of ['f_sub', 'f_ship', 'f_tip', 'f_reten', 'f_tot', 'f_words']) {
      expect(ids).toContain(id);
    }
  });

  it('header expone dirección desglosada y email (lo pedido para factura)', () => {
    const ids = catalogFieldsForSectionType('header').map((f) => f.id);
    for (const id of ['f_addr', 'f_addr1', 'f_city', 'f_phone', 'f_email', 'f_nit']) {
      expect(ids).toContain(id);
    }
  });

  it('tipo desconocido devuelve lista vacía (no rompe el editor)', () => {
    expect(catalogFieldsForSectionType('no_existe')).toEqual([]);
  });

  it('document_info ofrece el nombre de referencia con la clave de impresión existente', () => {
    expect(catalogFieldsForSectionType('document_info')).toContainEqual(
      expect.objectContaining({
        id: 'f_customer_alias',
        key: 'document.customer_alias',
        label: 'Nombre de referencia (venta rápida)',
      }),
    );
  });

  it('document_info separa Cajero y Vendedor en dos campos', () => {
    const fields = catalogFieldsForSectionType('document_info');
    expect(fields).toContainEqual(
      expect.objectContaining({ id: 'f_cashier', key: 'document.cashier_name', label: 'Cajero' }),
    );
    expect(fields).toContainEqual(
      expect.objectContaining({ id: 'f_seller', key: 'document.seller_name', label: 'Vendedor' }),
    );
  });

  it('document_info ofrece los seis datos de envío (QUI-1526)', () => {
    const shipping = catalogFieldsForSectionType('document_info').filter((f) => f.id.startsWith('f_shipping_'));
    expect(shipping.map((f) => f.id)).toEqual(['f_shipping_name', 'f_shipping_address', 'f_shipping_address_line1', 'f_shipping_address_line2', 'f_shipping_city', 'f_shipping_phone']);
    for (const f of shipping) expect(f.key).toBe(f.id.replace('f_', 'document.'));
  });
});
