/**
 * Guardarraíl R7 (Importador Universal, unidad u0-05 · ODD §2.2 C10 · S7, S13).
 *
 * R7 leído con D4: las cargas masivas de hoy siguen vivas y conviven con el
 * importador; las FUTURAS entran solo por él (`domains/store/imports/`).
 * Esta prueba no prohíbe ni toca ningún endpoint viejo: congela la lista.
 *
 * Candidato (definición C10, ver `scripts/imports-bulk-endpoints.inventory.ts`):
 * handler POST/PUT/PATCH que recibe archivos (File/Files/FileFields/
 * AnyFilesInterceptor, directo o envuelto, o `@UploadedFile(s)`) o cuyo body
 * tiene un arreglo sin `@ArrayMaxSize` o con tope > 100.
 *
 * Cada candidato fuera del importador debe estar en UNA de tres listas:
 *  - `BULK_FROZEN`: cargas masivas que existen hoy (inventario §1–§5, los 40
 *    puntos de entrada). Congelada: no se le agregan entradas.
 *  - `TRANSACTIONAL`: el arreglo son las líneas de UN documento (pedido, POS,
 *    asiento, compra, traslado…). No es carga masiva ni lleva guarda D7.
 *  - `NOT_BULK`: no es una carga de datos (un registro con sus atributos, un
 *    logo, un adjunto, un certificado, una validación que no escribe…).
 *
 * Si esta prueba falla por un candidato nuevo:
 *  - si es una carga masiva → no la agregues a `BULK_FROZEN`: hazla como
 *    destino del Importador (`ImportTargetHandler` en `domains/store/imports`);
 *  - si no lo es → agrégala a `TRANSACTIONAL` o `NOT_BULK` con su motivo.
 * Inventario actual: `npx ts-node scripts/imports-bulk-endpoints.inventory.ts`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BulkEndpointCandidate,
  createFsHost,
  createMemoryHost,
  scanBulkEndpointCandidates,
} from '../../../../scripts/imports-bulk-endpoints.inventory';

/**
 * Los 40 puntos de entrada del inventario (§2.1). Los que no producen
 * candidatos dicen por qué; los demás tienen sus rutas en `BULK_FROZEN`.
 */
const INVENTORY_ENTRY_POINTS = {
  A: { title: 'Bulk-import de Vex (handlers dryRun/applyPage)' },
  B: {
    title: 'Jobs durables y bitácora (bulk-uploads)',
    no_candidate: 'Framework: sus rutas viven en cada módulo (D1, D3, D4, D5).',
  },
  C: {
    title: 'Escaneos IA y lector común (ai-scan-jobs / ai-ingest)',
    no_candidate: 'Framework sin ruta propia: lo usan los escáneres E1–E12.',
  },
  D1: { title: 'Productos (plantilla xlsx/csv)' },
  D2: { title: 'Imágenes de productos (ZIP por SKU)' },
  D3: { title: 'Clientes (Excel, job durable)' },
  D4: { title: 'Empleados' },
  D5: { title: 'Ajustes de inventario' },
  D6: {
    title: 'Ajustes de la organización',
    no_candidate: 'JSON con @ArrayMaxSize(100): no supera el umbral.',
  },
  D7: { title: 'Extractos bancarios (OFX/MT940/CSV)' },
  D8: { title: 'Números de serie' },
  D9: {
    title: 'Líneas de pedido de compra (POP)',
    no_candidate:
      'check-lines con @ArrayMaxSize(MAX_BULK_CHECK_LINES) ≤ 100; el Excel se lee en el navegador.',
  },
  D10: {
    title: 'Remisiones: Excel de líneas del asistente',
    no_candidate: 'Sin endpoint de archivo: lectura en el navegador.',
  },
  D11: {
    title: 'Asientos y saldos iniciales (Vex)',
    no_candidate: 'Sin ruta HTTP: herramientas de Vex.',
  },
  D12: {
    title: 'Miembros de segmento CRM (importar, agregar y quitar en lote)',
  },
  E1: { title: 'Escáner IA de clientes' },
  E2: { title: 'Escáner IA de nómina de socios' },
  E3: { title: 'Escáner IA de conteo de inventario' },
  E4: { title: 'Factura de proveedor → OC (escáner IA)' },
  E5: { title: 'Comprobante de pago de OC (escáner IA)' },
  E6: { title: 'Escáner IA de gastos' },
  E7: { title: 'Recepción en remisión (escáner IA)' },
  E8: { title: 'Planilla de ruta (escáner IA)' },
  E9: { title: 'Borrador de factura (escáner IA, varios archivos)' },
  E10: { title: 'Escáner de RUT (tienda y organización)' },
  E11: { title: 'Escáner de habilitación y resolución DIAN' },
  E12: { title: 'Documentos recibidos (XML DIAN / escaneo)' },
  G1: { title: 'Plantilla de recolección: borrador IA desde archivo' },
  G2: {
    title: 'Definición de workflow (JSON)',
    no_candidate: 'Body sin archivo ni arreglo masivo.',
  },
  G3: {
    title: 'iCal (URL periódica)',
    no_candidate: 'Recibe una URL, no un archivo.',
  },
  OM1: {
    title: 'Edición masiva de productos',
    no_candidate: 'Ids acotados por @ArrayMaxSize ≤ 100.',
  },
  OM2: {
    title: 'Edición masiva de clientes',
    no_candidate: 'Ids acotados por @ArrayMaxSize ≤ 100.',
  },
  OM3: {
    title: 'Habitaciones en lote',
    no_candidate: 'DTO con @ArrayMaxSize(100).',
  },
  OM4: {
    title: 'Ítems de sesión de servicio',
    no_candidate: 'DTO con @ArrayMaxSize ≤ 100.',
  },
  OM5: { title: 'Pedidos en lote y facturación por lote' },
  OM6: { title: 'Exportación por lote de CxP' },
  OM7: {
    title: 'Remisiones en lote',
    no_candidate: 'Pantalla del frontend sobre endpoints por registro.',
  },
  OM8: { title: 'Exportación por lote de CxP (organización)' },
  OM9: { title: 'Mesas en lote (por numeración)' },
  OM10: { title: 'Mapeos contables en lote' },
} as const satisfies Record<string, { title: string; no_candidate?: string }>;

type InventoryEntryId = keyof typeof INVENTORY_ENTRY_POINTS;

/**
 * Cargas masivas de hoy, congeladas (D4: siguen activas). El motivo de cada
 * entrada es su fila del inventario. NO SE AGREGAN ENTRADAS: una carga masiva
 * nueva entra por el Importador. Quitar una entrada (endpoint borrado) sí.
 */
const BULK_FROZEN: Record<string, InventoryEntryId> = {
  'domains/organization/accounting/account-mappings/account-mappings.controller.ts#OrgAccountMappingsController.bulkUpsertMappings':
    'OM10',
  'domains/organization/accounts-payable/org-accounts-payable.controller.ts#OrgAccountsPayableController.batchExport':
    'OM8',
  'domains/organization/invoicing/dian-config/dian-config.controller.ts#OrgDianConfigController.scanHabilitationAsync':
    'E11',
  'domains/organization/settings/rut-scanner.controller.ts#RutScannerController.scanRutAsync':
    'E10',
  'domains/received-documents/organization-received-documents.controller.ts#OrganizationReceivedDocumentsController.enqueueScan':
    'E12',
  'domains/received-documents/organization-received-documents.controller.ts#OrganizationReceivedDocumentsController.importXml':
    'E12',
  'domains/received-documents/store-received-documents.controller.ts#StoreReceivedDocumentsController.enqueueScan':
    'E12',
  'domains/received-documents/store-received-documents.controller.ts#StoreReceivedDocumentsController.importXml':
    'E12',
  'domains/store/accounting/account-mappings/account-mapping.controller.ts#AccountMappingController.bulkUpsertMappings':
    'OM10',
  'domains/store/accounting/bank-reconciliation/bank-transactions.controller.ts#BankTransactionsController.importStatement':
    'D7',
  'domains/store/accounting/bank-reconciliation/bank-transactions.controller.ts#BankTransactionsController.previewImport':
    'D7',
  'domains/store/accounts-payable/accounts-payable.controller.ts#AccountsPayableController.batchExport':
    'OM6',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunCustomers':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunEmployees':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunMemberships':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunMenuItems':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunProducts':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunRecipes':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunServices':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.dryRunSuppliers':
    'A',
  'domains/store/bulk-import/bulk-import.controller.ts#BulkImportController.mapColumns':
    'A',
  'domains/store/customers/ai-import/customer-ai-import.controller.ts#CustomerAiImportController.analyze':
    'E1',
  'domains/store/customers/ai-import/customer-ai-import.controller.ts#CustomerAiImportController.commit':
    'E1',
  'domains/store/customers/ai-import/customer-ai-import.controller.ts#CustomerAiImportController.scanAsync':
    'E1',
  'domains/store/customers/crm/segments/crm-segments.controller.ts#CrmSegmentsController.addMembers':
    'D12',
  'domains/store/customers/crm/segments/crm-segments.controller.ts#CrmSegmentsController.importMembers':
    'D12',
  'domains/store/customers/crm/segments/crm-segments.controller.ts#CrmSegmentsController.removeMembers':
    'D12',
  'domains/store/customers/customers-bulk.controller.ts#CustomersBulkController.enqueueUploadJob':
    'D3',
  'domains/store/data-collection/templates.controller.ts#TemplatesController.startAiDraft':
    'G1',
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.receiptScan':
    'E7',
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.confirmRouteSheet':
    'E8',
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.matchRouteSheet':
    'E8',
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.scanRouteSheetAsync':
    'E8',
  'domains/store/expenses/expenses.controller.ts#ExpensesController.scanInvoice':
    'E6',
  'domains/store/inventory/adjustments/inventory-adjustments.controller.ts#InventoryAdjustmentsController.analyzeBulkAdjustments':
    'D5',
  'domains/store/inventory/adjustments/inventory-adjustments.controller.ts#InventoryAdjustmentsController.scanCountAsync':
    'E3',
  'domains/store/inventory/adjustments/inventory-adjustments.controller.ts#InventoryAdjustmentsController.uploadBulkAdjustments':
    'D5',
  'domains/store/inventory/serial-numbers/inventory-serial-numbers.controller.ts#InventorySerialNumbersController.bulkBackfill':
    'D8',
  'domains/store/invoicing/bulk/orders-bulk-invoicing.controller.ts#OrdersBulkInvoicingController.preview':
    'OM5',
  'domains/store/invoicing/dian-config/dian-config.controller.ts#DianConfigController.scanHabilitationAsync':
    'E11',
  'domains/store/invoicing/invoice-draft-scan/invoice-draft-scan.controller.ts#InvoiceDraftScanController.scanDraftAsync':
    'E9',
  'domains/store/invoicing/resolutions/resolutions.controller.ts#ResolutionsController.scanAsync':
    'E11',
  'domains/store/memberships/member-bulk-scanner.controller.ts#MemberBulkScannerController.commit':
    'E2',
  'domains/store/memberships/member-bulk-scanner.controller.ts#MemberBulkScannerController.scanAsync':
    'E2',
  'domains/store/orders/orders-bulk.controller.ts#OrdersBulkController.assignRoute':
    'OM5',
  'domains/store/orders/orders-bulk.controller.ts#OrdersBulkController.previewAssignRoute':
    'OM5',
  'domains/store/orders/orders-bulk.controller.ts#OrdersBulkController.previewTransition':
    'OM5',
  'domains/store/orders/orders-bulk.controller.ts#OrdersBulkController.print':
    'OM5',
  'domains/store/orders/orders-bulk.controller.ts#OrdersBulkController.transition':
    'OM5',
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.confirmScannedInvoice':
    'E4',
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.enqueueInvoiceScan':
    'E4',
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.enqueuePaymentReceiptScan':
    'E5',
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.scanInvoice':
    'E4',
  'domains/store/payroll/employees/employees-bulk.controller.ts#EmployeesBulkController.analyzeEmployees':
    'D4',
  'domains/store/payroll/employees/employees-bulk.controller.ts#EmployeesBulkController.uploadEmployees':
    'D4',
  'domains/store/payroll/employees/employees-bulk.controller.ts#EmployeesBulkController.uploadEmployeesFromFile':
    'D4',
  'domains/store/products/products-bulk-image.controller.ts#ProductsBulkImageController.analyzeImages':
    'D2',
  'domains/store/products/products-bulk-image.controller.ts#ProductsBulkImageController.uploadImages':
    'D2',
  'domains/store/products/products-bulk.controller.ts#ProductsBulkController.analyzeProducts':
    'D1',
  'domains/store/products/products-bulk.controller.ts#ProductsBulkController.uploadProducts':
    'D1',
  'domains/store/products/products-bulk.controller.ts#ProductsBulkController.uploadProductsFromFile':
    'D1',
  'domains/store/settings/rut-scanner.controller.ts#RutScannerController.scanRutAsync':
    'E10',
  'domains/store/tables/tables.controller.ts#TablesController.bulkCreate':
    'OM9',
};

