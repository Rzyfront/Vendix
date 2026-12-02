import { readFileSync } from 'fs';
import { join } from 'path';
import { SALE_FLOW_API_PREFIXES, isSaleFlow } from './plan-modules';

/**
 * «Venta blindada» (PR #1080): the paywall never interrupts a sale.
 * Inventory with every stage: docs/access/venta-endpoints.md.
 *
 * QUI-1092: no plan blocks a module any more (the API route map and the
 * plan guard are retired). The plan can still refuse to EMIT; `isSaleFlow`
 * keeps the paywall from opening over a running sale.
 */
const REPO_ROOT = join(__dirname, '../../../../..');
const FRONT = 'apps/frontend/src/app';

/**
 * Every browser call of the sale path that sits under a gated prefix, with the
 * file that makes it and a needle proving the call is still there. A sale
 * endpoint that the plan layer could refuse fails `is never gated`.
 */
const GATED_SALE_CALLS: ReadonlyArray<{
  call: string;
  file: string;
  needle: string;
}> = [
  {
    call: 'POST /api/store/withholding-tax/preview',
    file: `${FRONT}/private/modules/store/withholding-tax/services/withholding-tax.service.ts`,
    needle: '/store/withholding-tax/preview',
  },
  {
    call: 'GET /api/store/invoicing/pos/orders/41/fiscal-status',
    file: `${FRONT}/private/modules/store/pos/services/pos-fiscal.service.ts`,
    needle: '/fiscal-status',
  },
  {
    call: 'POST /api/store/invoicing/pos/orders/41/emit',
    file: `${FRONT}/private/modules/store/pos/services/pos-fiscal.service.ts`,
    needle: '/emit`',
  },
  {
    call: 'GET /api/store/invoicing/dian-config/emission-status',
    file: `${FRONT}/private/modules/store/pos/components/pos-holder-warning.component.ts`,
    needle: 'emission-status',
  },
  {
    call: 'GET /api/store/invoicing/holder-check?customer_id=5',
    file: `${FRONT}/private/modules/store/invoicing/services/invoicing.service.ts`,
    needle: "'holder-check'",
  },
  {
    call: 'GET /api/store/invoicing/dian-config',
    file: `${FRONT}/private/modules/store/pos/components/pos-order-confirmation.component.ts`,
    needle: 'loadDianConfigs',
  },
  {
    call: 'GET /api/store/invoicing/uvt-threshold',
    file: `${FRONT}/private/modules/store/invoicing/services/invoicing.service.ts`,
    needle: "'uvt-threshold'",
  },
  {
    call: 'GET /api/store/invoicing/88/notes',
    file: `${FRONT}/private/modules/store/orders/pages/order-details/order-details-page.component.ts`,
    needle: '/notes',
  },
  {
    call: 'POST /api/store/invoicing/orders/41/emit',
    file: `${FRONT}/private/modules/store/orders/pages/order-details/order-details-page.component.ts`,
    needle: '/emit',
  },
  {
    call: 'GET /api/store/invoicing/88/pdf',
    file: `${FRONT}/private/modules/store/orders/pages/order-details/order-details-page.component.ts`,
    needle: '/pdf',
  },
  {
    call: 'POST /api/store/invoicing/financial-accounts/7/emit',
    file: `${FRONT}/private/modules/store/restaurant-ops/tables/components/split-accounts-panel/split-accounts-panel.component.ts`,
    needle: 'emitFinancialAccount(',
  },
];

const pathOf = (call: string) => call.split(' ')[1];
const methodOf = (call: string) => call.split(' ')[0];

describe('sale flow — contract: every sale call is a sale for the paywall', () => {
  it.each(GATED_SALE_CALLS.map((c) => [c.call, c]))(
    '%s is a sale endpoint',
    (_call, { call }) => {
      expect(isSaleFlow({ apiPath: pathOf(call), method: methodOf(call) })).toBe(true);
    },
  );

  it.each(GATED_SALE_CALLS.map((c) => [c.call, c]))(
    '%s is still called where the inventory says',
    (_call, { file, needle }) => {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8');
      expect({ file, found: source.includes(needle) }).toEqual({ file, found: true });
    },
  );

  it('every sale prefix is itself a sale', () => {
    for (const entry of SALE_FLOW_API_PREFIXES) {
      const [method, path] = entry.includes(' ') ? entry.split(' ') : [undefined, entry];
      const concrete = path.replace(/\$$/, '').replace(/:id/g, '7');
      expect(isSaleFlow({ apiPath: concrete, method })).toBe(true);
    }
  });
});

describe('sale flow — only sale endpoints count as a sale', () => {
  it.each([
    ['/api/store/withholding-tax/concepts'],
    ['/api/store/withholding-tax/calculate'],
    ['/api/store/invoicing'],
    ['/api/store/invoicing/stats'],
    ['/api/store/invoicing/dian-config/5'],
    ['/api/store/invoicing/dian-config/5/test-connection'],
    ['/api/store/invoicing/88/pdf/regenerate'],
    ['/api/store/invoicing/abc/notes'],
    ['/api/store/invoicing/credit-notes'],
    ['/api/store/accounting/journal-entries'],
    // The query never changes the decision (no `?a=://` bypass).
    ['/api/store/accounting/journal-entries?a=://'],
    ['/api/store/accounting/journal-entries?r=https://h/api/store/invoicing/pos'],
    ['/api/store/invoicing/dian-config/5?x=https://h/api/store/invoicing/pos'],
    ['/api/store/invoicing/stats#https://h/api/store/withholding-tax/preview'],
  ])('%s is not a sale', (path) => {
    for (const method of ['GET', 'POST', undefined]) {
      expect(isSaleFlow({ apiPath: path, method })).toBe(false);
    }
  });

  it('the DIAN config list is a sale read (GET) only', () => {
    for (const path of ['/api/store/invoicing/dian-config', '/api/store/invoicing/dian-config/']) {
      expect(isSaleFlow({ apiPath: path, method: 'GET' })).toBe(true);
      expect(isSaleFlow({ apiPath: path, method: 'POST' })).toBe(false);
      expect(isSaleFlow({ apiPath: path })).toBe(false);
    }
  });
});

describe('sale flow — isSaleFlow, the single decision point', () => {
  it.each([
    [{ apiPath: 'https://api.vendix.com/api/store/withholding-tax/preview' }, true],
    [{ apiPath: '/api/store/invoicing/dian-config?x=1', method: 'get' }, true],
    [{ apiPath: '/api/store/invoicing/dian-config', method: 'POST' }, false],
    [{ apiPath: '/api/store/invoicing/dian-config' }, false],
    [{ uiRoute: '/admin/reports?r=https://x/admin/pos' }, false],
    [{ apiPath: 'https://api.vendix.com', uiRoute: null }, false],
    [{ apiPath: '/API/Store/Invoicing/12/Notes/' }, true],
    [{ uiRoute: '/admin/pos' }, true],
    [{ uiRoute: '/admin/pos?tab=cart' }, true],
    [{ uiRoute: '/admin/orders/41' }, true],
    [{ uiRoute: '/checkout' }, true],
    [{ uiRoute: '/admin/orders' }, false],
    [{ uiRoute: '/admin/posx' }, false],
    [{ uiRoute: '/admin/invoicing/invoices' }, false],
    [{ apiPath: '/api/store/invoicing/invoices', uiRoute: '/admin/pos' }, true],
    [{ apiPath: '/api/store/invoicing/invoices', uiRoute: '/admin/accounting' }, false],
    [{}, false],
  ])('%j → %s', (context, expected) => {
    expect(isSaleFlow(context)).toBe(expected);
  });
});
