import { ImportArchiveStoreLock } from './import-archive-store-lock';

/**
 * u6-14 · un cambio a la vez en los datos del sistema anterior de una tienda.
 *
 * Como dueño de una tienda, quiero que un borrado largo no se cruce con unos
 * documentos que están llegando, para que nada de esa persona vuelva a quedar.
 */
describe('Un cambio a la vez en el archivo de una tienda (u6-14)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Redis with one key that expires by itself. */
  function redis() {
    let held: { token: string; until: number } | null = null;
    const live = () => (held && held.until > Date.now() ? held : (held = null));
    return {
      set: jest.fn(async (_key: string, token: string, _ex: string, seconds: number) => (live() ? null : ((held = { token, until: Date.now() + seconds * 1000 }), 'OK'))),
      eval: jest.fn(async (script: string, _n: number, _key: string, token: string, seconds?: number) => {
        if (live()?.token !== token) return 0;
        held = script.includes("'expire'") ? { token, until: Date.now() + Number(seconds) * 1000 } : null;
        return 1;
      }),
    };
  }

  it('un trabajo de una hora no pierde el turno, y al terminar lo deja', async () => {
    const one = redis();
    const lock = new ImportArchiveStoreLock(one as never);
    let end!: () => void;
    const work = lock.hold(7, () => new Promise<void>((resolve) => (end = resolve)));
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    await expect(lock.hold(7, async () => 'otro')).rejects.toMatchObject({ message: expect.stringContaining('Ya hay un cambio en curso') });
    end();
    await work;
    expect(jest.getTimerCount()).toBe(0);
    await expect(lock.hold(7, async () => 'otro')).resolves.toBe('otro');
  });
});
