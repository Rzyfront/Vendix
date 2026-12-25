import { DispatchNoteFlowService } from './dispatch-note-flow.service';
import { RequestContextService } from '@common/context/request-context.service';

/** QUI-1396 — dos toques en «Recibir» no meten la mercancía dos veces. */
describe('DispatchNoteFlowService.receive — un solo ingreso por remisión', () => {
  const build = (locked: boolean) => {
    const note = {
      id: 7,
      status: 'confirmed',
      direction: 'inbound',
      store_id: 3,
      dispatch_number: 'REC-7',
    };
    const prisma = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(note),
        update: jest.fn().mockResolvedValue({ ...note, status: 'received' }),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ locked }]),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    const eventEmitter = { emitAsync: jest.fn().mockResolvedValue([]) };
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

  it('con el candado libre recibe y marca la remisión', async () => {
    const { service, prisma, eventEmitter } = build(true);

    await expect(service.receive(7)).resolves.toMatchObject({
      status: 'received',
    });

    expect(eventEmitter.emitAsync).toHaveBeenCalledTimes(1);
    expect(prisma.dispatch_notes.update).toHaveBeenCalledTimes(1);
  });

  it('si otra petición la está recibiendo, avisa y no toca existencias ni estado', async () => {
    const { service, prisma, eventEmitter } = build(false);

    await expect(service.receive(7)).rejects.toMatchObject({
      errorCode: 'DSP_RECEIVE_IN_PROGRESS_001',
    });

    expect(eventEmitter.emitAsync).not.toHaveBeenCalled();
    expect(prisma.dispatch_notes.update).not.toHaveBeenCalled();
  });
});
