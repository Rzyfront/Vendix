import { entryReversalChain, readEntryChains, type EntryChainLink } from './entry-reversal-chain';

/** u3-11 (§6.5.1 point 1.5): the live state is the last entry of the chain. */

const link = (id: number, status: string, of: number | null = null): EntryChainLink => ({
  id,
  status,
  reversal_of_entry_id: of,
});

describe('entryReversalChain', () => {
  it('original sin revertir: vivo, y se revierte él mismo', () => {
    expect(entryReversalChain(link(10, 'posted'), [])).toEqual({
      kind: 'live',
      original_id: 10,
      last_id: 10,
      last_status: 'posted',
      reversals: 0,
    });
  });

  it('revertido: no cuenta, y su última pieza es la reversión', () => {
    expect(entryReversalChain(link(10, 'voided'), [link(11, 'posted', 10)])).toEqual(
      expect.objectContaining({ kind: 'reverted', last_id: 11, reversals: 1 }),
    );
  });

  it('restablecido: vuelve a contar, y lo que se revierte es el último asiento, no el original', () => {
    const links = [link(11, 'voided', 10), link(12, 'posted', 11)];
    expect(entryReversalChain(link(10, 'voided'), links)).toEqual(
      expect.objectContaining({ kind: 'live', last_id: 12, reversals: 2 }),
    );
  });

  it('revertido otra vez: no cuenta', () => {
    const links = [link(13, 'posted', 12), link(12, 'voided', 11), link(11, 'voided', 10)];
    expect(entryReversalChain(link(10, 'voided'), links)).toEqual(
      expect.objectContaining({ kind: 'reverted', last_id: 13, reversals: 3 }),
    );
  });

  it('anulado sin reversión, borrador o ciclo: roto, nunca se adivina', () => {
    expect(entryReversalChain(link(10, 'voided'), []).kind).toBe('broken');
    expect(entryReversalChain(link(10, 'draft'), []).kind).toBe('broken');
    expect(entryReversalChain(link(10, 'voided'), [link(11, 'voided', 10), link(10, 'voided', 11)]).kind).toBe('broken');
  });

  it('ignora otras cadenas y, con dos reversiones del mismo asiento, manda la primera', () => {
    const links = [link(31, 'posted', 30), link(15, 'posted', 10), link(12, 'posted', 10)];
    expect(entryReversalChain(link(10, 'voided'), links).last_id).toBe(12);
  });
});

describe('readEntryChains', () => {
  it('lee una generación por consulta, siempre con la organización y la entidad', async () => {
    const table = [
      { ...link(10, 'voided'), source_type: 'inventory.adjusted' },
      { ...link(11, 'voided', 10), source_type: 'reversal' },
      { ...link(12, 'posted', 11), source_type: 'reversal' },
      { ...link(20, 'posted'), source_type: 'inventory.adjusted' },
      { ...link(30, 'voided'), source_type: 'inventory.adjusted' },
      { ...link(31, 'posted', 30), source_type: 'reversal' },
    ];
    const findMany = jest.fn(async ({ where }: { where: Record<string, any> }) =>
      table.filter((e) =>
        where.reversal_of_entry_id
          ? e.source_type === where.source_type && where.reversal_of_entry_id.in.includes(e.reversal_of_entry_id)
          : where.id.in.includes(e.id),
      ),
    );
    const scope = { organization_id: 1, accounting_entity_id: 77 };
    const chains = await readEntryChains({ accounting_entries: { findMany } } as never, scope, [10, 20, 30, 99]);
    expect([...chains].map(([id, c]) => [id, c.kind, c.last_id])).toEqual([
      [10, 'live', 12],
      [20, 'live', 20],
      [30, 'reverted', 31],
    ]);
    expect(findMany).toHaveBeenCalledTimes(3);
    for (const [args] of findMany.mock.calls) expect(args.where).toEqual(expect.objectContaining(scope));
  });
});
