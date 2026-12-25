import { WORKFLOW_LIMITS } from '@common/workflows/contract';
import { buildWorkflowKit } from '../../../../testing/workflows/workflow-test-kit';
import { WorkflowEntryClaimsCron } from './workflow-entry-claims.cron';

describe('QUI-1258 · WorkflowEntryClaimsCron', () => {
  it('solo borra las entradas que ya ninguna ventana puede contar, de todas las tiendas', async () => {
    const kit = buildWorkflowKit();
    const now = new Date('2027-04-10T04:00:00Z');
    const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
    const max = WORKFLOW_LIMITS.maxNoRepeatHours;
    kit.db.table('workflow_entry_claims').push(
      { id: 1, store_id: 1, definition_id: 1, entity: 'order', entity_key: '1', entered_at: ago(max + 1) },
      { id: 2, store_id: 2, definition_id: 2, entity: 'order', entity_key: '1', entered_at: ago(max + 1) },
      { id: 3, store_id: 1, definition_id: 1, entity: 'order', entity_key: '2', entered_at: ago(max) },
      { id: 4, store_id: 1, definition_id: 1, entity: 'order', entity_key: '3', entered_at: ago(1) },
    );

    expect(await new WorkflowEntryClaimsCron(kit.prisma).runOnce(now)).toBe(2);
    expect(kit.db.table('workflow_entry_claims').map((c) => c.id)).toEqual([3, 4]);
  });
});
