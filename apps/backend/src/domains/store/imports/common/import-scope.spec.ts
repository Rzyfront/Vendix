import { ImportAiController } from '../ai/import-ai.controller';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { assertFileFormat, assertImportMovementOn, assertImportUndoOn, declaredFormatRefusal } from './import-scope';

/** u6-00 · la compuerta del servidor donde ningún otro spec la ejercita. */
describe('compuerta única del importador (§16.1)', () => {
  const setup = () => {
    const consent = { read: jest.fn(async () => ({ status: 'analyzing' })) };
    const controller = new ImportAiController(consent as never, { success: (data: unknown) => data } as never, {} as never, {} as never, {} as never);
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

  it('O2 · se puede deshacer y cambiar lo que ya existe; los archivos de otras entregas siguen cerrados', () => {
    expect(() => assertImportUndoOn()).not.toThrow();
    for (const movement of ['update', 'upsert', 'price_update', 'stock_count', 'stock_adjustment'] as const) {
      expect(() => assertImportMovementOn(movement)).not.toThrow();
    }
    for (const [name, mime] of [
      ['compras.pdf', 'application/pdf'],
      ['foto.jpeg', 'image/jpeg'],
      ['foto.heic', 'image/heic'],
      ['fotos.zip', 'application/zip'],
      ['notas.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['factura.xml', 'application/xml'],
    ]) {
      expect([name, declaredFormatRefusal(name, mime)]).toMatchObject([name, { reason: 'format_off' }]);
    }
  });

  describe('con la compuerta sin deshacer', () => {
    useImportScope({ undo: false, existing_choices: ['keep'] }, []);
    it('deshacer y cambiar lo que ya existe se rechazan', () => {
      expect(() => assertImportUndoOn()).toThrow(expect.objectContaining({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' }));
      expect(() => assertImportMovementOn('upsert')).toThrow();
    });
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
      // A word people write to each other may be part of a name (4a-2, 4b-m2, 4c-2).
      'Ítem, Detalle, Observaciones\nBolsa, Papel, gracias por comprar\nCaja, Cartón, ninguna',
      'Título, Autor, Editorial\nTengo miedo torero, Pedro Lemebel, Seix Barral\nRayuela, Julio Cortázar, Sudamericana',
      'Tarjeta gracias, Papelería\nGlobo feliz, Fiesta',
      'Razón social;Municipio\nPanadería Buenas Tardes;Cali\nEl Trigal;Palmira',
      'Cali, Granos S.A.\nBogotá, Harinas Ltda.',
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
      // The same commas on every line (4a-1, 4b-m1, 4c-1).
      'La camisa roja cuesta mucho, vale 20 mil\nEl pantalón es más caro, vale 50 mil',
      'El mes pasado compramos camisas, pantalones y gorras.\nEste mes llegaron medias, zapatos y correas.\nPara diciembre faltan bolsos, cinturones y bufandas.',
      '3 camisas azules, 2 pantalones negros\n4 gorras rojas, 1 correa',
      'Somos una tienda de barrio, abrimos todos los días\nEl horario es de ocho a seis, menos los domingos',
      'Las camisas cuestan 30 mil, los pantalones 50 mil\nLas medias cuestan 5 mil, los zapatos 90 mil',
      // A chat with its time is not a JSON file (4a-3).
      '[10/12, 3:45] Juan: hola\n[10/12, 3:46] Juan: te paso la lista',
    ]) {
      let refusal: any;
      try {
        paste(message)();
      } catch (error) {
        refusal = error;
      }
      expect([message, refusal?.errorCode, refusal?.getResponse().details]).toEqual([message, 'DOCUMENT_TYPE_NOT_ALLOWED', { reason: 'text_without_columns' }]);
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
