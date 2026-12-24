import { ImportAiController } from '../ai/import-ai.controller';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { assertFileFormat, assertImportUndoOn, declaredFormatRefusal } from './import-scope';

/** u6-00 · la compuerta del servidor donde ningún otro spec la ejercita. */
describe('compuerta única del importador (§16.1)', () => {
  const setup = () => {
    const consent = { read: jest.fn(async () => ({ status: 'analyzing' })) };
    const controller = new ImportAiController(consent as never, { success: (data: unknown) => data } as never);
    return { consent, read: (mode: 'all' | 'range' | 'skip') => controller.aiRead('p', { mode, revision: 1 }) };
  };

  it('ai-read: leer con IA se rechaza sin tocar el saldo; seguir sin IA siempre se puede', async () => {
    const { consent, read } = setup();
    for (const mode of ['all', 'range'] as const) {
      const error = await read(mode).catch((e) => e);
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse().details).toEqual({ reason: 'ai_off' });
    }
    expect(consent.read).not.toHaveBeenCalled();
    await read('skip');
    expect(consent.read).toHaveBeenCalledTimes(1);
  });

  it('deshacer está apagado', () => {
    expect(() => assertImportUndoOn()).toThrow(expect.objectContaining({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' }));
  });

  it('un archivo sin extensión se reconoce por su tipo', () => {
    expect(declaredFormatRefusal('clientes', 'text/csv')).toBeNull();
    expect(declaredFormatRefusal(undefined, 'application/octet-stream')).toMatchObject({ reason: 'format_off' });
  });

  it('un texto con una coma por línea no es una tabla; una lista pegada con «, » sí', () => {
    const paste = (text: string) => () => assertFileFormat(Buffer.from(text), 'texto-pegado.txt', 'text/plain');
    expect(paste('Hola, buenas tardes\nTe paso la lista, gracias')).toThrow(
      expect.objectContaining({ errorCode: 'DOCUMENT_TYPE_NOT_ALLOWED' }),
    );
    for (const table of [
      'Nombre, Descripción\nCafé, Café molido de origen único',
      'Ana, Cali\nLuis, Bogotá',
      'Café molido de origen único, 3000\nTé, 2000',
      'sku,nombre\nA,Café molido de origen único',
      'Camisa roja talla mediana, Ropa de hombre\nPantalón azul de algodón, Ropa de hombre',
      'Listado de mis productos;\nNombre;Precio\nCafé;3000',
    ]) {
      expect(paste(table)).not.toThrow();
    }
    for (const message of [
      'Hola, estos son mis productos de siempre\nTe los paso para que los cargues, gracias',
      'Hola, te paso los productos del pedido de hoy\nSon 3 camisas azules, 2 pantalones negros',
      'Buenas; te paso los datos de la tienda\nQuedo atento; muchas gracias por todo',
      'Hola, necesito 3 cajas de café\nTambién 2 de té, gracias',
      'Quiero importar mis productos, por favor\nSon muchos, gracias',
      'Hola; te escribo\nNecesito ayuda; gracias',
      'Necesito cargar mis productos, por favor.\nTengo camisas, pantalones.\nGracias, Ana',
    ]) {
      expect(paste(message)).toThrow(expect.objectContaining({ errorCode: 'DOCUMENT_TYPE_NOT_ALLOWED' }));
    }
  });

  describe('con todo encendido (fases siguientes)', () => {
    useImportScope();
    it('la misma compuerta deja pasar', async () => {
      const { consent, read } = setup();
      await read('all');
      expect(consent.read).toHaveBeenCalled();
      expect(() => assertImportUndoOn()).not.toThrow();
      expect(declaredFormatRefusal('foto.jpeg', 'image/jpeg')).toBeNull();
      expect(declaredFormatRefusal('compras.pdf', 'application/pdf')).toBeNull();
    });
  });
});
