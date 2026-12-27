import {
  pickEstablishmentAddress,
  resolvePrintedSellingAddress,
} from './establishment-address.util';

/**
 * QUI-1451 · Como cliente de una tienda, quiero que mi factura diga dónde está
 * hoy el local, y que al reimprimirla diga lo mismo que se firmó.
 */
const row = (over: Record<string, unknown> = {}) => ({
  id: 1,
  type: 'store_physical',
  is_primary: true,
  address_line1: 'Calle 1 # 2-3',
  city: 'Yopal',
  state_province: 'Casanare',
  municipality_code: '85001',
  country_code: 'CO',
  ...over,
});
const codeOf = (over: Record<string, unknown>) =>
  pickEstablishmentAddress([row(over)])?.city_code ?? null;

describe('Dirección del establecimiento', () => {
  it('si la tienda cambió de ciudad manda la ciudad escrita, no el código viejo', () => {
    expect(codeOf({})).toBe('85001');
    expect(codeOf({ city: 'Medellín', state_province: 'Antioquia' })).toBe('05001');
  });

  it('si la ciudad nueva no se reconoce no declara el municipio anterior', () => {
    expect(codeOf({ city: 'Medelin', state_province: 'Antioquia' })).toBeNull();
    expect(codeOf({ city: 'Medellín', state_province: null })).toBeNull();
  });

  it('conserva el código cuando la ciudad escrita no lo contradice', () => {
    expect(codeOf({ city: null, state_province: null })).toBe('85001');
    expect(codeOf({ state_province: null })).toBe('85001');
    expect(
      codeOf({ city: 'Bogotá', state_province: 'Cundinamarca', municipality_code: '11001' }),
    ).toBe('11001');
  });

  it('un documento firmado se imprime con la dirección que se firmó', () => {
    const party = (tag: string, line: string) =>
      `<cac:${tag}><cac:Party><cac:PhysicalLocation><cac:Address><cbc:ID>85001</cbc:ID>` +
      `<cbc:CityName>Yopal</cbc:CityName><cbc:CountrySubentity>Casanare</cbc:CountrySubentity>` +
      `<cbc:CountrySubentityCode>85</cbc:CountrySubentityCode><cac:AddressLine>` +
      `<cbc:Line>${line}</cbc:Line></cac:AddressLine></cac:Address></cac:PhysicalLocation>` +
      `</cac:Party></cac:${tag}>`;
    const xml =
      party('AccountingSupplierParty', 'Oficina A &amp; B') +
      party('AccountingCustomerParty', 'Casa del cliente');
    expect(resolvePrintedSellingAddress(xml, [row()])).toEqual({
      address_line: 'Oficina A & B',
      city_name: 'Yopal',
      department_name: 'Casanare',
    });
    // Sin firmar, o sin dirección en el XML: la que se va a declarar.
    for (const unsigned of [null, '<mock-xml>1</mock-xml>']) {
      expect(resolvePrintedSellingAddress(unsigned, [row()])?.address_line).toBe(
        'Calle 1 # 2-3',
      );
    }
  });
});
