import { RequestContextService } from '../../../common/context/request-context.service';
import { readArtifactPage } from '../../context/tool-result-compaction';
import { ApiCatalogService, leavesItsRoute } from './api-catalog.service';
import { createApiBridgeTools } from './api-bridge.tools';

describe('H bridge preserves full data before persistence and bounded artifact readers', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {});
  afterEach(() => {
    global.fetch = originalFetch;
  });
  async function bridge(body: string, readAllowed = true) {
    const catalog = new ApiCatalogService(
      {} as never,
      {} as never,
      {} as never,
    );
    const path = 'store/vexi/objectives/:id/results/:resultId';
    Object.assign(catalog, {
      entries: [
        {
          path,
          method: 'GET',
          area: 'store',
          domain: 'vexi',
          controller: 'Vexi',
          handler: 'artifact',
          requiredPermissions: ['read'],
        },
      ],
    });
    const fetch = jest
      .fn()
      .mockResolvedValue({ ok: true, text: async () => body });
    global.fetch = fetch;
    const tools = createApiBridgeTools({ catalog, attachments: {} as never });
    const result = await RequestContextService.runIsolated(
      {
        user_id: 1,
        organization_id: 2,
        store_id: 3,
        permissions: readAllowed ? ['read'] : [],
        roles: [],
        is_owner: false,
        is_super_admin: false,
        access_token: 'synthetic-test-only',
      },
      () =>
        tools.find((tool) => tool.name === 'call_endpoint')!.handler!(
          { path: 'store/vexi/objectives/abc/results/def' },
          {},
        ),
    );
    return { result, fetch };
  }
  it.each(['true', 'false'])(
    'preserves full escaped JSON over6000 chars with routing=%s',
    async (routing) => {
      const body = JSON.stringify({
        data: Array.from({ length: 300 }, (_, id) => ({
          id,
          note: '\0"\\'.repeat(40),
        })),
      });
      const response = await bridge(body);
      expect(body.length).toBeGreaterThan(6000);
      expect(response.result).toBe(body);
      expect(response.fetch).toHaveBeenCalledTimes(1);
    },
  );
  it('does not paginate the D1 reader again and lose its artifact_cursor/units', async () => {
    const page = readArtifactPage(
      Array.from({ length: 90 }, (_, id) => ({ id })),
      { limit: 20 },
    );
    const body = JSON.stringify({
      success: true,
      data: { ...page, next_query: { artifact_cursor: page.cursor } },
    });
    expect((await bridge(body)).result).toBe(body);
    expect(
      JSON.parse((await bridge(body)).result).data.next_query.artifact_cursor,
    ).toBe(page.cursor);
  });
  it('never skips catalog permissions to retrieve an artifact', async () => {
    const response = await bridge('{"secret":"foreign"}', false);
    expect(response.fetch).not.toHaveBeenCalled();
    expect(response.result).not.toContain('foreign');
  });
});

/**
 * u5-42. Como dueño de tienda, no quiero que Vex llegue a otra ruta que la que
 * tiene permitida: `reverts/..` coincidía con los conteos del deshacer y pedía
 * la importación completa, con sus valores.
 */
describe('u5-42: el puente no sale de la ruta que coincide', () => {
  const originalFetch = global.fetch;
  const fetch = jest.fn();
  beforeEach(() => {
    fetch.mockReset().mockResolvedValue({ ok: true, status: 200, text: async () => '{"data":{"id":1}}' });
    global.fetch = fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  const REVERTS = 'store/things/:id/reverts/:revert_id';
  const catalog = new ApiCatalogService({} as never, {} as never, {} as never);
  Object.assign(catalog, {
    entries: (['GET', 'PATCH', 'DELETE'] as const).map((method) => ({
      path: REVERTS, method, area: 'store', domain: 'things', controller: 'Things', handler: 'x', requiredPermissions: [],
    })),
  });
  const tools = createApiBridgeTools({ catalog, attachments: {} as never });
  const as = <T>(work: () => T): T =>
    RequestContextService.runIsolated(
      { user_id: 1, organization_id: 2, store_id: 3, permissions: [], roles: [], is_owner: false, is_super_admin: false, access_token: 'synthetic-test-only' },
      work,
    ) as T;
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  const read = async (path: string) => JSON.parse((await as(() => tool('call_endpoint').handler!({ path }, {}))) as string);

  const WRONG = [
    '..', '.', '%2e%2e', '%2E%2e', '%2E%2E', '.%2e', '%2e', '%252e%252e', '%25252E.', '../', '..?a=1', '..#x', '.\t.', ' .. ',
    // `new URL()` drops tabs and line breaks before reading the `%xx`.
    '%\t2e%\t2e', '%2\ne%2\ne', '.%\t2e', '%\r2E.', '%\t252e%252\ne', 'mana\tgement', '\u0000..', 'x\u007f',
    '%2e%2e%2ftables', 'x%2f..', '..\\tables', 'x\\y', '%5c..', '?a=1', '#x', ' ', '%20',
  ];
  it.each(WRONG)('lectura y escritura con %j: rechazadas sin ninguna petición', async (last) => {
    const path = `store/things/run-1/reverts/${last}`;
    expect(await read(path)).toMatchObject({ error_code: 'API_BRIDGE_PATH_INVALID' });
    for (const method of ['PATCH', 'DELETE']) {
      const args = { path, method, body: {} };
      expect(await as(() => tool('write_endpoint').preview!(args, {}))).toMatchObject({ status: 'error' });
      expect(JSON.parse((await as(() => tool('write_endpoint').handler!(args, {}))) as string)).toMatchObject({
        applied: false, error_code: 'API_BRIDGE_PATH_INVALID',
      });
    }
    expect(catalog.find(path, 'GET')).toBeUndefined();
    expect(catalog.methodsFor(path)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['store/things/%\t2e%\t2e/reverts/x', 'sto\nre/things/run-1/reverts/x', 'store/things/../things/reverts/x', 'store/things/run-1?/reverts/latest', 'store/things/run-1#/reverts/latest', '../things/run-1/reverts/x'])(
    'tampoco en medio de la ruta: %j',
    async (path) => {
      expect(await read(path)).toMatchObject({ error_code: 'API_BRIDGE_PATH_INVALID' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['v1.2.3', 'a..b', '...', '..a', '.env', '215', '100%', 'caf%C3%A9', 'a%20b', 'x%2Fy', 'latest?from=2026-01-01'])(
    'un identificador normal con puntos o codificado sigue sirviendo: %s',
    async (id) => {
      expect(leavesItsRoute(id)).toBe(false);
      expect(await read(`/store/things/run-1/reverts/${id}`)).toEqual({ data: { id: 1 } });
      expect(String(fetch.mock.calls[0][0])).toContain('/store/things/run-1/reverts/');
      fetch.mockClear();
      const out = await as(() => tool('write_endpoint').handler!({ path: `store/things/run-1/reverts/${id}`, method: 'PATCH', body: {} }, {}));
      expect(JSON.parse(out as string)).toMatchObject({ applied: true });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
});
