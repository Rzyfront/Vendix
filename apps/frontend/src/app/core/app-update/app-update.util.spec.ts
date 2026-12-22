import {
  ReminderLadder,
  isChunkLoadError,
  isCommercialPage,
  isDeferLoadError,
  parsePublishedShell,
  parsePublishedVersion,
  readDocumentVersion,
  reminderDelayMs,
} from './app-update.util';

const V = 'a'.repeat(32);
const MIN = 60_000;

function fakeStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe('app-update.util (QUI-1332)', () => {
  it('espera 5, 10, 20, 40, 80… minutos', () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => reminderDelayMs(n) / MIN)).toEqual([5, 10, 20, 40, 80, 160]);
    expect(Number.isFinite(reminderDelayMs(5000))).toBeTrue();
  });

  it('solo acepta el JSON exacto de la versión', () => {
    expect(parsePublishedVersion(JSON.stringify({ app: 'vendix-web', version: V }))).toBe(V);
    const rejected = ['', '<html></html>', '{"app":"vendix-web"', 'null', '[]', '"x"', `{"version":"${V}"}`,
      `{"app":"otra","version":"${V}"}`, '{"app":"vendix-web","version":"1.2.3"}', '{"app":"vendix-web","version":null}'];
    for (const body of rejected) expect(parsePublishedVersion(body)).withContext(body).toBeNull();
  });

  it('lee la versión y los archivos del HTML publicado', () => {
    const html = `<html><head><meta name="vendix-app-version" content="${V}">
      <link rel="modulepreload" href="chunk-B.js"><link rel="stylesheet" href="styles-C.css">
      <link rel="preconnect" href="https://api.test"></head><body><script src="main-A.js" type="module"></script></body></html>`;
    expect(parsePublishedShell(html)?.version).toBe(V);
    expect(parsePublishedShell(html)?.assets.sort()).toEqual(['/chunk-B.js', '/main-A.js', '/styles-C.css']);
    expect(parsePublishedShell('<html><script src="main-A.js"></script></html>')).toBeNull();
    expect(readDocumentVersion(new DOMParser().parseFromString('<html></html>', 'text/html'))).toBeNull();
  });

  it('reconoce la falla de descarga en Chrome, Firefox, Safari y @defer', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js'))).toBeTrue();
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module: https://x/chunk-A.js'))).toBeTrue();
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBeTrue();
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBeFalse();
    expect(isChunkLoadError(null)).toBeFalse();
    expect(isDeferLoadError(Object.assign(new Error('NG0750'), { code: -750 }))).toBeTrue();
    expect(isDeferLoadError(new Error('x'))).toBeFalse();
  });

  it('la portada y las páginas comerciales no avisan; los paneles y las tiendas sí', () => {
    for (const pathname of ['/', '/pricing', '/sectores/restaurantes', '/auth/login']) {
      expect(isCommercialPage({ hostname: 'vendix.online', pathname })).withContext(pathname).toBeTrue();
    }
    expect(isCommercialPage({ hostname: 'vendix.online', pathname: '/super-admin/stores' })).toBeFalse();
    expect(isCommercialPage({ hostname: 'tienda.vendix.online', pathname: '/' })).toBeFalse();
  });

  describe('ReminderLadder', () => {
    it('sale una vez y vuelve a los 5, 10, 20, 40 y 80 minutos', () => {
      const ladder = new ReminderLadder(V, fakeStorage());
      let now = 1_000_000;
      expect(ladder.claim(now)).toBeTrue();
      for (const minutes of [5, 10, 20, 40, 80]) {
        expect(ladder.claim(now + minutes * MIN - 1)).withContext(`antes de ${minutes}`).toBeFalse();
        now += minutes * MIN;
        expect(ladder.claim(now)).withContext(`a los ${minutes}`).toBeTrue();
      }
    });

    it('otra pestaña con la misma versión no repite el aviso y sigue la misma escalera', () => {
      const storage = fakeStorage();
      const [a, b] = [new ReminderLadder(V, storage), new ReminderLadder(V, storage)];
      expect(a.claim(0)).toBeTrue();
      expect(b.claim(1000)).toBeFalse();
      expect(b.claim(5 * MIN)).toBeTrue();
      expect(a.read(5 * MIN)).toEqual({ count: 2, nextAt: 15 * MIN });
    });

    it('una pestaña ya actualizada empieza limpia sin borrar la escalera de la otra', () => {
      const storage = fakeStorage();
      const old = new ReminderLadder(V, storage);
      old.claim(0);
      const updated = new ReminderLadder('b'.repeat(32), storage);
      expect(updated.isDue(1)).toBeTrue();
      updated.claim(1);
      expect(old.isDue(2)).toBeFalse();
    });

    it('sigue funcionando sin localStorage, con datos dañados o si el reloj se atrasa', () => {
      const blocked = { getItem: () => null, setItem: () => { throw new Error('quota'); } };
      const memoryOnly = new ReminderLadder(V, blocked);
      expect(memoryOnly.claim(0)).toBeTrue();
      expect(memoryOnly.claim(1)).toBeFalse();

      const broken = fakeStorage();
      broken.setItem('vendix:update-reminder', '{"x":');
      expect(new ReminderLadder(V, broken).claim(0)).toBeTrue();

      const storage = fakeStorage();
      new ReminderLadder(V, storage).claim(1_000 * MIN);
      expect(new ReminderLadder(V, storage).read(0)?.nextAt).toBe(5 * MIN);
    });
  });
});