/**
 * Tamaño congelado de `BULK_FROZEN`. La prueba exige el valor EXACTO: si se
 * retira un endpoint viejo, su clave sale de la lista (prueba de obsoletos) y
 * esta constante baja en el mismo PR, para que no quede un cupo libre.
 */
const BULK_FROZEN_MAX_SIZE = 63;

const SALES_DOC =
  'Líneas de un solo pedido, cotización, devolución o separado (ítems de un documento de venta).';
const POS = 'Líneas y promociones de un solo cobro de POS.';
const CART =
  'Líneas de un solo carrito o checkout (cálculo, validación o pedido del cliente).';
const PURCHASE_DOC = 'Líneas, cuotas o abonos de una sola orden de compra.';
const TRANSFER_DOC = 'Líneas de un solo traslado de inventario.';
const DISPATCH_DOC = 'Líneas o seriales de una sola remisión.';
const ACCOUNTING_DOC = 'Líneas de un solo asiento contable o presupuesto.';
const FISCAL_DOC =
  'Líneas de un solo documento fiscal (factura, nota, documento soporte o recibido manual).';
const EXPENSE_DOC = 'Líneas de un solo gasto.';
const BOM_DOC = 'Componentes de una sola receta o fórmula.';
const ROUTE_DOC = 'Paradas o entregas parciales de una sola ruta.';

/**
 * El arreglo son las líneas de UN documento: no es carga masiva ni lleva la
 * guarda D7 de Vex (§2.2 C10).
 */
const TRANSACTIONAL: Record<string, string> = {
  'domains/ecommerce/cart/cart.controller.ts#CartController.getSummary': CART,
  'domains/ecommerce/cart/cart.controller.ts#CartController.syncCart': CART,
  'domains/ecommerce/checkout/checkout.controller.ts#CheckoutController.previewCoupon':
    CART,
  'domains/ecommerce/checkout/checkout.controller.ts#CheckoutController.whatsappCheckout':
    CART,
  'domains/organization/accounting/journal-entries/journal-entries.controller.ts#OrgJournalEntriesController.create':
    ACCOUNTING_DOC,
  'domains/organization/accounting/journal-entries/journal-entries.controller.ts#OrgJournalEntriesController.update':
    ACCOUNTING_DOC,
  'domains/organization/accounting/legacy-records/org-budgets.controller.ts#OrgBudgetsController.updateLines':
    ACCOUNTING_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.complete':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.create':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.createAndComplete':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.dispatch':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.receive':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.recoverLoss':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.resendShortage':
    TRANSFER_DOC,
  'domains/organization/inventory/transfers/org-transfers.controller.ts#OrgTransfersController.resolveShortage':
    TRANSFER_DOC,
  'domains/organization/invoicing/invoicing.controller.ts#OrgInvoicingController.createCreditNote':
    FISCAL_DOC,
  'domains/organization/invoicing/invoicing.controller.ts#OrgInvoicingController.createDebitNote':
    FISCAL_DOC,
  'domains/organization/purchase-orders/org-purchase-orders.controller.ts#OrgPurchaseOrdersController.confirmLineTaxes':
    PURCHASE_DOC,
  'domains/organization/purchase-orders/org-purchase-orders.controller.ts#OrgPurchaseOrdersController.create':
    PURCHASE_DOC,
  'domains/received-documents/organization-received-documents.controller.ts#OrganizationReceivedDocumentsController.createManual':
    FISCAL_DOC,
  'domains/received-documents/organization-received-documents.controller.ts#OrganizationReceivedDocumentsController.updateReview':
    FISCAL_DOC,
  'domains/received-documents/store-received-documents.controller.ts#StoreReceivedDocumentsController.createManual':
    FISCAL_DOC,
  'domains/received-documents/store-received-documents.controller.ts#StoreReceivedDocumentsController.updateReview':
    FISCAL_DOC,
  'domains/store/accounting/budgets/budgets.controller.ts#BudgetsController.updateLines':
    ACCOUNTING_DOC,
  'domains/store/accounting/journal-entries/journal-entries.controller.ts#JournalEntriesController.create':
    ACCOUNTING_DOC,
  'domains/store/accounting/journal-entries/journal-entries.controller.ts#JournalEntriesController.update':
    ACCOUNTING_DOC,
  'domains/store/carrier/carrier-delivery.controller.ts#CarrierDeliveryController.closeRoute':
    ROUTE_DOC,
  'domains/store/carrier/carrier-delivery.controller.ts#CarrierDeliveryController.dispatchRoute':
    ROUTE_DOC,
  'domains/store/carrier/carrier-delivery.controller.ts#CarrierDeliveryController.reorderStops':
    ROUTE_DOC,
  'domains/store/carrier/carrier-delivery.controller.ts#CarrierDeliveryController.settleStop':
    ROUTE_DOC,
  'domains/store/coupons/coupons.controller.ts#CouponsController.validate':
    CART,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.confirm':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.create':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.createFromOrder':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.createPurchaseReceipt':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.createReturn':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.createTransfer':
    DISPATCH_DOC,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.update':
    DISPATCH_DOC,
  'domains/store/dispatch-routes/dispatch-routes.controller.ts#DispatchRoutesController.addStops':
    ROUTE_DOC,
  'domains/store/dispatch-routes/dispatch-routes.controller.ts#DispatchRoutesController.create':
    ROUTE_DOC,
  'domains/store/dispatch-routes/dispatch-routes.controller.ts#DispatchRoutesController.update':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.close':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.dispatch':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.previewQuickClose':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.quickClose':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.reorderStops':
    ROUTE_DOC,
  'domains/store/dispatch-routes/route-flow/route-flow.controller.ts#RouteFlowController.settleStop':
    ROUTE_DOC,
  'domains/store/expenses/expenses.controller.ts#ExpensesController.create':
    EXPENSE_DOC,
  'domains/store/expenses/expenses.controller.ts#ExpensesController.update':
    EXPENSE_DOC,
  'domains/store/invoicing/invoicing.controller.ts#InvoicingController.correctRejected':
    FISCAL_DOC,
  'domains/store/invoicing/invoicing.controller.ts#InvoicingController.createCreditNote':
    FISCAL_DOC,
  'domains/store/invoicing/invoicing.controller.ts#InvoicingController.createDebitNote':
    FISCAL_DOC,
  'domains/store/kitchen-fire/kitchen-fire.controller.ts#KitchenFireController.fire':
    SALES_DOC,
  'domains/store/kitchen-fire/kitchen-fire.controller.ts#KitchenFireController.preview':
    SALES_DOC,
  'domains/store/kitchen-fire/kitchen-fire.controller.ts#KitchenFireController.resend':
    SALES_DOC,
  'domains/store/layaway/layaway.controller.ts#LayawayController.create':
    SALES_DOC,
  'domains/store/layaway/layaway.controller.ts#LayawayController.modifyInstallments':
    SALES_DOC,
  'domains/store/loyalty/sales/loyalty-sales.controller.ts#LoyaltySalesController.preview':
    CART,
  'domains/store/manufacturing/formulas/formulas.controller.ts#FormulasController.create':
    BOM_DOC,
  'domains/store/manufacturing/formulas/formulas.controller.ts#FormulasController.replaceItems':
    BOM_DOC,
  'domains/store/manufacturing/formulas/formulas.controller.ts#FormulasController.update':
    BOM_DOC,
  'domains/store/orders/order-flow/order-flow.controller.ts#OrderFlowController.previewRefund':
    SALES_DOC,
  'domains/store/orders/order-flow/order-flow.controller.ts#OrderFlowController.refundOrder':
    SALES_DOC,
  'domains/store/orders/order-flow/return-decisions.controller.ts#ReturnDecisionsController.decide':
    SALES_DOC,
  'domains/store/orders/order-flow/return-decisions.controller.ts#ReturnDecisionsController.deliver':
    SALES_DOC,
  'domains/store/orders/orders.controller.ts#OrdersController.create':
    SALES_DOC,
  'domains/store/orders/orders.controller.ts#OrdersController.update':
    SALES_DOC,
  'domains/store/orders/orders.controller.ts#OrdersController.updateOrderEditor':
    SALES_DOC,
  'domains/store/orders/orders.controller.ts#OrdersController.updateOrderItems':
    SALES_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.configurePaymentPlan':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.confirmLineTaxes':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.create':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.enqueueReceive':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.getCostPreview':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.registerPayment':
    PURCHASE_DOC,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.update':
    PURCHASE_DOC,
  'domains/store/orders/return-orders/return-orders.controller.ts#ReturnOrdersController.create':
    SALES_DOC,
  'domains/store/orders/return-orders/return-orders.controller.ts#ReturnOrdersController.process':
    SALES_DOC,
  'domains/store/orders/return-orders/return-orders.controller.ts#ReturnOrdersController.update':
    SALES_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.complete':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.create':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.createAndComplete':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.dispatch':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.receive':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.recoverLoss':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.resendShortage':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.resolveShortage':
    TRANSFER_DOC,
  'domains/store/orders/stock-transfers/stock-transfers.controller.ts#StockTransfersController.update':
    TRANSFER_DOC,
  // QUI-1312: una sola orden, con el mismo cuerpo que el POS.
  'domains/store/customers/crm/chat-orders/chat-orders.controller.ts#ChatOrdersController.create':
    POS,
  'domains/store/payments/payments.controller.ts#PaymentsController.processPaymentWithOrder':
    POS,
  'domains/store/payments/payments.controller.ts#PaymentsController.processPosPayment':
    POS,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.checkEligibility':
    CART,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.quoteAutomatic':
    CART,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.validateCode':
    CART,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.validateDiscountCode':
    CART,
  'domains/store/quotations/quotations.controller.ts#QuotationsController.create':
    SALES_DOC,
  'domains/store/quotations/quotations.controller.ts#QuotationsController.update':
    SALES_DOC,
  'domains/store/recipes/recipes.controller.ts#RecipesController.replaceItems':
    BOM_DOC,
  'domains/store/shipping/shipping.controller.ts#ShippingController.calculateAndGetRates':
    CART,
  'domains/store/withholding-tax/withholding-tax.controller.ts#WithholdingTaxController.previewWithholding':
    FISCAL_DOC,
  'domains/superadmin/accounting/journal-entries/journal-entries.controller.ts#JournalEntriesController.create':
    ACCOUNTING_DOC,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.createCreditNote':
    FISCAL_DOC,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.createDebitNote':
    FISCAL_DOC,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.createSalesInvoice':
    FISCAL_DOC,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.createSupportDocument':
    FISCAL_DOC,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.previewSalesInvoice':
    FISCAL_DOC,
  'domains/superadmin/subscriptions/fiscal/subscription-fiscal.controller.ts#SubscriptionFiscalController.createPlatformInvoice':
    FISCAL_DOC,
  'domains/superadmin/invoicing/vendor-support-documents/vendor-support-documents.controller.ts#VendorSupportDocumentsController.previewAdjustment':
    'Valores por ítem de una sola nota de ajuste; no guarda nada.',
  'domains/superadmin/invoicing/vendor-support-documents/vendor-support-documents.controller.ts#VendorSupportDocumentsController.sendAdjustment':
    'Valores por ítem de una sola nota de ajuste a un documento soporte.',
};

