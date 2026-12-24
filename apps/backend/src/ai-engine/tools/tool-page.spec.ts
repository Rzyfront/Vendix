import { inStableOrder, pageArgs, pageInfo, pageRows } from './tool-page';

describe('tool-page', () => {
  const rows = Array.from({ length: 12 }, (_, i) => i + 1);

  it('says how many there are and how to see the rest when it cuts', () => {
    const { rows: shown, page } = pageRows(rows, {}, 10);
    expect(shown).toHaveLength(10);
    expect(page).toEqual({
      total: 12,
      has_more: true,
      aviso: 'Hay más: se muestran 1 a 10 de 12. Para seguir usa offset=10.',
    });
  });

  it('adds no notice when everything fits', () => {
    expect(pageRows(rows, { offset: 10 }, 10).page).toEqual({
      total: 12,
      has_more: false,
    });
    expect(pageRows(null, undefined, 10)).toEqual({
      rows: [],
      page: { total: 0, has_more: false },
    });
  });

  it.each([
    [{ limit: 500 }, { limit: 100, offset: 0 }],
    [{ limit: -1, offset: -5 }, { limit: 20, offset: 0 }],
    [{ limit: 'x', offset: 'y' }, { limit: 20, offset: 0 }],
    [{ limit: '7', offset: '3' }, { limit: 7, offset: 3 }],
  ])('bounds %j', (args, expected) => {
    expect(pageArgs(args, 20)).toEqual(expected);
  });

  it('orders by ids so the next page never repeats a row, without touching the input', () => {
    const input = [{ a: 2, b: null }, { a: 1, b: 5 }, { a: 1, b: null }];
    expect(inStableOrder(input, (r) => [r.a, r.b])).toEqual([
      { a: 1, b: null },
      { a: 1, b: 5 },
      { a: 2, b: null },
    ]);
    expect(input[0].a).toBe(2);
    expect(inStableOrder(undefined, () => [])).toEqual([]);
  });

  it('names the argument of a tool that pages another way', () => {
    expect(
      pageInfo({ shown: 25, total: 60, offset: 25, next: 'page=3' }).aviso,
    ).toBe('Hay más: se muestran 26 a 50 de 60. Para seguir usa page=3.');
  });
});
