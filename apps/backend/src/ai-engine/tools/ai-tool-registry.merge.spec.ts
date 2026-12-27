import { RequestContextService } from '@common/context/request-context.service';
import { AIToolRegistry } from './ai-tool-registry';
import { RegisteredTool } from './interfaces/tool.interface';
import {
  collectRegisteredTools,
  collectToolCatalog,
} from './tool-catalog.test-helper';

const registry = () => new AIToolRegistry({} as any, { emit: jest.fn() } as any);
const inContext = <T>(app_type: string, run: () => T): T =>
  RequestContextService.run(
    { is_super_admin: false, is_owner: false, app_type } as any,
    run,
  ) as T;

/** Old name → today's tool, and a call the old one accepted. */
const JOINED: Array<[string, string, Record<string, any>]> = [
  ['get_active_cash_session', 'get_cash_session_status', { detail: true }],
  ['lookup_customer', 'find_customer', { telefono: '3001234567' }],
  ['get_account_ledger', 'get_subsidiary_ledger', { account_code: '1305' }],
  ['trace_journal_entry_origin', 'get_journal_entry', { entry_id: 7 }],
  ['get_fiscal_checklist', 'get_fiscal_overview', {}],
  ['get_fiscal_wizard_pending_items', 'get_fiscal_overview', { limit: 5 }],
  ['get_fiscal_flow_state', 'get_fiscal_overview', { year: 2026, month: 7 }],
  ['get_dian_status', 'get_emit_readiness', {}],
  ['get_exogenous_status', 'list_exogenous_reports', { report_id: 3 }],
  ['explain_capability', 'list_capabilities', { domain: 'x', action: 'registrar' }],
  ['get_dunning_state', 'get_subscription_status', {}],
  ['get_fiscal_scope', 'get_operating_scope', {}],
  ['get_low_stock_alerts', 'get_stock_levels', { location_id: 2 }],
  ['check_stock_availability', 'get_stock_levels', { product_id: 1, quantity: 40 }],
  ['find_product', 'find_products', { query: 'coca cola' }],
];
/** The plain call of each tool that received another one. */
const PLAIN: Record<string, Record<string, any>> = {
  get_cash_session_status: { scope: 'store' },
  find_customer: { query: 'Martínez' },
  get_subsidiary_ledger: { account_code: '1305' },
  get_journal_entry: { entry_id: 7 },
  get_fiscal_overview: {},
  get_emit_readiness: { invoice_id: 9 },
  list_exogenous_reports: { fiscal_year: 2025 },
  list_capabilities: { domain: 'x' },
  get_subscription_status: { detail: true },
  get_operating_scope: {},
  get_stock_levels: { product_id: 1, low_stock_only: true },
  find_products: { items: [{ name: 'Coca-Cola' }] },
};

const all = collectRegisteredTools().map(({ tool }) => tool);
const byName = (name: string) => all.find((tool) => tool.name === name)!;

/** The real catalog, whose handlers only say who ran and with what. */
function catalog(reverse = false) {
  const reg = registry();
  const tools = all.map((tool) =>
    tool.handler
      ? {
          ...tool,
          requiredPermissions: tool.requiredPermissions,
          handler: async (args: any) => JSON.stringify({ ran: tool.name, args }),
        }
      : tool,
  );
  reg.registerMany((reverse ? tools.reverse() : tools) as RegisteredTool[]);
  return reg;
}
const run = async (reg: AIToolRegistry, name: string, args: any) => {
  const held = [
    ...new Set(all.flatMap((tool) => tool.requiredPermissions ?? [])),
  ];
  return JSON.parse(
    await RequestContextService.run(
      { is_super_admin: false, is_owner: true, app_type: 'STORE_ADMIN', permissions: held, store_id: 1, organization_id: 1, user_id: 1 } as any,
      () => reg.executeTool(name, args),
    ),
  );
};