const SINGLE_RECORD =
  'Un solo registro con sus listas de atributos (ids, etiquetas, zonas, permisos, orden); no carga filas de datos.';
const MEDIA_OR_ATTACHMENT =
  'Un archivo de medios o un adjunto de un registro (logo, imagen, PDF base, archivo de flujo); no trae filas de datos.';
const PAYMENT_PROOF = 'Comprobante de un solo pago.';
const CREDENTIAL =
  'Certificado o documento de identidad de configuración fiscal.';
const VOICE = 'Audio de voz del agente (transcripción o consentimiento).';
const CHAT_ATTACHMENT =
  'Adjunto del chat del agente; si trae una carga, la copia el importador (u1-03).';
// Criterio de las acciones sobre seleccionados y de los escáneres de un solo
// documento: van en `BULK_FROZEN` solo si el inventario §2 los cuenta entre
// sus 40 puntos de entrada (p. ej. OM5 `orders-bulk`, E9–E11 de tienda y
// organización); los que el inventario no lista (superadmin, notificaciones,
// sync de panel) van en `NOT_BULK`. Pasarlos a `bulk` exige sumar un ID al
// inventario, no solo mover la clave.
const SINGLE_DOC_READER =
  'Lee un solo documento de la plataforma para prellenar un formulario.';
const READ_ONLY = 'Solo valida o consulta; no escribe.';
const SELECTION_ACTION =
  'Acción sobre registros ya existentes elegidos en pantalla; no carga datos.';
const SYSTEM_GENERATED =
  'Genera registros del sistema a partir de tipos elegidos; no carga datos externos.';

