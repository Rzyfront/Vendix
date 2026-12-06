import { DispatchNoteFlowService } from './dispatch-note-flow.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-750 — `dispatch_note.delivered` has two emitters. The canonical one
 * (direct delivery / post-sale) tags its payload with origin
 * 'dispatch_note_flow' so a listener can tell it apart from a route settle.
 */
describe('DispatchNoteFlowService.deliver — dispatch_note.delivered contract (QUI-750)', () => {
  const NOTE = {
    id: 900,
    status: 'confirmed',
    direction: 'outbound',
    store_id: 100,
    order_id: 7777,
    sales_order_id: null as number | null,
    dispatch_number: 'REM-1',
  };

  const build = () => {
    const prisma = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(NOTE),
        update: jest.fn().mockResolvedValue({ ...NOTE, status: 'delivered' }),
      },
    };
    const eventEmitter = { emit: jest.fn() };
    const service = new DispatchNoteFlowService(
      prisma as never,
      eventEmitter as never,
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9 as never);
    return { service, prisma, eventEmitter };
  };

  afterEach(() => jest.restoreAllMocks());

  it("emits dispatch_note.delivered with the same fields as before plus origin 'dispatch_note_flow'", async () => {
    const { service, prisma, eventEmitter } = build();

    await service.deliver(900, {} as never);

    expect(prisma.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'delivered', delivered_by_user_id: 9 }),
      }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith('dispatch_note.delivered', {
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      sales_order_id: null,
      order_id: 7777,
      origin: 'dispatch_note_flow',
    });
  });
});
