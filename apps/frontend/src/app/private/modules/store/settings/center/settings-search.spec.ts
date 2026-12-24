import { SETTINGS_ENTRIES } from './settings-catalog';
import { searchSettings } from './settings-search';

const ids = (query: string): string[] => searchSettings(SETTINGS_ENTRIES, query).map((entry) => entry.id);

describe('Buscador de Configuración', () => {
  it('«propina», «DIAN» y «WhatsApp» llevan primero a su ajuste', () => {
    expect(ids('propina')[0]).toBe('registrar-propinas');
    expect(ids('DIAN')[0]).toBe('conexion-dian');
    expect(ids('WhatsApp')).toContain('canales');
    expect(['canales', 'pedido-whatsapp']).toContain(ids('WhatsApp')[0]);
  });

  it('ignora tildes, mayúsculas y plurales', () => {
    expect(ids('NÓMINA')).toEqual(ids('nomina'));
    expect(ids('nomina')).toContain('ajustes-nomina');
    expect(ids('numeración')).toContain('numeraciones');
    expect(ids('metodos de envio')[0]).toBe('metodos-envio');
    expect(ids('propinas')[0]).toBe('registrar-propinas');
  });

  it('encuentra por el nombre y el lugar viejos', () => {
    expect(ids('logística')).toEqual(jasmine.arrayContaining(['stock-bajo', 'flujo-despacho']));
    expect(ids('personalización')).toContain('logo-negocio');
    expect(ids('apariencia')).toContain('colores');
    expect(ids('caja registradora')).toEqual(jasmine.arrayContaining(['cajas', 'habilitar-caja']));
    expect(ids('formatos de impresión')).toContain('plantillas');
    expect(ids('ubicaciones')).toContain('bodegas');
    expect(ids('planta')).toContain('planta');
    expect(ids('AIU')).toEqual(['perfiles-factura']);
    expect(ids('imprimir al cobrar')).toEqual(['plantillas']);
  });

  it('cada ajuste se encuentra escribiendo su nombre', () => {
    for (const entry of SETTINGS_ENTRIES) {
      expect(ids(entry.name)).withContext(entry.name).toContain(entry.id);
    }
  });

  it('exige todas las palabras y no parte palabras por la mitad', () => {
    expect(ids('propina dian')).toEqual([]);
    expect(ids('ropina')).toEqual([]);
    expect(ids('')).toEqual([]);
    expect(ids('   ')).toEqual([]);
  });
});