/** No es una carga de datos (§2.2 C10: avatar, logo, un adjunto…). */
const NOT_BULK: Record<string, string> = {
  'domains/auth/auth.controller.ts#AuthController.markPanelUiSeen':
    SINGLE_RECORD,
  'domains/auth/auth.controller.ts#AuthController.savePanelHidden':
    SINGLE_RECORD,
  'domains/ecommerce/account/account.controller.ts#AccountController.uploadPaymentReceipt':
    PAYMENT_PROOF,
  'domains/ecommerce/checkout/checkout.controller.ts#CheckoutController.checkout':
    PAYMENT_PROOF,
  'domains/ecommerce/data-collection/ecommerce-data-collection.controller.ts#EcommerceDataCollectionController.saveStep':
    SINGLE_RECORD,
  'domains/ecommerce/data-collection/ecommerce-data-collection.controller.ts#EcommerceDataCollectionController.uploadFile':
    MEDIA_OR_ATTACHMENT,
  'domains/ecommerce/invoice-data/ecommerce-invoice-data.controller.ts#EcommerceInvoiceDataController.uploadGuestPaymentReceipt':
    PAYMENT_PROOF,
  'domains/ecommerce/payment-requests/payment-requests-public.controller.ts#PaymentRequestsPublicController.transfer':
    PAYMENT_PROOF,
  'domains/fiscal-operations/organization-fiscal.controller.ts#OrganizationFiscalController.generateObligations':
    SYSTEM_GENERATED,
  'domains/fiscal-operations/store-fiscal.controller.ts#StoreFiscalController.generateObligations':
    SYSTEM_GENERATED,
  'domains/organization/api-partner/fiscal/api-partner-dian.controller.ts#ApiPartnerDianController.uploadCertificate':
    CREDENTIAL,
  'domains/organization/api-partner/fiscal/api-partner-resolutions.controller.ts#ApiPartnerResolutionsController.create':
    SINGLE_RECORD,
  'domains/organization/api-partner/fiscal/api-partner-resolutions.controller.ts#ApiPartnerResolutionsController.update':
    SINGLE_RECORD,
  'domains/organization/domains/domains.controller.ts#DomainsController.verifyDomain':
    READ_ONLY,
  'domains/organization/exogenous/org-exogenous-config.controller.ts#OrgExogenousConfigController.updateConcept':
    SINGLE_RECORD,
  'domains/organization/invoicing/dian-config/dian-config.controller.ts#OrgDianConfigController.uploadCertificate':
    CREDENTIAL,
  'domains/organization/invoicing/invoice-resolutions/invoice-resolutions.controller.ts#OrgInvoiceResolutionsController.create':
    SINGLE_RECORD,
  'domains/organization/invoicing/invoice-resolutions/invoice-resolutions.controller.ts#OrgInvoiceResolutionsController.update':
    SINGLE_RECORD,
  'domains/organization/onboarding/onboarding-wizard.controller.ts#OnboardingWizardController.setupStore':
    SINGLE_RECORD,
  'domains/organization/payment-policies/payment-policies.controller.ts#PaymentPoliciesController.update':
    SINGLE_RECORD,
  'domains/organization/roles/roles.controller.ts#RolesController.assignPermissions':
    SINGLE_RECORD,
  'domains/organization/settings/fiscal-status.controller.ts#FiscalStatusController.deactivate':
    SINGLE_RECORD,
  'domains/organization/settings/fiscal-status.controller.ts#FiscalStatusController.finalize':
    SINGLE_RECORD,
  'domains/organization/settings/fiscal-status.controller.ts#FiscalStatusController.startWizard':
    SINGLE_RECORD,
  'domains/organization/settings/settings.controller.ts#SettingsController.updateFiscalData':
    SINGLE_RECORD,
  'domains/organization/stores/stores.controller.ts#StoresController.create':
    SINGLE_RECORD,
  'domains/organization/stores/stores.controller.ts#StoresController.update':
    SINGLE_RECORD,
  'domains/organization/users/users.controller.ts#UsersController.updateConfiguration':
    SINGLE_RECORD,
  'domains/store/attendance/attendance.controller.ts#AttendanceController.saveSettings':
    SINGLE_RECORD,
  'domains/store/accounting/bank-reconciliation/bank-accounts.controller.ts#BankAccountsController.create':
    SINGLE_RECORD,
  'domains/store/accounting/bank-reconciliation/bank-accounts.controller.ts#BankAccountsController.update':
    SINGLE_RECORD,
  'domains/store/accounting/bank-reconciliation/reconciliation.controller.ts#ReconciliationController.groupMatch':
    SELECTION_ACTION,
  'domains/store/accounting/bank-reconciliation/reconciliation.controller.ts#ReconciliationController.discardAdjustment':
    SELECTION_ACTION,
  'domains/store/ai-chat/ai-chat.controller.ts#AIChatController.createStreamIntent':
    SINGLE_RECORD,
  'domains/store/apps/media/app-media.controller.ts#AppMediaController.upload':
    MEDIA_OR_ATTACHMENT,
  'domains/store/brands/brands.controller.ts#BrandsController.uploadLogo':
    MEDIA_OR_ATTACHMENT,
  'domains/store/categories/categories.controller.ts#CategoriesController.uploadImage':
    MEDIA_OR_ATTACHMENT,
  'domains/store/consultations/consultations.controller.ts#ConsultationsController.saveNotes':
    SINGLE_RECORD,
  'domains/store/consultations/consultations.controller.ts#ConsultationsController.saveResponses':
    SINGLE_RECORD,
  'domains/store/coupons/coupons.controller.ts#CouponsController.create':
    SINGLE_RECORD,
  'domains/store/coupons/coupons.controller.ts#CouponsController.update':
    SINGLE_RECORD,
  'domains/store/customers/crm/data-sheet/customer-data-sheet.controller.ts#CustomerDataSheetController.saveValues':
    SINGLE_RECORD,
  'domains/store/customers/crm/conversations/crm-conversations.controller.ts#CrmConversationsController.send':
    SINGLE_RECORD,
  'domains/store/customers/crm/conversations/crm-conversations.controller.ts#CrmConversationsController.uploadAttachment':
    MEDIA_OR_ATTACHMENT,
  'domains/store/customers/crm/data-sheet/customer-data-sheet.controller.ts#CustomerDataSheetController.upload':
    MEDIA_OR_ATTACHMENT,
  'domains/store/customers/crm/pipeline/crm-pipeline.controller.ts#CrmPipelineController.uploadAttachment':
    MEDIA_OR_ATTACHMENT,
  'domains/store/customers/crm/templates/whatsapp-templates.controller.ts#WhatsappTemplatesController.create':
    SINGLE_RECORD,
  'domains/store/customers/crm/templates/whatsapp-templates.controller.ts#WhatsappTemplatesController.update':
    SINGLE_RECORD,
  'domains/store/customers/crm/templates/whatsapp-templates.controller.ts#WhatsappTemplatesController.uploadMedia':
    MEDIA_OR_ATTACHMENT,
  'domains/store/data-collection/templates.controller.ts#TemplatesController.assignProducts':
    SINGLE_RECORD,
  'domains/store/data-collection/templates.controller.ts#TemplatesController.create':
    SINGLE_RECORD,
  'domains/store/data-collection/templates.controller.ts#TemplatesController.update':
    SINGLE_RECORD,
  'domains/store/dispatch-notes/dispatch-notes.controller.ts#DispatchNotesController.validateFromOrdersBatch':
    READ_ONLY,
  'domains/store/documents/templates/document-templates.controller.ts#DocumentTemplatesController.uploadBasePdf':
    MEDIA_OR_ATTACHMENT,
  'domains/store/ecommerce/ecommerce.controller.ts#EcommerceController.uploadSliderImage':
    MEDIA_OR_ATTACHMENT,
  'domains/store/exogenous/config/exogenous-config.controller.ts#ExogenousConfigController.updateConcept':
    SINGLE_RECORD,
  'domains/store/hospitality/compliance/sire/sire.controller.ts#LodgingSireController.markReported':
    SELECTION_ACTION,
  'domains/store/hospitality/compliance/tra/tra.controller.ts#LodgingTraController.markReported':
    SELECTION_ACTION,
  'domains/store/hospitality/compliance/tra/tra.controller.ts#LodgingTraController.retry':
    SELECTION_ACTION,
  'domains/store/hospitality/rates/rate-plans.controller.ts#LodgingRatePlansController.create':
    SINGLE_RECORD,
  'domains/store/hospitality/rates/rate-plans.controller.ts#LodgingRatePlansController.update':
    SINGLE_RECORD,
  'domains/store/hospitality/unit-types/unit-types.controller.ts#UnitTypesController.create':
    SINGLE_RECORD,
  'domains/store/hospitality/unit-types/unit-types.controller.ts#UnitTypesController.update':
    SINGLE_RECORD,
  'domains/store/integrations/api-keys/organization-store-api-keys.controller.ts#OrganizationStoreApiKeysController.create':
    SINGLE_RECORD,
  'domains/store/integrations/api-keys/store-api-keys.controller.ts#StoreApiKeysController.create':
    SINGLE_RECORD,
  'domains/store/inventory/inventory.controller.ts#InventoryController.validateMultipleConsolidatedStock':
    READ_ONLY,
  'domains/store/invoicing/dian-config/dian-config.controller.ts#DianConfigController.uploadCertificate':
    CREDENTIAL,
  'domains/store/invoicing/dian-config/dian-config.controller.ts#DianConfigController.uploadIdentityDocument':
    CREDENTIAL,
  'domains/store/invoicing/dian-config/dian-config.controller.ts#SuperAdminCertificatesPendingController.uploadIssuedCertificate':
    CREDENTIAL,
  'domains/store/invoicing/invoicing.controller.ts#InvoicingController.uploadSupplierAttachment':
    MEDIA_OR_ATTACHMENT,
  'domains/store/invoicing/resolutions/resolutions.controller.ts#ResolutionsController.create':
    SINGLE_RECORD,
  'domains/store/invoicing/resolutions/resolutions.controller.ts#ResolutionsController.update':
    SINGLE_RECORD,
  'domains/store/loyalty/loyalty.controller.ts#LoyaltyController.create':
    SINGLE_RECORD,
  'domains/store/loyalty/loyalty.controller.ts#LoyaltyController.estimate':
    READ_ONLY,
  'domains/store/loyalty/loyalty.controller.ts#LoyaltyController.share':
    SINGLE_RECORD,
  'domains/store/loyalty/loyalty.controller.ts#LoyaltyController.update':
    SINGLE_RECORD,
  'domains/store/manufacturing/plants/manufacturing-plants.controller.ts#ManufacturingPlantsController.create':
    SINGLE_RECORD,
  'domains/store/manufacturing/plants/manufacturing-plants.controller.ts#ManufacturingPlantsController.update':
    SINGLE_RECORD,
  'domains/store/membership-plans/membership-plans.controller.ts#MembershipPlansController.create':
    SINGLE_RECORD,
  'domains/store/membership-plans/membership-plans.controller.ts#MembershipPlansController.update':
    SINGLE_RECORD,
  'domains/store/menus/menu-sections.controller.ts#MenuSectionsController.sort':
    SINGLE_RECORD,
  'domains/store/menus/menu-sections.controller.ts#MenuSectionsController.sortItems':
    SINGLE_RECORD,
  'domains/store/metadata/metadata-values.controller.ts#MetadataValuesController.setValues':
    SINGLE_RECORD,
  'domains/store/notifications/flows/notification-flows.controller.ts#NotificationFlowsController.bulk':
    SELECTION_ACTION,
  'domains/store/orders/purchase-orders/purchase-orders.controller.ts#PurchaseOrdersController.addAttachment':
    MEDIA_OR_ATTACHMENT,
  'domains/ecommerce/tables/ecommerce-tables.controller.ts#EcommerceTablesController.uploadReceipt':
    PAYMENT_PROOF,
  'domains/ecommerce/tables/ecommerce-tables.controller.ts#EcommerceTablesController.correctPayment':
    PAYMENT_PROOF,
  'domains/ecommerce/tables/ecommerce-tables.controller.ts#EcommerceTablesController.pay':
    PAYMENT_PROOF,
  'domains/store/reported-payments/reported-payments.controller.ts#ReportedPaymentsController.correct':
    PAYMENT_PROOF,
  'domains/store/reported-payments/reported-payments.controller.ts#ReportedPaymentsController.report':
    PAYMENT_PROOF,
  'domains/store/payment-validation/controllers/payment-notice-sources.controller.ts#PaymentNoticeSourcesController.update':
    SINGLE_RECORD,
  'domains/store/payment-validation/controllers/payment-receipt-upload.controller.ts#PaymentReceiptUploadController.uploadFromOrder':
    PAYMENT_PROOF,
  'domains/store/payment-validation/controllers/payment-receipt-upload.controller.ts#PaymentReceiptUploadController.uploadFromPaymentCenter':
    PAYMENT_PROOF,
  'domains/store/payments/controllers/organization-payment-policies.controller.ts#OrganizationPaymentPoliciesController.create':
    SINGLE_RECORD,
  'domains/store/payments/controllers/organization-payment-policies.controller.ts#OrganizationPaymentPoliciesController.update':
    SINGLE_RECORD,
  'domains/store/payments/controllers/store-payment-methods.controller.ts#StorePaymentMethodsController.reorder':
    SINGLE_RECORD,
  'domains/store/orders/orders-bulk-edit.controller.ts#OrdersBulkEditController.documents':
    READ_ONLY,
  'domains/store/orders/orders-bulk-edit.controller.ts#OrdersBulkEditController.edit':
    SELECTION_ACTION,
  'domains/store/orders/orders-bulk-edit.controller.ts#OrdersBulkEditController.export':
    READ_ONLY,
  'domains/store/orders/orders-bulk-edit.controller.ts#OrdersBulkEditController.previewEdit':
    READ_ONLY,
  'domains/store/payments/controllers/system-payment-methods.controller.ts#SystemPaymentMethodsController.create':
    SINGLE_RECORD,
  'domains/store/payments/controllers/system-payment-methods.controller.ts#SystemPaymentMethodsController.update':
    SINGLE_RECORD,
  'domains/store/print-formats/controllers/print-images.controller.ts#PrintImagesController.upload':
    MEDIA_OR_ATTACHMENT,
  'domains/store/product-options/product-options.controller.ts#ProductOptionsController.create':
    SINGLE_RECORD,
  'domains/store/product-options/product-options.controller.ts#ProductOptionsController.replace':
    SINGLE_RECORD,
  // QUI-1209: el archivo solo se compara y no se guarda; se aplica después, con
  // aprobación y de a 100. Corrige UN campo de productos que ya existen y Rafael
  // pidió esta vía. El importador aún no carga (llega en O5): al llegar, decidir
  // si pasa a ser destino suyo.
  'domains/store/products/tax-review/product-taxes.controller.ts#ProductTaxesController.previewExcel':
    READ_ONLY,
  'domains/store/products/products.controller.ts#ProductsController.create':
    SINGLE_RECORD,
  'domains/store/products/products.controller.ts#ProductsController.update':
    SINGLE_RECORD,
  'domains/store/products/products.controller.ts#ProductsController.updateProductPromotions':
    SINGLE_RECORD,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.create':
    SINGLE_RECORD,
  'domains/store/promotions/promotions.controller.ts#PromotionsController.update':
    SINGLE_RECORD,
  'domains/store/reservations/providers/providers.controller.ts#ProvidersController.setStations':
    SINGLE_RECORD,
  'domains/store/reservations/providers/providers.controller.ts#ProvidersController.upsertSchedule':
    SINGLE_RECORD,
  'domains/store/reservations/service-plans/service-plans.controller.ts#ServicePlansController.reorderActivities':
    SINGLE_RECORD,
  'domains/store/roles/store-roles.controller.ts#StoreRolesController.assignPermissions':
    SINGLE_RECORD,
  'domains/store/service-stations/service-stations.controller.ts#ServiceStationsController.setProductStations':
    SINGLE_RECORD,
  'domains/store/service-stations/service-stations.controller.ts#ServiceStationsController.setProviders':
    SINGLE_RECORD,
  'domains/store/service-stations/service-stations.controller.ts#ServiceStationsController.setServices':
    SINGLE_RECORD,
  'domains/store/settings/fiscal-status.controller.ts#FiscalStatusController.finalize':
    SINGLE_RECORD,
  'domains/store/settings/fiscal-status.controller.ts#FiscalStatusController.startWizard':
    SINGLE_RECORD,
  'domains/store/settings/settings.controller.ts#SettingsController.updateFiscalData':
    SINGLE_RECORD,
  'domains/store/shipping/controllers/store-shipping-methods.controller.ts#StoreShippingMethodsController.reorder':
    SINGLE_RECORD,
  'domains/store/shipping/controllers/store-shipping-zones.controller.ts#StoreShippingZonesController.createZone':
    SINGLE_RECORD,
  'domains/store/shipping/controllers/store-shipping-zones.controller.ts#StoreShippingZonesController.updateZone':
    SINGLE_RECORD,
  'domains/store/shipping/shipping.controller.ts#ShippingController.createZone':
    SINGLE_RECORD,
  'domains/store/shipping/shipping.controller.ts#ShippingController.updateZone':
    SINGLE_RECORD,
  'domains/store/store-users/store-users.controller.ts#StoreUsersController.managementSetAppType':
    SINGLE_RECORD,
  'domains/store/store-users/store-users.controller.ts#StoreUsersController.managementUpdateRoles':
    SINGLE_RECORD,
  'domains/store/stores/stores.controller.ts#StoresController.create':
    SINGLE_RECORD,
  'domains/store/stores/stores.controller.ts#StoresController.update':
    SINGLE_RECORD,
  'domains/store/tables/tables.controller.ts#TablesController.create':
    SINGLE_RECORD,
  'domains/store/tables/tables.controller.ts#TablesController.reorder':
    SINGLE_RECORD,
  'domains/store/tables/tables.controller.ts#TablesController.update':
    SINGLE_RECORD,
  'domains/store/tables/tables.controller.ts#TablesController.updatePositions':
    SELECTION_ACTION,
  'domains/store/templates/variables/template-variables.controller.ts#TemplateVariablesController.validate':
    READ_ONLY,
  'domains/store/vendix-print/vendix-print.controller.ts#VendixPrintController.updateAgent':
    SINGLE_RECORD,
  'domains/store/vex/vex.controller.ts#VexController.blockInteraction':
    SINGLE_RECORD,
  'domains/store/vex/vex.controller.ts#VexController.uploadAttachment':
    CHAT_ATTACHMENT,
  'domains/store/vexi/vexi-voice.controller.ts#VexiVoiceController.appendChunk':
    VOICE,
  'domains/store/vexi/vexi-voice.controller.ts#VexiVoiceController.transcribe':
    VOICE,
  'domains/store/vexi/vexi.controller.ts#VexiController.consentVoiceProposal':
    VOICE,
  'domains/store/vexi/vexi.controller.ts#VexiController.transcribeAgentVoice':
    VOICE,
  'domains/store/vexi/vexi.controller.ts#VexiController.uploadAttachment':
    CHAT_ATTACHMENT,
  'domains/store/withholding-tax/withholding-received-certificates.controller.ts#WithholdingReceivedCertificatesController.upload':
    MEDIA_OR_ATTACHMENT,
  'domains/store/workflows/definitions/workflow-definitions.controller.ts#WorkflowDefinitionsController.setPriority':
    SINGLE_RECORD,
  'domains/store/workflows/instances/workflow-instances.controller.ts#WorkflowInstancesController.uploadFile':
    MEDIA_OR_ATTACHMENT,
  'domains/store/workflows/records/workflow-records.controller.ts#WorkflowRecordsController.uploadFile':
    MEDIA_OR_ATTACHMENT,
  'domains/store/workflows/webhooks/workflow-webhooks.controller.ts#WorkflowWebhooksController.create':
    SINGLE_RECORD,
  'domains/store/workflows/webhooks/workflow-webhooks.controller.ts#WorkflowWebhooksController.update':
    SINGLE_RECORD,
  'domains/superadmin/ai-engine/agent-runtime.controller.ts#AgentRuntimeController.updateSheet':
    SINGLE_RECORD,
  'domains/superadmin/ai-engine/ai-agents.controller.ts#AIAgentsController.create':
    SINGLE_RECORD,
  'domains/superadmin/ai-engine/ai-agents.controller.ts#AIAgentsController.update':
    SINGLE_RECORD,
  'domains/superadmin/fiscal-operations/superadmin-fiscal-operations.controller.ts#SuperadminFiscalOperationsController.generateObligations':
    SYSTEM_GENERATED,
  'domains/superadmin/fiscal-operations/superadmin-fiscal-operations.controller.ts#SuperadminFiscalOperationsController.scanRutAsync':
    SINGLE_DOC_READER,
  'domains/superadmin/fiscal-operations/superadmin-fiscal-operations.controller.ts#SuperadminFiscalOperationsController.updateFiscalData':
    SINGLE_RECORD,
  'domains/superadmin/help-center/help-center-admin.controller.ts#HelpCenterAdminController.createArticle':
    SINGLE_RECORD,
  'domains/superadmin/help-center/help-center-admin.controller.ts#HelpCenterAdminController.updateArticle':
    SINGLE_RECORD,
  'domains/superadmin/help-center/help-center-admin.controller.ts#HelpCenterAdminController.uploadImage':
    MEDIA_OR_ATTACHMENT,
  'domains/store/invoicing/support-document-scan/support-document-scan.controller.ts#SupportDocumentScanController.scanAsync':
    'Lee el soporte de una sola compra para prellenar el documento soporte; no crea nada.',
  'domains/superadmin/invoicing/vendor-support-documents/vendor-support-documents.controller.ts#VendorSupportDocumentsController.scanAsync':
    SINGLE_DOC_READER,
  'domains/superadmin/invoicing/vendor-support-documents/vendor-support-documents.controller.ts#VendorSupportDocumentsController.uploadPdf':
    MEDIA_OR_ATTACHMENT,
  'domains/superadmin/learning-routes/ai/learning-routes-ai.controller.ts#LearningRoutesAiController.propose':
    SINGLE_RECORD,
  'domains/superadmin/learning-routes/ai/learning-routes-ai.controller.ts#LearningRoutesAiController.requestMedia':
    SELECTION_ACTION,
  'domains/superadmin/learning-routes/learning-routes-admin.controller.ts#LearningRoutesAdminController.saveDraft':
    SINGLE_RECORD,
  'domains/superadmin/learning-routes/learning-routes-admin.controller.ts#LearningRoutesAdminController.uploadImage':
    MEDIA_OR_ATTACHMENT,
  'domains/superadmin/notification-sounds/notification-sounds.controller.ts#NotificationSoundsController.create':
    MEDIA_OR_ATTACHMENT,
  'domains/superadmin/official-fiscal/reference-documents.controller.ts#ReferenceDocumentsController.create':
    MEDIA_OR_ATTACHMENT,
  'domains/superadmin/organizations/organizations.controller.ts#OrganizationsController.create':
    SINGLE_RECORD,
  'domains/superadmin/organizations/organizations.controller.ts#OrganizationsController.update':
    SINGLE_RECORD,
  'domains/superadmin/payment-methods/controllers/payment-methods.controller.ts#PaymentMethodsController.create':
    SINGLE_RECORD,
  'domains/superadmin/payment-methods/controllers/payment-methods.controller.ts#PaymentMethodsController.update':
    SINGLE_RECORD,
  'domains/superadmin/roles/roles.controller.ts#RolesController.assignPermissions':
    SINGLE_RECORD,
  'domains/superadmin/shipping/controllers/shipping.controller.ts#ShippingController.createZone':
    SINGLE_RECORD,
  'domains/superadmin/shipping/controllers/shipping.controller.ts#ShippingController.updateZone':
    SINGLE_RECORD,
  'domains/superadmin/stores/stores.controller.ts#StoresController.create':
    SINGLE_RECORD,
  'domains/superadmin/stores/stores.controller.ts#StoresController.update':
    SINGLE_RECORD,
  'domains/superadmin/subscriptions/controllers/plans.controller.ts#PlansController.create':
    SINGLE_RECORD,
  'domains/superadmin/subscriptions/controllers/plans.controller.ts#PlansController.update':
    SINGLE_RECORD,
  'domains/superadmin/subscriptions/fiscal/platform-invoicing.controller.ts#PlatformInvoicingController.scanSalesInvoiceDraftAsync':
    SINGLE_DOC_READER,
  'domains/superadmin/subscriptions/fiscal/subscription-fiscal.controller.ts#SubscriptionFiscalController.scanResolutionAsync':
    SINGLE_DOC_READER,
  'domains/superadmin/subscriptions/fiscal/platform-payroll-dian.controller.ts#PlatformPayrollDianController.uploadCertificate':
    CREDENTIAL,
  'domains/superadmin/subscriptions/fiscal/subscription-fiscal.controller.ts#SubscriptionFiscalController.uploadCertificate':
    CREDENTIAL,
  'domains/superadmin/tenant-config/tenant-dian-config.controller.ts#TenantDianConfigController.uploadCertificate':
    CREDENTIAL,
  'domains/superadmin/tenant-config/tenant-resolutions.controller.ts#TenantResolutionsController.create':
    SINGLE_RECORD,
  'domains/superadmin/tenant-config/tenant-resolutions.controller.ts#TenantResolutionsController.update':
    SINGLE_RECORD,
  'domains/superadmin/tenant-config/tenant-settings.controller.ts#TenantSettingsController.updateFiscalData':
    SINGLE_RECORD,
  'domains/superadmin/users/users.controller.ts#UsersController.syncPanelUI':
    SELECTION_ACTION,
  'domains/superadmin/video-library/video-library-admin.controller.ts#VideoLibraryAdminController.createVideo':
    SINGLE_RECORD,
  'domains/superadmin/video-library/video-library-admin.controller.ts#VideoLibraryAdminController.updateVideo':
    SINGLE_RECORD,
  'domains/superadmin/video-library/video-library-admin.controller.ts#VideoLibraryAdminController.uploadThumbnail':
    MEDIA_OR_ATTACHMENT,
  'domains/support/comments/comments.controller.ts#CommentsController.create':
    SINGLE_RECORD,
  'domains/support/tickets/tickets.controller.ts#TicketsController.create':
    SINGLE_RECORD,
  'domains/support/tickets/tickets.controller.ts#TicketsController.update':
    SINGLE_RECORD,
  // Convierte una sola foto para verla; no guarda nada.
  'upload/upload.controller.ts#UploadController.getImagePreview':
    MEDIA_OR_ATTACHMENT,
  'upload/upload.controller.ts#UploadController.uploadFile':
    MEDIA_OR_ATTACHMENT,
  'domains/video-library/learning-routes/learning-routes.controller.ts#LearningRoutesController.answerExam':
    SINGLE_RECORD,
};

