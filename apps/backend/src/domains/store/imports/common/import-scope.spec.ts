import { ImportAiController } from '../ai/import-ai.controller';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { assertImportUndoOn, declaredFormatRefusal } from './import-scope';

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
