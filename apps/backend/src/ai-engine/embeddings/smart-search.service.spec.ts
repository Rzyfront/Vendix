import { RequestContextService } from '../../common/context/request-context.service';
import {
  SMART_SEARCH_WAIT_MS,
  SmartSearchService,
} from './smart-search.service';

/** QUI-1478: when the smart search is not available, the normal one answers. */
describe('SmartSearchService', () => {
  const normal = [{ entity_type: 'product', entity_id: 4, content: 'Café' }];
  const smart = [
    {
      id: 1,
      entity_type: 'product',
      entity_id: 5,
      content: 'Té',
      similarity: 1,
    },
  ];
  let searchByText: jest.Mock;
  let searchByWords: jest.Mock;
  let refusalOf: jest.Mock;

  const search = (contextStore = 7) =>
    RequestContextService.run(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: contextStore,
        organization_id: 3,
      },
      () =>
        new SmartSearchService(
          { searchByText } as any,
          { searchByWords } as any,
          { refusalOf } as any,
        ).search(7, 'cafe', ['product']),
    );

  beforeEach(() => {
    searchByText = jest.fn(async () => smart);
    searchByWords = jest.fn(async () => normal);
    refusalOf = jest.fn(async () => null);
  });

  it('uses the smart search when it answers', async () => {
    await expect(search()).resolves.toEqual({ mode: 'smart', results: smart });
    expect(searchByWords).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the provider fails',
      () => searchByText.mockRejectedValue(new Error('x')),
    ],
    ['it finds nothing', () => searchByText.mockResolvedValue([])],
  ])('uses the normal one when %s', async (_name, arrange) => {
    arrange();
    await expect(search()).resolves.toEqual({
      mode: 'normal',
      results: normal,
    });
    expect(searchByWords).toHaveBeenCalledWith(
      { store_id: 7, organization_id: 3 },
      'cafe',
      ['product'],
      5,
    );
  });

  it('uses the normal one when the provider hangs', async () => {
    jest.useFakeTimers();
    try {
      searchByText.mockReturnValue(new Promise(() => undefined));
      const answer = search();
      await jest.advanceTimersByTimeAsync(SMART_SEARCH_WAIT_MS);
      await expect(answer).resolves.toEqual({
        mode: 'normal',
        results: normal,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('a plan without it goes straight to the normal one', async () => {
    refusalOf.mockResolvedValue('SUBSCRIPTION_005');
    await expect(search()).resolves.toMatchObject({ mode: 'normal' });
    expect(searchByText).not.toHaveBeenCalled();
  });

  it('never searches another store', async () => {
    await expect(search(8)).rejects.toThrow('TENANT_CONTEXT_MISMATCH');
    expect(searchByWords).not.toHaveBeenCalled();
  });
});