// ---------------------------------------------------------------------------

interface GuardLists {
  bulk: Record<string, unknown>;
  transactional: Record<string, unknown>;
  not_bulk: Record<string, unknown>;
}

const REAL_LISTS: GuardLists = {
  bulk: BULK_FROZEN,
  transactional: TRANSACTIONAL,
  not_bulk: NOT_BULK,
};

/** Cruza los candidatos con las listas y devuelve lo que rompe el guardarraíl. */
function evaluateGuard(candidates: BulkEndpointCandidate[], lists: GuardLists) {
  const listed = new Map<string, string[]>();
  for (const [name, entries] of Object.entries(lists)) {
    for (const key of Object.keys(entries)) {
      listed.set(key, [...(listed.get(key) ?? []), name]);
    }
  }
  const candidateKeys = new Set(candidates.map((c) => c.key));
  return {
    unclassified: candidates
      .filter((c) => !c.gateway && !listed.has(c.key))
      .map(
        (c) =>
          `${c.method} ${c.route} (${c.key}:${c.line}) [${c.reasons.join('+')}]`,
      ),
    duplicated: [...listed]
      .filter(([, names]) => names.length > 1)
      .map(([key, names]) => `${key} → ${names.join(', ')}`),
    stale: [...listed.keys()].filter((key) => !candidateKeys.has(key)),
    gateway_listed: candidates
      .filter((c) => c.gateway && listed.has(c.key))
      .map((c) => c.key),
  };
}

