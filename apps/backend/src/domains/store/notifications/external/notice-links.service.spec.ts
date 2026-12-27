import { NOTICE_LINK_DAYS, NoticeLinksService } from './notice-links.service';

const config = (values: Record<string, string>) => ({ get: (key: string) => values[key] }) as never;
const links = new NoticeLinksService(config({ CRM_UNSUBSCRIBE_SECRET: 'secreto' }));
const NOW = Date.UTC(2026, 11, 24);
const DAY = 86_400_000;

describe('NoticeLinksService (QUI-1379)', () => {
  it('devuelve lo firmado mientras no venza', () => {
    const payload = { kind: 'detail' as const, store_id: 5, id: 88 };
    const token = links.token(payload, NOW);
    expect(links.verify(token, ['detail'], NOW + (NOTICE_LINK_DAYS - 1) * DAY)).toEqual(payload);
    expect(links.verify(token, ['detail'], NOW + NOTICE_LINK_DAYS * DAY + 1000)).toBeNull();
  });

  it('el de baja no vence', () => {
    const token = links.token({ kind: 'stop', store_id: 5, id: 3 }, NOW);
    expect(links.verify(token, ['stop'], NOW + 900 * DAY)).toEqual({ kind: 'stop', store_id: 5, id: 3 });
  });

  it('un enlace de detalle no sirve para confirmar', () => {
    expect(links.verify(links.token({ kind: 'detail', store_id: 5, id: 3 }, NOW), ['confirm'], NOW)).toBeNull();
  });

  it('cambiar la tienda o el registro rompe la firma', () => {
    const token = links.token({ kind: 'detail', store_id: 5, id: 88 }, NOW);
    const [body, signature] = token.split('.');
    const other = Buffer.from(
      Buffer.from(body, 'base64url').toString().replace('.5.88.', '.6.88.'),
    ).toString('base64url');
    expect(other).not.toBe(body);
    expect(links.verify(`${other}.${signature}`, ['detail'], NOW)).toBeNull();
  });

  it.each([undefined, '', 'x', 'a.b', 'a.b.c', 'é'.repeat(400)])('rechaza %p', (token) => {
    expect(links.verify(token, ['detail', 'sample', 'confirm', 'stop'], NOW)).toBeNull();
  });

  it('en producción exige el secreto', () => {
    const open = new NoticeLinksService(config({ NODE_ENV: 'production' }));
    expect(() => open.token({ kind: 'stop', store_id: 1, id: 1 })).toThrow('CRM_UNSUBSCRIBE_SECRET');
  });
});
