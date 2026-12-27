import type { Route } from '@angular/router';

import { orgInvoicingRoutes } from './invoicing.routes';

describe('orgInvoicingRoutes (F6-R4)', () => {
  const shell = orgInvoicingRoutes.find((r) => r.path === '') as Route;
  const children = shell.children ?? [];
  const child = (path: string) => children.find((r) => r.path === path);

  it('offers every tab under the invoicing shell', () => {
    expect(children.map((r) => r.path)).toEqual([
      '',
      'invoices',
      'notes',
      'support-documents',
      'received-documents',
      'resolutions',
      'establishments',
      'dian-config/payroll',
      'dian-config',
    ]);
  });

  it('Notas reuses the invoice list in notes mode', async () => {
    const route = child('notes') as Route;
    expect(route.data?.['documentKind']).toBe('notes');
    const cmp = await (route.loadComponent as () => Promise<unknown>)();
    const invoices = await (child('invoices')!.loadComponent as () => Promise<unknown>)();
    expect(cmp).toBe(invoices);
  });

  it('Documentos soporte reuses the invoice list in support mode (D-04, read-only)', async () => {
    const route = child('support-documents') as Route;
    expect(route.data?.['documentKind']).toBe('support');
    const cmp = await (route.loadComponent as () => Promise<unknown>)();
    const invoices = await (child('invoices')!.loadComponent as () => Promise<unknown>)();
    expect(cmp).toBe(invoices);
  });

  it('keeps the activation wizard outside and before the shell', () => {
    const paths = orgInvoicingRoutes.map((r) => r.path);
    expect(paths.indexOf('activation')).toBeLessThan(paths.indexOf(''));
  });
});