const SRC_ROOT = path.resolve(__dirname, '../../..');

describe('Guardarraíl R7 · lista congelada de cargas masivas (u0-05)', () => {
  let candidates: BulkEndpointCandidate[];

  beforeAll(() => {
    candidates = scanBulkEndpointCandidates(createFsHost(SRC_ROOT));
  });

  it('el inventario tiene los 40 puntos de entrada y cada entrada de las listas lleva motivo', () => {
    expect(Object.keys(INVENTORY_ENTRY_POINTS)).toHaveLength(40);
    for (const reason of [
      ...Object.values(TRANSACTIONAL),
      ...Object.values(NOT_BULK),
    ]) {
      expect(reason.trim().length).toBeGreaterThan(10);
    }
    for (const id of Object.values(BULK_FROZEN)) {
      expect(INVENTORY_ENTRY_POINTS[id]).toBeDefined();
    }
  });

  it('BULK_FROZEN no crece y cubre exactamente los puntos de entrada que tienen ruta candidata', () => {
    expect(Object.keys(BULK_FROZEN)).toHaveLength(BULK_FROZEN_MAX_SIZE);
    const used = new Set(Object.values(BULK_FROZEN));
    for (const [id, entry] of Object.entries(INVENTORY_ENTRY_POINTS)) {
      const hasRoutes = used.has(id as InventoryEntryId);
      // Un punto sin rutas candidatas debe explicar por qué; uno con rutas, no.
      expect({ id, hasRoutes }).toEqual({
        id,
        hasRoutes: !('no_candidate' in entry),
      });
    }
  });

  it('los puntos de entrada actuales pasan: todo candidato del código está en una sola lista', () => {
    expect(candidates.length).toBeGreaterThan(0);
    const result = evaluateGuard(candidates, REAL_LISTS);
    // Si falla: carga masiva nueva → Importador (domains/store/imports);
    // si no es carga masiva → TRANSACTIONAL o NOT_BULK con su motivo.
    expect(result.unclassified).toEqual([]);
    expect(result.duplicated).toEqual([]);
    expect(result.gateway_listed).toEqual([]);
  });

  it('no quedan entradas obsoletas (cada entrada de las listas sigue siendo candidata)', () => {
    expect(evaluateGuard(candidates, REAL_LISTS).stale).toEqual([]);
  });

  it('las rutas congeladas incluyen las cargas por archivo del inventario §2', () => {
    const frozen = (id: InventoryEntryId) =>
      Object.entries(BULK_FROZEN)
        .filter(([, v]) => v === id)
        .map(([k]) => k);
    expect(frozen('D1')).toContain(
      'domains/store/products/products-bulk.controller.ts#ProductsBulkController.uploadProductsFromFile',
    );
    expect(frozen('D5')).toContain(
      'domains/store/inventory/adjustments/inventory-adjustments.controller.ts#InventoryAdjustmentsController.uploadBulkAdjustments',
    );
    expect(frozen('D7')).toContain(
      'domains/store/accounting/bank-reconciliation/bank-transactions.controller.ts#BankTransactionsController.importStatement',
    );
  });

  it('el POST de un ajuste individual no es candidato y un pedido con items[] sin tope queda en «transaccional»', () => {
    const keys = candidates.map((c) => c.key);
    expect(keys).not.toContain(
      'domains/store/inventory/adjustments/inventory-adjustments.controller.ts#InventoryAdjustmentsController.createAdjustment',
    );
    const orderCreate =
      'domains/store/orders/orders.controller.ts#OrdersController.create';
    expect(keys).toContain(orderCreate);
    expect(TRANSACTIONAL[orderCreate]).toBe(SALES_DOC);
  });
});

describe('Guardarraíl R7 · casos sintéticos', () => {
  const ROOT = '/virtual/src';
  const ORDER_DTO = `
    import { IsArray, ValidateNested } from 'class-validator';
    export class OrderItemDto { product_id: number; quantity: number; }
    export class CreateOrderDto {
      @IsArray() @ValidateNested({ each: true }) items: OrderItemDto[];
    }`;
  const ORDER_CONTROLLER = `
    import { Body, Controller, Post } from '@nestjs/common';
    import { CreateOrderDto } from './dto/create-order.dto';
    @Controller('store/orders')
    export class OrdersController {
      @Post() create(@Body() dto: CreateOrderDto) { return dto; }
    }`;
  const ORDER_KEY =
    'domains/store/orders/orders.controller.ts#OrdersController.create';

  const scan = (files: Record<string, string>) =>
    scanBulkEndpointCandidates(createMemoryHost(ROOT, files));
  const noLists: GuardLists = { bulk: {}, transactional: {}, not_bulk: {} };

  it('negativo: un FileInterceptor nuevo fuera de las listas y del importador hace fallar la prueba', () => {
    const found = scan({
      'domains/store/suppliers/suppliers-bulk.controller.ts': `
        import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
        import { FileInterceptor } from '@nestjs/platform-express';
        @Controller('store/suppliers/bulk')
        export class SuppliersBulkController {
          @Post('upload')
          @UseInterceptors(FileInterceptor('file'))
          upload(@UploadedFile() file: Express.Multer.File) { return file; }
        }`,
    });
    expect(found.map((c) => c.reasons)).toEqual([['file_upload']]);
    expect(evaluateGuard(found, noLists).unclassified).toEqual([
      'POST /store/suppliers/bulk/upload (domains/store/suppliers/suppliers-bulk.controller.ts#SuppliersBulkController.upload:6) [file_upload]',
    ]);
  });

  it('negativo: un interceptor de archivo envuelto en un decorador de otro archivo también se detecta', () => {
    const found = scan({
      'common/upload/spreadsheet-upload.decorator.ts': `
        import { applyDecorators, UseInterceptors } from '@nestjs/common';
        import { FilesInterceptor } from '@nestjs/platform-express';
        export function SpreadsheetUpload() {
          return applyDecorators(UseInterceptors(FilesInterceptor('files', 10)));
        }`,
      'domains/store/prices/prices.controller.ts': `
        import { Controller, Put } from '@nestjs/common';
        import { SpreadsheetUpload } from '@common/upload/spreadsheet-upload.decorator';
        @Controller('store/prices')
        export class PricesController {
          @Put('load') @SpreadsheetUpload() load() { return null; }
        }`,
    });
    expect(found.map((c) => [c.key, c.reasons])).toEqual([
      [
        'domains/store/prices/prices.controller.ts#PricesController.load',
        ['file_upload'],
      ],
    ]);
  });

  it('negativo: un DTO con un arreglo de más de 100 filas es candidato', () => {
    const found = scan({
      'domains/store/prices/dto/load-prices.dto.ts': `
        import { ArrayMaxSize, IsArray } from 'class-validator';
        const MAX_ROWS = 50 * 100;
        export class LoadPricesDto { @IsArray() @ArrayMaxSize(MAX_ROWS) rows: object[]; }`,
      'domains/store/prices/prices.controller.ts': `
        import { Body, Controller, Patch } from '@nestjs/common';
        import { LoadPricesDto } from './dto/load-prices.dto';
        @Controller('store/prices')
        export class PricesController {
          @Patch('rows') load(@Body() dto: LoadPricesDto) { return dto; }
        }`,
    });
    expect(found).toHaveLength(1);
    expect(found[0].arrays).toEqual([
      { dto: 'LoadPricesDto', property: 'rows', max: 5000 },
    ]);
    expect(evaluateGuard(found, noLists).unclassified).toHaveLength(1);
  });

  it('negativo: el DTO de órdenes con items[] sin @ArrayMaxSize, sin clasificar, rompe la prueba', () => {
    const found = scan({
      'domains/store/orders/dto/create-order.dto.ts': ORDER_DTO,
      'domains/store/orders/orders.controller.ts': ORDER_CONTROLLER,
    });
    expect(found.map((c) => c.key)).toEqual([ORDER_KEY]);
    expect(found[0].arrays).toEqual([
      { dto: 'CreateOrderDto', property: 'items', max: null },
    ]);
    expect(evaluateGuard(found, noLists).unclassified).toHaveLength(1);
  });

  it('positivo: ese mismo DTO de órdenes queda en «transaccional» y no rompe la prueba', () => {
    const found = scan({
      'domains/store/orders/dto/create-order.dto.ts': ORDER_DTO,
      'domains/store/orders/orders.controller.ts': ORDER_CONTROLLER,
    });
    const result = evaluateGuard(found, {
      ...noLists,
      transactional: { [ORDER_KEY]: SALES_DOC },
    });
    expect(result).toEqual({
      unclassified: [],
      duplicated: [],
      stale: [],
      gateway_listed: [],
    });
  });

  it('positivo: arreglos con tope ≤ 100, GET y bodies sin arreglos no son candidatos', () => {
    const found = scan({
      'domains/store/tags/dto/tags.dto.ts': `
        import { ArrayMaxSize, IsArray } from 'class-validator';
        class BaseTagsDto { @IsArray() @ArrayMaxSize(100) ids: number[]; }
        export class UpdateTagsDto extends BaseTagsDto { name: string; }`,
      'domains/store/tags/tags.controller.ts': `
        import { Body, Controller, Get, Patch, Post } from '@nestjs/common';
        import { UpdateTagsDto } from './dto/tags.dto';
        @Controller('store/tags')
        export class TagsController {
          @Patch() update(@Body() dto: UpdateTagsDto) { return dto; }
          @Post('one') one(@Body() dto: { name: string }) { return dto; }
          @Get() list() { return []; }
        }`,
    });
    expect(found).toEqual([]);
  });

  it('negativo: un FileInterceptor importado con alias, sin @UploadedFile, también se detecta', () => {
    const found = scan({
      'domains/store/prices/prices.controller.ts': `
        import { Controller, Post, Req, UseInterceptors } from '@nestjs/common';
        import { FileInterceptor as FI } from '@nestjs/platform-express';
        @Controller('store/prices')
        export class PricesController {
          @Post('upload') @UseInterceptors(FI('file')) upload(@Req() req: unknown) { return req; }
        }`,
    });
    expect(found.map((c) => [c.handler, c.reasons])).toEqual([
      ['upload', ['file_upload']],
    ]);
  });

  it('negativo: un @All con interceptor de archivo es candidato (acepta POST)', () => {
    const found = scan({
      'domains/store/prices/prices.controller.ts': `
        import { All, Controller, UseInterceptors } from '@nestjs/common';
        import { FileInterceptor } from '@nestjs/platform-express';
        @Controller('store/prices')
        export class PricesController {
          @All('upload') @UseInterceptors(FileInterceptor('file')) upload() { return null; }
        }`,
    });
    expect(found.map((c) => [c.method, c.route])).toEqual([
      ['ALL', '/store/prices/upload'],
    ]);
  });

  it('negativo: un body «Dto & { … }» y un arreglo en un sub-DTO (@ValidateNested) se detectan', () => {
    const found = scan({
      'domains/store/prices/dto/load-prices.dto.ts': `
        import { IsArray, ValidateNested } from 'class-validator';
        export class PayloadDto { @IsArray() rows: object[]; }
        export class LoadPricesDto { @ValidateNested() payload: PayloadDto; name: string; }
        export class BaseDto { name: string; }`,
      'domains/store/prices/prices.controller.ts': `
        import { Body, Controller, Post } from '@nestjs/common';
        import { BaseDto, LoadPricesDto } from './dto/load-prices.dto';
        @Controller('store/prices')
        export class PricesController {
          @Post('nested') nested(@Body() dto: LoadPricesDto) { return dto; }
          @Post('mixed') mixed(@Body() dto: BaseDto & { rows: object[] }) { return dto; }
        }`,
    });
    expect(found.map((c) => [c.handler, c.arrays])).toEqual([
      ['mixed', [{ dto: '(body)', property: 'rows', max: null }]],
      ['nested', [{ dto: 'PayloadDto', property: 'payload.rows', max: null }]],
    ]);
  });

  it('positivo: el importador (domains/store/imports) es el gateway y no necesita lista', () => {
    const found = scan({
      'domains/store/imports/imports.controller.ts': `
        import { Controller, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
        import { FileInterceptor } from '@nestjs/platform-express';
        @Controller('store/imports')
        export class ImportsController {
          @Post('sources') @UseInterceptors(FileInterceptor('file'))
          upload(@UploadedFile() file: unknown) { return file; }
        }`,
    });
    expect(found.map((c) => c.gateway)).toEqual([true]);
    expect(evaluateGuard(found, noLists).unclassified).toEqual([]);
  });
});

