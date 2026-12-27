import {
  PRINTED_STORE_ADDRESS_WHERE,
  findUnrecognizedCity,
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

  // Crear o editar la tienda nunca guarda el código del municipio.
  it.each([
    ['Bogotá', 'Cundinamarca', '11001'],
    ['Bogotá', 'Bogotá', '11001'],
    ['Bogotá D.C.', 'Bogotá D.C.', '11001'],
    ['Bogotá, D.C.', 'Cundinamarca', '11001'],
    ['BOGOTA DC', 'Distrito Capital', '11001'],
    ['Bogotá', null, '11001'],
    ['Cartagena', 'Bolívar', '13001'],
    ['Cúcuta', 'Norte de Santander', '54001'],
    ['Cali', 'Valle', '76001'],
    ['Santiago de Cali', 'Valle del Cauca', '76001'],
    ['Buga', 'Valle del Cauca', '76111'],
    ['Tumaco', 'Nariño', '52835'],
    ['Carmen de Viboral', 'Antioquia', '05148'],
    ['Carmen de Bolívar', 'Bolívar', '13244'],
    ['Mompox', 'Bolívar', '13468'],
    ['Ubaté', 'Cundinamarca', '25843'],
    ['San Juan de Pasto', 'Nariño', '52001'],
    ['Carmen de Chucurí', 'Santander', '68235'],
    ['Sincé', 'Sucre', '70742'],
    ['Mariquita', 'Tolima', '73443'],
    ['San Andrés', 'Archipiélago de San Andrés, Providencia y Santa Catalina', '88001'],
    ['Medellín', 'Antioquia', '05001'],
  ])('«%s / %s» sin código es %s', (city, state_province, code) => {
    expect(codeOf({ city, state_province, municipality_code: null })).toBe(code);
  });

  it.each([
    ['Bogotá', 'Antioquia'],
    ['Cartagena', 'Antioquia'],
    ['Bolívar', 'Bolívar'],
    ['San José', 'Antioquia'],
    ['Buga', null],
  ])('«%s / %s» no se adivina y se dice cuál ciudad falló', (city, state_province) => {
    const typed = row({ city, state_province, municipality_code: null });
    expect(pickEstablishmentAddress([typed])).toBeNull();
    expect(findUnrecognizedCity([typed])).toBe(city);
  });

  it('sin calle o sin ciudad no culpa a la ciudad', () => {
    expect(findUnrecognizedCity([])).toBeNull();
    expect(findUnrecognizedCity([row({ address_line1: ' ', city: 'Xyz' })])).toBeNull();
    expect(findUnrecognizedCity([row({ city: null, municipality_code: null })])).toBeNull();
    expect(findUnrecognizedCity([row()])).toBeNull();
  });

  it('imprimir no trae los envíos a compradores sin cuenta', () => {
    expect(PRINTED_STORE_ADDRESS_WHERE).toEqual({
      user_id: null,
      NOT: { type: 'shipping', is_primary: false },
    });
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
