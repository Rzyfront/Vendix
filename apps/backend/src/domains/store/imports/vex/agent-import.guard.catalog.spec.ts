import { createFsHost, scanBulkEndpointCandidates } from '../../../../../scripts/imports-bulk-endpoints.inventory';
import { domainScopeDecision } from '../../../../common/guards/domain-scope.rule';
import type { AgentImportPassReason } from './agent-import.guard';
import { controllerSources, routesOf, SRC, UNKNOWN, type ControllerSource, type StoreRoute } from './testing/store-routes';

/**
 * u5-12b (§10.3, D7). Como dueño de tienda, quiero que ninguna vía de carga
 * vieja o nueva quede abierta al asistente sin que alguien lo haya decidido.
 *
 * Every route of the store that takes a file, or whose path says `bulk`,
 * `batch`, `import`, `scan` or `excel`, carries `@AgentImportGuard` or is written down
 * here with its reason. A new one fails until someone decides. The routes come
 * from the metadata Nest reads, not from a list.
 */
const LOOKS_LIKE_A_LOAD = /(bulk|batch|import|scan|excel)/;
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Routes of other modules that keep no mark: what they do, and why they are not a load of records. */
const PASS: Record<AgentImportPassReason, Record<string, string>> = {
  reads_only: {
    'POST store/accounts-payable/batch-export': 'genera el archivo de pagos para el banco',
    'POST store/bulk-uploads/check-duplicate': 'dice si el archivo ya se cargó',
    'POST store/customers/bulk-edit/preview': 'vista previa de la edición en lista',
    'POST store/data-collection/templates/ai-draft': 'propone una plantilla de formulario',
    'POST store/dispatch-notes/receipt-scan': 'lee el recibo; no guarda nada',
    'POST store/dispatch-routes/:id/scan/async': 'lee la planilla firmada',
    'POST store/dispatch-routes/:id/scan/match': 'cruza lo leído con las paradas',
    'POST store/expenses/scan': 'lee una factura para llenar un gasto',
    'POST store/invoicing/dian-config/scan-habilitation/async': 'lee la captura de la habilitación',
    'POST store/invoicing/received-documents/scan': 'lee una factura recibida',
    'POST store/invoicing/resolutions/scan/async': 'lee una resolución de numeración',
    'POST store/invoicing/scan-draft/async': 'propone el borrador de una factura',
    'POST store/invoicing/scan-support-document/async': 'propone el documento soporte; no guarda nada',
    'POST store/loyalty/scan': 'lee la tarjeta de un cliente',
    'POST store/orders/bulk/assign-route/preview': 'vista previa',
    'POST store/orders/bulk/cash-session-preview': 'vista previa',
    'POST store/orders/bulk/documents': 'arma los documentos por descargar',
    'POST store/orders/bulk/edit/preview': 'vista previa',
    'POST store/orders/bulk/export': 'arma el Excel de las órdenes elegidas',
    'POST store/orders/bulk/invoice/preview': 'vista previa',
    'POST store/orders/bulk/print': 'arma los documentos por imprimir',
    'POST store/orders/bulk/transition/preview': 'vista previa',
    'POST store/orders/purchase-orders/:id/payments/scan': 'lee el soporte de un pago',
    'POST store/orders/purchase-orders/bulk/check-lines': 'revisa líneas sin guardar',
    'POST store/orders/purchase-orders/scan': 'lee una factura de compra',
    'POST store/orders/purchase-orders/scan/async': 'lee una factura de compra',
    'POST store/orders/purchase-orders/scan/match': 'cruza lo leído con los productos',
    'POST store/orders/purchase-orders/scan/revalidate': 'vuelve a revisar lo leído',
    'POST store/products/bulk-edit/archive/preview': 'vista previa',
    'POST store/products/bulk-edit/preview': 'vista previa',
    'POST store/products/taxes/excel/preview': 'prepara los cambios de impuesto; no guarda nada',
    'POST store/settings/rut-scanner/scan/async': 'lee el RUT',
    'POST store/vexi/voice/chunk': 'audio de la persona',
    'POST store/vexi/voice/confirmations/transcribe': 'audio de la persona',
    'POST store/vexi/voice/transcribe': 'audio de la persona',
  },
  not_bulk_load: {
    'POST store/apps/media': 'una imagen de una app',
    'POST store/brands/upload-logo': 'una imagen',
    'POST store/bulk-uploads': 'anota en el historial una carga ya hecha',
    'POST store/categories/upload-image': 'una imagen',
    'POST store/customers/:customerId/crm/data-sheet/upload': 'un documento de la ficha de un cliente',
    'POST store/customers/bulk-edit': 'edita clientes que ya existen, elegidos en la lista',
    'POST store/customers/crm/conversations/:id/attachments': 'un adjunto de una conversación',
    'POST store/customers/crm/opportunities/:id/attachments': 'un adjunto',
    'POST store/customers/crm/whatsapp-templates/media': 'una imagen de plantilla',
    'POST store/data-collection/templates/import': 'una plantilla de formulario',
    'POST store/dispatch-routes/:id/scan/confirm': 'cierra una ruta con su planilla',
    'POST store/documents/templates/:id/base-pdf': 'el PDF base de una plantilla',
    'POST store/ecommerce/upload-slider-image': 'una imagen',
    'DELETE store/hospitality/channels/ical/imports/:id': 'quita un calendario',
    'POST store/hospitality/channels/ical/imports': 'conecta el calendario de un canal',
    'POST store/hospitality/channels/ical/imports/:id/sync': 'sincroniza un calendario',
    'POST store/hospitality/units/bulk': 'numera habitaciones iguales de un tipo',
    'POST store/invoicing/:id/supplier-attachment': 'un adjunto',
    'POST store/invoicing/dian-config/:id/identity-documents': 'un documento del emisor',
    'POST store/invoicing/dian-config/upload-certificate': 'el certificado digital',
    'POST store/invoicing/received-documents/import/xml': 'registra una factura recibida',
    'POST store/notification-flows/bulk': 'prende o apaga avisos',
    'POST store/orders/:orderId/payments/:paymentId/receipt': 'el soporte de un pago',
    'POST store/orders/:orderId/reported-payments': 'un pago que avisa el cliente, con su soporte',
    'PATCH store/orders/:orderId/reported-payments/:paymentId': 'el soporte de un pago avisado',
    'POST store/orders/bulk/assign-route': 'órdenes que ya existen',
    'POST store/orders/bulk/cash-session-finish': 'órdenes que ya existen',
    'POST store/orders/bulk/cash-session-process': 'una orden que ya existe',
    'POST store/orders/bulk/edit': 'edita órdenes que ya existen, elegidas en la lista',
    'POST store/orders/bulk/invoice': 'factura órdenes que ya existen',
    'POST store/orders/bulk/transition': 'órdenes que ya existen',
    'POST store/orders/purchase-orders/:id/attachments': 'un adjunto',
    'POST store/orders/purchase-orders/scan/confirm': 'crea una orden de compra con su factura',
    'POST store/payment-center/payments/:ref/receipt': 'el soporte de un pago',
    'POST store/templates/print/images': 'una imagen',
    'POST store/products/bulk-edit': 'edita productos que ya existen, elegidos en la lista',
    'POST store/products/bulk-edit/archive': 'archiva productos que ya existen',
    'POST store/products/taxes/changes/:batch_id/revert': 'deshace un cambio de impuestos',
    'POST store/reservations/providers/:id/services/bulk': 'servicios que atiende un profesional',
    'POST store/service-sessions/:id/items/bulk': 'productos de una cuenta abierta',
    'POST store/tables/bulk': 'numera mesas iguales de una zona',
    'POST store/vex/attachments': 'el archivo que la persona sube al chat',
    'POST store/vex/batches/:id/approve': 'la aprobación de la persona; cada paso pasa por su propia ruta',
    'POST store/vex/batches/:id/reject': 'la persona dice que no',
    'POST store/vex/batches/:id/steps/:step_id/undo': 'deshace un paso del lote',
    'POST store/vexi/attachments': 'el archivo que la persona sube al chat',
    'POST store/vexi/voice/confirmations/consent': 'la aprobación por voz de la persona',
    'POST store/withholding-tax/orders/:orderId/certificate': 'un certificado de retención',
    'POST store/workflows/definitions/import': 'un flujo de trabajo',
    'POST store/workflows/instances/:id/files': 'un adjunto',
    'POST store/workflows/records/:id/files': 'un adjunto',
  },
};
const LISTED = new Set(Object.values(PASS).flatMap((routes) => Object.keys(routes)));