/**
 * u2-03 (ODD §3.2, §4.5 · S20): «los workers de análisis no reciben servicios
 * de escritura de dominio». Los dos carriles (`import-analyze` e
 * `import-analyze-ai`) solo leen fuentes y escriben `import_*` de su run; las
 * escrituras de dominio (productos, inventario, contabilidad, terceros…)
 * viven en los adaptadores y en `import-apply`.
 *
 * Se recorre el grafo de imports con valor (no `import type`) desde cada
 * archivo de `analysis/`, resolviendo rutas relativas y los alias `@common/`
 * y `src/` (tsconfig `baseUrl`), y siguiendo las aristas dentro del
 * importador y dentro de `common/` (un servicio común que envuelva una
 * escritura de dominio también cuenta). Toda arista que salga a otro dominio
 * (`src/domains/**`) debe estar en `ANALYSIS_ALLOWED_OUTSIDE` con su motivo;
 * ninguna puede llegar a los adaptadores, al registro de handlers, a la
 * reversión, a la contabilidad del importador ni a la cola de carga.
 *
 * Además, `StorePrismaService` da acceso a todos los modelos de la tienda: en
 * `analysis/` solo se usan modelos `import_*` y nunca `$executeRaw` ni
 * `$queryRaw` (escrituras directas fuera del grafo). `$transaction` solo en
 * los archivos de `ANALYSIS_ALLOWED_TRANSACTION`, siempre con el cliente `tx`
 * a la vista, para que sus modelos pasen por la misma regla.
 *
 * Límite conocido: es un guardarraíl del grafo de imports, no de la DI de
 * Nest; un provider inyectado por token sin import con valor no se ve aquí.
 */
const ANALYSIS_ALLOWED_OUTSIDE: Record<string, string> = {
  'domains/store/notifications/notifications-sse.service.ts':
    'Transporte SSE del progreso (import.progress al usuario que inició); no escribe datos de negocio.',
  'domains/store/subscriptions/services/ai-pool.service.ts':
    'Cuota de IA: el carril rápido solo lee getStatus (ImportPlanCapabilitiesService); el cobro .consume está prohibido en el grafo (abajo).',
  'domains/store/subscriptions/services/subscription-access.service.ts':
    'Estado de la suscripción (u4-08): AiPauseService solo lee canUseModule para ofrecer y aceptar «Reanudar ahora» tras reactivarla; el cobro .consume sigue prohibido en el grafo.',
  'domains/store/bulk-uploads/bulk-file-fingerprint.util.ts':
    'Función pura de la huella C4 (paridad con la vía vieja); sin E/S.',
  // u6-03: las señas de la cascada (classify/cascade/signatures.ts) usan los
  // MISMOS sinónimos de encabezado que las cargas masivas de hoy.
  'domains/store/bulk-import/services/bulk-column-mapper.service.ts':
    'Diccionario de encabezados (BULK_ENTITY_PROFILES, u6-03): el importador solo lee sus sinónimos; el archivo no inyecta nada ni usa Prisma ni E/S.',
  // u3-14: el lector de extractos (extract/tabular/bank-statement.extractor.ts)
  // usa los MISMOS parsers que «Importar extracto» de Bancos (D4, C1).
  'domains/store/accounting/bank-reconciliation/parsers/statement-parser.factory.ts':
    'Factory de parsers de extractos de Bancos (u3-14): solo elige parser por extensión; sin E/S ni Prisma.',
  'domains/store/accounting/bank-reconciliation/parsers/csv-statement.parser.ts':
    'Parser puro de extractos CSV de Bancos (u3-14): Buffer → movimientos; sin E/S ni Prisma.',
  'domains/store/accounting/bank-reconciliation/parsers/ofx-statement.parser.ts':
    'Parser puro de extractos OFX de Bancos (u3-14): Buffer → movimientos; sin E/S ni Prisma.',
  'domains/store/accounting/bank-reconciliation/parsers/mt940-statement.parser.ts':
    'Parser puro de extractos MT940 de Bancos (u3-14): Buffer → movimientos; sin E/S ni Prisma.',
};

/** Archivos de `analysis/` que pueden abrir una transacción, con su motivo. */
const ANALYSIS_ALLOWED_TRANSACTION: Record<string, string> = {
  'domains/store/imports/analysis/ai-pause.service.ts':
    'u4-06: el barrido saca la importación de `analyzing` y borra la página leída a medias, todo o nada; solo modelos import_*.',
};

/** Carpetas del importador con escrituras de dominio o de carga. */
const ANALYSIS_FORBIDDEN_INSIDE = [
  'domains/store/imports/adapters/',
  'domains/store/imports/registry/',
  'domains/store/imports/revert/',
  'domains/store/imports/accounting/',
  'domains/store/imports/apply/',
];

interface SourceHost {
  read(rel: string): string | null;
  list(relDir: string): string[];
}

const fsSourceHost = (root: string): SourceHost => ({
  read: (rel) => {
    const abs = path.join(root, rel);
    return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  },
  list: (relDir) =>
    fs
      .readdirSync(path.join(root, relDir))
      .map((name) => path.posix.join(relDir, name)),
});

const memorySourceHost = (files: Record<string, string>): SourceHost => ({
  read: (rel) => files[rel] ?? null,
  list: (relDir) =>
    Object.keys(files).filter((rel) => path.posix.dirname(rel) === relDir),
});

const VALUE_IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;

function resolveImport(host: SourceHost, fromRel: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith('.')) base = path.posix.join(path.posix.dirname(fromRel), spec);
  else if (spec.startsWith('@common/')) base = `common/${spec.slice('@common/'.length)}`;
  // `baseUrl: "./"` en apps/backend/tsconfig.json: `src/…` es un alias válido.
  else if (spec.startsWith('src/')) base = spec.slice('src/'.length);
  else return null; // paquete externo
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    if (host.read(candidate) !== null) return candidate;
  }
  return null;
}

const ANALYSIS_DIR = 'domains/store/imports/analysis';
const IMPORTS_PREFIX = 'domains/store/imports/';
const COMMON_PREFIX = 'common/';

