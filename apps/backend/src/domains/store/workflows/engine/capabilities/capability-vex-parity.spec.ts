import { workflowCapability } from '@common/workflows/contract';
import { RegisteredTool } from '../../../../../ai-engine/tools/interfaces/tool.interface';
import { createExpenseTools } from '../../../../../ai-engine/tools/domains/expenses.tools';
import { createCrmTagTools } from '../../../../../ai-engine/tools/domains/crm-tags.tools';
import { createPayrollVexTools } from '../../../../../ai-engine/tools/domains/payroll-vex.tools';
import { createCrmTaskCampaignTools } from '../../../../../ai-engine/tools/domains/crm-tasks-campaigns.tools';
import { createInventoryTools } from '../../../../../ai-engine/tools/domains/inventory.tools';
import { createInventoryTransferTools } from '../../../../../ai-engine/tools/domains/inventory-transfers.tools';
import { createOrdersTools } from '../../../../../ai-engine/tools/domains/orders.tools';
import { createPurchasingTools } from '../../../../../ai-engine/tools/domains/purchasing.tools';
import { createReceivablesPayablesTools } from '../../../../../ai-engine/tools/domains/receivables-payables.tools';
import { createReservationsTools } from '../../../../../ai-engine/tools/domains/reservations.tools';
import { createInvoicingTools } from '../../../../../ai-engine/tools/domains/invoicing.tools';
import { CAPABILITY_VEX_EQUIVALENTS } from './capability-vex-equivalents';

/** The declarations only: no tool runs, so the factories get no services. */
const none = {} as never;
const VEX_TOOLS: RegisteredTool[] = [
  ...createExpenseTools(none),
  ...createCrmTagTools(none),
  ...createPayrollVexTools(none),
  ...createCrmTaskCampaignTools(none),
  ...createInventoryTools(none),
  ...createInventoryTransferTools(none),
  ...createOrdersTools(none),
  ...createPurchasingTools(none),
  ...createReceivablesPayablesTools(none),
  ...createReservationsTools(none),
  ...createInvoicingTools(none),
];

describe('QUI-1225 · permission parity between catalog capabilities and Vex tools', () => {
  it.each(Object.entries(CAPABILITY_VEX_EQUIVALENTS))(
    '%s needs a permission that the Vex tool %s also requires',
    (key, toolName) => {
      const cap = workflowCapability(key);
      const tool = VEX_TOOLS.find((t) => t.name === toolName);
      expect(cap).not.toBeNull();
      expect(tool).toBeDefined();
      expect(tool?.requiredPermissions ?? []).toContain(cap?.permission);
    },
  );

  it('maps only real capabilities, each to one Vex tool', () => {
    const tools = Object.values(CAPABILITY_VEX_EQUIVALENTS);
    expect(tools.length).toBeGreaterThan(10);
    for (const key of Object.keys(CAPABILITY_VEX_EQUIVALENTS)) {
      expect(workflowCapability(key)?.ai.enabled).toBe(true);
    }
  });
});
