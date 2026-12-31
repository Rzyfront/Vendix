export { AIToolRegistry } from './ai-tool-registry';

// Every family is a factory now: tools are registered by the domain module
// that owns their services, so the arrays cannot be built at import time.
export { createSalesTools } from './domains/sales.tools';
export { createOrdersTools } from './domains/orders.tools';
export { createInventoryTools } from './domains/inventory.tools';
export { createInventoryTransferTools } from './domains/inventory-transfers.tools';
export { createAccountingTools } from './domains/accounting.tools';
export { createFiscalTools } from './domains/fiscal.tools';
export { createInvoicingTools } from './domains/invoicing.tools';
export { createWithholdingTools } from './domains/withholding.tools';
export { createPayrollTools } from './domains/payroll.tools';
export { createSubscriptionTools } from './domains/subscriptions.tools';
export { createSettingsAdminTools } from './domains/settings-admin.tools';
export { createFinanceOpsTools } from './domains/finance-ops.tools';
export { createCustomerTools } from './domains/customers.tools';
// QUI-1042: CRM family (registered by CustomerCrmModule, owner of the services).
export { createCrmCustomerTools } from './domains/crm-customers.tools';
export { createCrmTagTools } from './domains/crm-tags.tools';
export { createCrmSegmentTools } from './domains/crm-segments.tools';
export { createCrmPipelineTools } from './domains/crm-pipeline.tools';
export { createCrmTaskCampaignTools } from './domains/crm-tasks-campaigns.tools';
export { createCrmInsightTools } from './domains/crm-insights.tools';
// QUI-1492: tarjeta de fidelidad (LoyaltyModule) y su campaña (CustomerCrmModule).
export { createLoyaltyTools } from './domains/loyalty.tools';
export { createLoyaltyCampaignTools } from './domains/loyalty-campaign.tools';
export { createProductTools } from './domains/products.tools';
export {
  createCategoryTools,
  createBrandTools,
} from './domains/catalog-taxonomy.tools';
export { createVariantTools } from './domains/variants.tools';
export { createPaymentTools } from './domains/payments.tools';
export { createPurchasingTools } from './domains/purchasing.tools';
export { createSupplierTools } from './domains/suppliers.tools';
export { createReservationsTools } from './domains/reservations.tools';
export { createServiceTools } from './domains/services.tools';
export { createPricingTools } from './domains/pricing.tools';
export { createProductTaxTools } from './domains/product-taxes.tools';
export type { ProductTaxToolDeps } from './domains/product-taxes.tools';
export { createCapabilityRequestTools } from './domains/capability-request.tools';
export { createReturnTools } from './domains/returns.tools';
export { createEcommerceSupportTools } from './domains/ecommerce-support.tools';
export { createReportingTools } from './domains/reporting.tools';
export { createKitchenTools } from './domains/kitchen.tools';
export { createTablesTools, createComensalTools } from './domains/tables.tools';
export { createLodgingTools } from './domains/lodging.tools';
export { createWorkflowsTools } from './domains/workflows.tools';
export {
  createRecipeTools,
  createMenuTools,
  createProductionTools,
} from './domains/menus.tools';
export { createDispatchTools } from './domains/dispatch.tools';
export { createShippingTools } from './domains/shipping.tools';
export { createNotificationTools } from './domains/notifications.tools';
export { createReminderTools } from './domains/reminders.tools';
export { createFollowupTools } from './domains/followup.tools';
export { createComputeTools } from './domains/compute.tools';
export { createSearchTools } from './domains/search.tools';
export { createBusinessTools } from './domains/business.tools';
export { createApiBridgeTools } from './bridge/api-bridge.tools';
export { ApiCatalogService } from './bridge/api-catalog.service';

// Las SEIS escrituras curadas. Van repartidas en cuatro fábricas —una por
// dominio dueño de los servicios— para que ningún módulo tenga que importar
// otro solo para registrar una herramienta. Ver el docblock de writes.tools.ts.
export { createInventoryWriteTools } from './domains/stock-adjust.tools';
export type { InventoryWriteToolDeps } from './domains/stock-adjust.tools';
export {
  createProductWriteTools,
  createCustomerWriteTools,
  createOrderWriteTools,
} from './domains/writes.tools';
export type {
  ProductWriteToolDeps,
  CustomerWriteToolDeps,
  OrderWriteToolDeps,
} from './domains/writes.tools';

// Declaration-only: dispatched by the browser, never executed server-side.
export { uiTools } from './domains/ui.tools';

export * from './interfaces/tool.interface';

export { createDiscoveryTools } from './domains/discovery.tools';
export { createTurnTools, FINISH_TURN_TOOL } from './domains/turn.tools';
export { ToolRouterService } from './tool-router.service';

export { createPlaybookTools } from './domains/playbook.tools';
export {
  createCodeExecutionTools,
  createAnalysisTools,
} from './domains/code-execution.tools';

export { createProceduralRecipeTools } from './domains/recipe.tools';
export {
  createVexDesignTools,
  VEX_DESIGN_TOOL_NAMES,
} from './domains/vex-design.tools';
export type { VexDesignToolDeps } from './domains/vex-design.tools';
export { createBulkImportTools } from './domains/bulk-import.tools';
export type { BulkImportToolDeps } from './domains/bulk-import.tools';
export { createImportTools } from './domains/import.tools';
export type { ImportToolDeps } from './domains/import.tools';