/** Modelos y operaciones de Prisma que `analysis/` usa (solo `import_*`). */
const PRISMA_MODEL_RE = /\bprisma\s*\.\s*([A-Za-z_$][\w$]*)\s*\./g;
const PRISMA_RAW_RE = /\$(?:transaction|executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\b/;
/** Lo mismo dentro de una transacción (`tx.modelo.`). */
const PRISMA_TX_MODEL_RE = /\btx\s*\.\s*([A-Za-z_$][\w$]*)\s*\./g;
/** La única forma permitida de abrirla: con el cliente llamado `tx`. */
const PRISMA_TX_OPEN_RE = /\$transaction\(\s*async\s*\(\s*tx\b/g;

/** Cobro de la cuota de IA (`AiPoolService.consume`). */
const AI_POOL_SPEND_RE = /\.\s*consume\s*\(/;
const AI_LANE_INJECT_RE = /InjectQueue\(\s*(?:IMPORT_ANALYZE_AI_QUEUE|'import-analyze-ai')/;
const AI_LANE_DISPATCHER = `${ANALYSIS_DIR}/import-ai-lane.dispatcher.ts`;
/** El carril rápido: nunca alcanza el despachador del carril IA. */
const FAST_LANE_ENTRIES = [
  `${ANALYSIS_DIR}/import-analyze.processor.ts`,
  `${ANALYSIS_DIR}/import-fast-lane.pipeline.ts`,
];

/** Archivos del importador y de common/ alcanzables con valor desde `entry`. */
function reachableFrom(host: SourceHost, entry: string): Set<string> {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift() as string;
    for (const match of (host.read(file) ?? '').matchAll(VALUE_IMPORT_RE)) {
      const target = resolveImport(host, file, match[1]);
      if (!target || seen.has(target)) continue;
      if (!target.startsWith(IMPORTS_PREFIX) && !target.startsWith(COMMON_PREFIX)) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return seen;
}

/** Violaciones del grafo de los workers de análisis. */
function analysisWorkerViolations(host: SourceHost): {
  reached: string[];
  violations: string[];
} {
  const start = host
    .list(ANALYSIS_DIR)
    .filter((rel) => rel.endsWith('.ts') && !rel.endsWith('.spec.ts'));
  const via = new Map<string, string | null>(start.map((rel) => [rel, null]));
  const queue = [...start];
  const violations: string[] = [];
  while (queue.length) {
    const file = queue.shift() as string;
    const text = host.read(file) ?? '';
    // La cola de carga: ningún archivo de analysis/ la nombra y ningún
    // servicio alcanzado la inyecta (el contrato solo la define).
    if (
      (file.startsWith(`${ANALYSIS_DIR}/`) && /\bIMPORT_APPLY_QUEUE\b/.test(text)) ||
      /InjectQueue\(\s*(?:IMPORT_APPLY_QUEUE|'import-apply')/.test(text)
    ) {
      violations.push(`${file} usa la cola de carga IMPORT_APPLY_QUEUE`);
    }
    // La cuota de IA: el grafo de análisis solo LEE el pool (getStatus); el
    // cobro (`consume`) es del lector real (u4-02) tras la aceptación.
    if (AI_POOL_SPEND_RE.test(text)) {
      violations.push(`${file} cobra la cuota de IA (.consume)`);
    }
    // El carril IA solo se encola por el despachador (que exige aceptación).
    if (AI_LANE_INJECT_RE.test(text) && file !== AI_LANE_DISPATCHER) {
      violations.push(`${file} inyecta la cola del carril IA fuera del despachador`);
    }
    if (file.startsWith(`${ANALYSIS_DIR}/`)) {
      for (const [, model] of text.matchAll(PRISMA_MODEL_RE)) {
        if (!model.startsWith('import_')) {
          violations.push(`${file} escribe/lee prisma.${model} (solo import_*)`);
        }
      }
      for (const [, model] of text.matchAll(PRISMA_TX_MODEL_RE)) {
        if (!model.startsWith('import_')) {
          violations.push(`${file} escribe/lee tx.${model} (solo import_*)`);
        }
      }
      const checked = ANALYSIS_ALLOWED_TRANSACTION[file]
        ? text.replace(PRISMA_TX_OPEN_RE, '')
        : text;
      if (PRISMA_RAW_RE.test(checked)) {
        violations.push(`${file} usa $transaction/$executeRaw/$queryRaw de Prisma`);
      }
    }
    for (const match of text.matchAll(VALUE_IMPORT_RE)) {
      const target = resolveImport(host, file, match[1]);
      if (!target || via.has(target)) continue;
      via.set(target, file);
      if (target.startsWith(IMPORTS_PREFIX)) {
        if (ANALYSIS_FORBIDDEN_INSIDE.some((dir) => target.startsWith(dir))) {
          violations.push(`${file} → ${target}`);
        }
        queue.push(target);
      } else if (target.startsWith(COMMON_PREFIX)) {
        queue.push(target);
      } else if (target.startsWith('domains/') && !ANALYSIS_ALLOWED_OUTSIDE[target]) {
        violations.push(`${file} → ${target}`);
      }
    }
  }
  for (const entry of FAST_LANE_ENTRIES) {
    if (host.read(entry) !== null && reachableFrom(host, entry).has(AI_LANE_DISPATCHER)) {
      violations.push(`${entry} alcanza el despachador del carril IA`);
    }
  }
  return { reached: [...via.keys()], violations };
}

describe('Workers de análisis sin servicios de escritura de dominio (u2-03)', () => {
  it('los dos carriles de análisis (import-analyze e import-analyze-ai) no alcanzan escrituras de dominio', () => {
    const { reached, violations } = analysisWorkerViolations(fsSourceHost(SRC_ROOT));
    // El escaneo ve de verdad los dos procesadores y el pipeline del carril rápido.
    expect(reached).toEqual(
      expect.arrayContaining([
        `${ANALYSIS_DIR}/import-analyze.processor.ts`,
        `${ANALYSIS_DIR}/import-analyze-ai.processor.ts`,
        `${ANALYSIS_DIR}/import-fast-lane.pipeline.ts`,
        'domains/store/imports/runs/import-runs.service.ts',
        // u3-14: el lector de extractos va en el registro de extractores.
        'domains/store/imports/extract/tabular/bank-statement.extractor.ts',
      ]),
    );
    expect(violations).toEqual([]);
    for (const reason of [
      ...Object.values(ANALYSIS_ALLOWED_OUTSIDE),
      ...Object.values(ANALYSIS_ALLOWED_TRANSACTION),
    ]) {
      expect(reason.length).toBeGreaterThan(20);
    }
    // Un permiso que ya no se usa se quita de la lista.
    for (const file of Object.keys(ANALYSIS_ALLOWED_TRANSACTION)) {
      expect(fsSourceHost(SRC_ROOT).read(file) ?? '').toContain('$transaction');
    }
  });

  it('negativo: un worker que importa un servicio de otro dominio rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-analyze.processor.ts`]: `
          import { ProductsService } from '../../products/products.service';`,
        'domains/store/products/products.service.ts': 'export class ProductsService {}',
      }),
    );
    expect(violations).toEqual([
      `${ANALYSIS_DIR}/import-analyze.processor.ts → domains/store/products/products.service.ts`,
    ]);
  });

  it('negativo: llegar a un adaptador por un servicio intermedio del importador también rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-analyze-ai.processor.ts`]: `
          import { Helper } from '../runs/helper';`,
        'domains/store/imports/runs/helper.ts': `
          export { ProductsAdapter as Helper } from '../adapters/products.adapter';`,
        'domains/store/imports/adapters/products.adapter.ts': 'export class ProductsAdapter {}',
      }),
    );
    expect(violations).toEqual([
      'domains/store/imports/runs/helper.ts → domains/store/imports/adapters/products.adapter.ts',
    ]);
  });

  it('negativo: el alias src/… (baseUrl del tsconfig) hacia otro dominio también rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-analyze.processor.ts`]: `
          import { ProductsService } from 'src/domains/store/products/products.service';`,
        'domains/store/products/products.service.ts': 'export class ProductsService {}',
      }),
    );
    expect(violations).toEqual([
      `${ANALYSIS_DIR}/import-analyze.processor.ts → domains/store/products/products.service.ts`,
    ]);
  });

  it('negativo: un servicio de common/ que envuelve una escritura de dominio rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-fast-lane.pipeline.ts`]: `
          import { Wrapper } from '@common/wrappers/wrapper.service';`,
        'common/wrappers/wrapper.service.ts': `
          import { InventoryService } from '../../domains/store/inventory/inventory.service';
          export class Wrapper {}`,
        'domains/store/inventory/inventory.service.ts': 'export class InventoryService {}',
      }),
    );
    expect(violations).toEqual([
      'common/wrappers/wrapper.service.ts → domains/store/inventory/inventory.service.ts',
    ]);
  });

  it('negativo: en analysis/ escribir un modelo que no es import_* o usar $transaction rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/x.writer.ts`]: `
          class X {
            async go() {
              await this.prisma.import_runs.updateMany({});
              await this.prisma.products.update({});
              await this.prisma.$transaction([]);
            }
          }`,
      }),
    );
    expect(violations).toEqual([
      `${ANALYSIS_DIR}/x.writer.ts escribe/lee prisma.products (solo import_*)`,
      `${ANALYSIS_DIR}/x.writer.ts usa $transaction/$executeRaw/$queryRaw de Prisma`,
    ]);
  });

  it('negativo: el permiso de $transaction no deja tocar otros modelos, usar SQL directo ni esconder el cliente', () => {
    const file = `${ANALYSIS_DIR}/ai-pause.service.ts`;
    const violationsOf = (body: string) =>
      analysisWorkerViolations(memorySourceHost({ [file]: body })).violations;
    const raw = `${file} usa $transaction/$executeRaw/$queryRaw de Prisma`;
    expect(violationsOf('this.prisma.$transaction(async (tx) => { await tx.import_runs.updateMany({}); });')).toEqual([]);
    expect(violationsOf('this.prisma.$transaction(async (tx) => { await tx.products.update({}); });')).toEqual([
      `${file} escribe/lee tx.products (solo import_*)`,
    ]);
    expect(violationsOf('this.prisma.$transaction(async (tx) => { await tx.$executeRaw`x`; });')).toEqual([raw]);
    expect(violationsOf('this.prisma.$transaction(async (db) => { await db.products.update({}); });')).toEqual([raw]);
    expect(violationsOf('this.prisma.$transaction([]);')).toEqual([raw]);
  });

  it('negativo: inyectar la cola de carga en un worker de análisis rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/x.processor.ts`]: `
          import { IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
          class X { constructor(@InjectQueue(IMPORT_APPLY_QUEUE) q: unknown) {} }`,
      }),
    );
    expect(violations).toEqual([`${ANALYSIS_DIR}/x.processor.ts usa la cola de carga IMPORT_APPLY_QUEUE`]);
  });

  it('negativo: cobrar la cuota de IA desde el grafo de análisis rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-fast-lane.pipeline.ts`]: `
          class P { async go() { await this.pool.getStatus(7); await this.pool.consume(7, 10); } }`,
      }),
    );
    expect(violations).toEqual([`${ANALYSIS_DIR}/import-fast-lane.pipeline.ts cobra la cuota de IA (.consume)`]);
  });

  it('negativo: el carril rápido no puede alcanzar el despachador ni inyectar la cola del carril IA', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/import-analyze.processor.ts`]: `
          import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';
          class X { constructor(@InjectQueue(IMPORT_ANALYZE_AI_QUEUE) q: unknown) {} }`,
        [AI_LANE_DISPATCHER]: `
          class D { constructor(@InjectQueue(IMPORT_ANALYZE_AI_QUEUE) q: unknown) {} }`,
      }),
    );
    expect(violations).toEqual([
      `${ANALYSIS_DIR}/import-analyze.processor.ts inyecta la cola del carril IA fuera del despachador`,
      `${ANALYSIS_DIR}/import-analyze.processor.ts alcanza el despachador del carril IA`,
    ]);
  });

  it('positivo: un import type de otro dominio no da acceso al servicio y no rompe la prueba', () => {
    const { violations } = analysisWorkerViolations(
      memorySourceHost({
        [`${ANALYSIS_DIR}/a.ts`]: `
          import type { ProductRow } from '../../products/products.types';
          import { Logger } from '@nestjs/common';`,
        'domains/store/products/products.types.ts': 'export interface ProductRow {}',
      }),
    );
    expect(violations).toEqual([]);
  });
});