/** Files taken through an interceptor of another module, which the metadata of the stand-in does not show. */
const FILE_HANDLERS = new Set(
  scanBulkEndpointCandidates(createFsHost(SRC)).filter((c) => c.reasons.includes('file_upload')).map((c) => c.key),
);

/** Store routes that look like a load. */
const candidates = (routes: StoreRoute[]) =>
  routes.filter(
    (r) => r.path.startsWith('store/') && !READS.has(r.method) && (r.multipart || FILE_HANDLERS.has(r.key) || LOOKS_LIKE_A_LOAD.test(r.path)),
  );
const undecided = (routes: StoreRoute[]) =>
  candidates(routes).filter((r) => !r.meta && !LISTED.has(r.route)).map((r) => r.route);

describe('Catálogo de rutas que cargan datos', () => {
  const sources = controllerSources();
  const all = routesOf(sources);
  const found = candidates(all);
  const marked = (mark: string) => found.filter((r) => r.meta?.mark === mark && !r.path.startsWith('store/imports')).map((r) => r.route).sort();
  const fileOf = (end: string): ControllerSource => sources.find((s) => s.file.endsWith(end))!;

  it('lee los decoradores de verdad: miles de rutas y todas las de la tienda con su dirección resuelta', () => {
    expect(all.length).toBeGreaterThan(3000);
    expect(found.filter((r) => r.multipart).length).toBeGreaterThan(40);
    // A path nobody could read would be a hole in the rule (the logo of a card is a public GET).
    expect(all.filter((r) => r.route.includes(UNKNOWN)).map((r) => r.key.split('#')[1])).toEqual([
      'PassLogoController.logo',
      'McpAuthorizationController.describe', 'McpAuthorizationController.approve', 'McpAuthorizationController.deny',
    ]);
  });

  it('toda ruta con archivo, o que diga bulk, batch, import, scan o excel, lleva marca o está en la lista con su motivo', () => {
    expect(undecided(all)).toEqual([]);
  });

  it('la lista no guarda rutas que ya no existen ni que ya llevan marca', () => {
    const open = new Set(found.filter((r) => !r.meta).map((r) => r.route));
    expect([...LISTED].filter((route) => !open.has(route))).toEqual([]);
    expect(LISTED.size).toBe(Object.values(PASS).reduce((n, routes) => n + Object.keys(routes).length, 0));
  });

  it('las marcas de las vías viejas son las de §10.3', () => {
    expect({ stock: marked('stock'), accounting: marked('accounting'), file: marked('file'), ai_rows: marked('ai_rows') }).toEqual({
      stock: [
        'POST store/inventory/adjustments/batch', 'POST store/inventory/adjustments/batch-complete',
        'POST store/inventory/adjustments/bulk/jobs', 'POST store/inventory/adjustments/bulk/upload',
        'POST store/inventory/adjustments/bulk/upload-session', 'POST store/inventory/serial-numbers/bulk',
      ],
      accounting: ['POST store/accounting/bank-reconciliation/transactions/import'],
      file: [
        'POST store/bulk-uploads/jobs/:id/retry',
        'POST store/customers/ai-import/async', 'POST store/customers/bulk/jobs', 'POST store/customers/bulk/upload',
        'POST store/customers/crm/segments/:id/members/import',
        'POST store/memberships/bulk-scan/async',
        'POST store/payroll/employees/bulk/jobs', 'POST store/payroll/employees/bulk/upload',
        'POST store/payroll/employees/bulk/upload-session', 'POST store/payroll/employees/bulk/upload/file',
        'POST store/products/bulk-images/upload', 'POST store/products/bulk-images/upload-session',
        'POST store/products/bulk/jobs', 'POST store/products/bulk/upload',
        'POST store/products/bulk/upload-session', 'POST store/products/bulk/upload/file',
      ],
      ai_rows: ['POST store/customers/ai-import/commit', 'POST store/memberships/bulk-scan/commit'],
    });
  });

  it('cada `apply` de bulk-import cuenta sus filas, y solo ellos llevan `rows`', () => {
    expect(marked('rows')).toEqual(
      ['customers', 'employees', 'memberships', 'menu-items', 'products', 'recipes', 'service-stations', 'services', 'suppliers']
        .map((entity) => `POST store/bulk-import/${entity}/apply`),
    );
    expect(found.filter((r) => (r.meta?.mark === 'rows') !== r.reservesRows).map((r) => r.route)).toEqual([]);
  });

  it('lo marcado `pass` en una vía de carga solo lee o valida', () => {
    const all = found.filter((r) => r.meta?.mark === 'pass');
    // The Importer changes a tax by its name; this one also leaves a product without tax or out of the IVA.
    expect(all.filter((r) => r.meta?.reason === 'not_bulk_load').map((r) => r.route)).toEqual(['POST store/products/taxes/excel/apply']);
    const pass = all.filter((r) => r.meta?.reason !== 'not_bulk_load');
    expect(pass.map((r) => r.meta?.reason)).toEqual(pass.map(() => 'reads_only'));
    expect(pass.map((r) => r.route).filter((route) => /\/(upload|jobs|apply|commit|batch)/.test(route))).toEqual([]);
    expect(pass.map((r) => r.route)).toEqual(
      expect.arrayContaining(['POST store/inventory/adjustments/bulk/analyze', 'POST store/inventory/adjustments/scan/async']),
    );
  });

  it('las rutas de otras áreas no se alcanzan con la sesión de tienda en que viven los asistentes', () => {
    const store = { app_type: 'STORE_ADMIN' };
    expect(domainScopeDecision(store, '/api/organization/inventory/adjustments/bulk').allowed).toBe(false);
    expect(domainScopeDecision({ app_type: 'ORG_ADMIN' }, '/api/store/vex/stream').allowed).toBe(false);
  });

  describe('falla cuando debe', () => {
    it.each([
      ['customers-bulk.controller.ts', 'jobs', 'POST store/customers/bulk/jobs'],
      ['inventory-adjustments.controller.ts', 'batch', 'POST store/inventory/adjustments/batch'],
      ['customer-ai-import.controller.ts', 'commit', 'POST store/customers/ai-import/commit'],
      ['inventory-serial-numbers.controller.ts', 'bulk', 'POST store/inventory/serial-numbers/bulk'],
    ])('si a %s se le quita la marca de «%s»', (end, path, route) => {
      const source = fileOf(end);
      const text = source.text.replace(new RegExp(`(@Post\\('${path}'\\)\\n)\\s*@AgentImportGuard\\(.*\\)\\n`), '$1');
      expect(text).not.toBe(source.text);
      expect(undecided(routesOf([source]))).toEqual([]);
      expect(undecided(routesOf([{ ...source, text }]))).toEqual([route]);
    });

    it('si alguien agrega una ruta nueva con archivo, o un lote, sin marca', () => {
      const text = `
        import { Controller, Get, Patch, Post, UseInterceptors } from '@nestjs/common';
        import { FileInterceptor } from '@nestjs/platform-express';
        @Controller('store/novedades')
        export class NewController {
          @Post('planilla') @UseInterceptors(FileInterceptor('file')) sheet() {}
          @Patch('batch') many() {}
          @Get('bulk') read() {}
          @Post() one() {}
        }`;
      expect(undecided(routesOf([{ file: 'domains/store/novedades/new.controller.ts', text }]))).toEqual([
        'POST store/novedades/planilla', 'PATCH store/novedades/batch',
      ]);
    });
  });
});