describe('E5 · reads that joined another one', () => {
  it('joins exactly the agreed ones', () => {
    expect(
      all
        .filter((tool) => tool.mergedInto)
        .map((tool) => [tool.name, tool.mergedInto!.tool])
        .sort(),
    ).toEqual(JOINED.map(([old, into]) => [old, into]).sort());
  });

  it.each(JOINED)('%s still does its job, by its name and from %s', async (old, into, args) => {
    for (const reg of [catalog(), catalog(true)]) {
      expect(reg.canonicalName(old)).toBe(into);
      const before = await run(reg, old, args);
      expect(before.ran).toBe(old);
      expect(before.args).toMatchObject(args);
      const call = reg.resolveCall(old, args);
      expect(call.name).toBe(into);
      const now = await run(reg, call.name, call.args);
      expect(now.ran).toBe(old);
      // Resolving twice changes nothing.
      expect(reg.resolveCall(call.name, call.args)).toEqual(call);
      const wire = reg.resolveProviderCall({
        id: 'c1',
        function: { name: old, arguments: JSON.stringify(args) },
      });
      expect(wire.function.name).toBe(into);
      expect(JSON.parse(wire.function.arguments)).toEqual(call.args);
    }
  });

  it.each(Object.entries(PLAIN))('%s keeps answering its own calls', async (name, args) => {
    expect((await run(catalog(), name, args)).ran).toBe(name);
  });

  it('a detail asked by entry_id is not answered with the origin of the number', async () => {
    const both = { entry_id: 7, entry_number: 'AE-1' };
    expect((await run(catalog(), 'get_journal_entry', { ...both, view: 'detail' })).ran).toBe('get_journal_entry');
    expect((await run(catalog(), 'get_journal_entry', { entry_number: 'AE-1' })).ran).toBe('trace_journal_entry_origin');
    expect((await run(catalog(), 'trace_journal_entry_origin', both)).ran).toBe('trace_journal_entry_origin');
  });

  it.each(['find_customer', 'get_journal_entry', 'find_products'])(
    '%s without any data still asks for what it needs',
    async (name) => {
      expect(await run(catalog(), name, {})).toHaveProperty('error');
    },
  );

  it.each(JOINED)('%s: every datum it took is in %s, with the same type', (old, into) => {
    const target = byName(into).parameters.properties;
    for (const [key, schema] of Object.entries<any>(byName(old).parameters.properties)) {
      expect([key, target[key]?.type]).toEqual([key, schema.type]);
      if (schema.enum) expect(target[key].enum).toEqual(schema.enum);
    }
  });

  it('is seen by exactly the same roles as before', () => {
    const permissions = [...new Set(all.flatMap((tool) => tool.requiredPermissions ?? []))];
    const reg = catalog();
    for (const permission of permissions) {
      const offered = inContext('STORE_ADMIN', () =>
        reg.getAvailableDefinitions([permission]).map((d) => d.function.name),
      );
      for (const [old, into] of JOINED) {
        const tool = byName(old);
        const could =
          tool.access === 'public' ||
          tool.requiredPermissions!.every((p) => p === permission);
        expect([permission, old, offered.includes(into)]).toEqual([permission, old, could]);
        expect(offered).not.toContain(old);
      }
    }
  });

  const read = (extra: Partial<RegisteredTool>): RegisteredTool => ({
    name: 'a',
    domain: 'd',
    description: 'x',
    parameters: { type: 'object', properties: {} },
    readOnly: true,
    requiredPermissions: ['store:a:read'],
    handler: async () => '{}',
    ...extra,
  });
  const joined = (extra: Partial<RegisteredTool> = {}) =>
    read({ name: 'b', mergedInto: { tool: 'a', when: () => true }, ...extra });

  it('never joins tools with different permissions, whatever comes first', () => {
    const other = joined({ requiredPermissions: ['store:b:read'] });
    expect(() => registry().registerMany([read({}), other])).toThrow(/same permissions/);
    expect(() => registry().registerMany([other, read({})])).toThrow(/same permissions/);
  });

  it('never joins a write', () => {
    expect(() =>
      registry().register(joined({ readOnly: false, requiresConfirmation: true, preview: jest.fn() as any })),
    ).toThrow(/server read/);
  });
});

describe('E5 · what a store does not need to see', () => {
  const HIDDEN = ['migrate_fiscal_scope', 'get_consolidation_status'];
  const offered = (app: string) =>
    inContext(app, () =>
      catalog()
        .getAvailableDefinitions([...new Set(HIDDEN.flatMap((n) => byName(n).requiredPermissions ?? []))])
        .map((d) => d.function.name),
    );

  it('hides them in a store and keeps them in the organization panel', () => {
    expect(collectToolCatalog().filter(({ tool }) => tool.orgPanelOnly).map(({ tool }) => tool.name).sort()).toEqual([...HIDDEN].sort());
    for (const name of HIDDEN) {
      expect(offered('STORE_ADMIN')).not.toContain(name);
      expect(offered('ORG_ADMIN')).toContain(name);
    }
  });
});
