import 'reflect-metadata';
import { StorePqrController } from './store-pqr.controller';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes } from '../../../common/errors';
import { SKIP_SUBSCRIPTION_GATE } from '../../store/subscriptions/decorators/skip-subscription-gate.decorator';

describe('StorePqrController — QUI-1271', () => {
  const mockPqrService = {
    createFromStorePanel: jest.fn(),
    adminFindAll: jest.fn(),
    adminGetStats: jest.fn(),
    adminFindOne: jest.fn(),
    adminUpdate: jest.fn(),
    editContent: jest.fn(),
    adminUpdateStatus: jest.fn(),
    adminAssign: jest.fn(),
    adminAddComment: jest.fn(),
    adminUpdateComment: jest.fn(),
  };

  let controller: StorePqrController;

  beforeEach(() => {
    jest.clearAllMocks();
    controller = new StorePqrController(mockPqrService as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('POST /store/support/pqr skips subscription gate so suspended stores can still contact support', () => {
    const skip = Reflect.getMetadata(
      SKIP_SUBSCRIPTION_GATE,
      StorePqrController.prototype.create,
    );
    expect(skip).toBe(true);
  });

  it('creates a store-panel PQR pinning store_id and organization_id from RequestContextService', async () => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
    mockPqrService.createFromStorePanel.mockResolvedValue({
      id: 201,
      ticket_number: 'PQRS-6-00001',
    });

    const dto = {
      pqr_type: 'PETITION' as const,
      name: 'Admin Tienda',
      email: 'admin@tienda.co',
      subject: 'Consulta operativa',
      description: 'Descripción con más de veinte caracteres para pasar DTO',
      store_id: 999,
      organization_id: 888,
    };
    const req = { ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } } as any;

    const res = await controller.create(dto as any, req);

    expect(mockPqrService.createFromStorePanel).toHaveBeenCalledWith(
      dto,
      { storeId: 10, organizationId: 6 },
      '127.0.0.1',
    );
    expect(res).toEqual({
      success: true,
      data: {
        id: 201,
        ticket_number: 'PQRS-6-00001',
        message: 'Hemos recibido tu PQRS. Te responderemos pronto a admin@tienda.co.',
      },
    });
  });

  it('throws AUTH_CONTEXT_001 when store or organization context is missing', async () => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);

    await expect(
      controller.create({ email: 'a@b.co' } as any, {} as any),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.AUTH_CONTEXT_001.code,
    });
    expect(mockPqrService.createFromStorePanel).not.toHaveBeenCalled();
  });

  it('every write runs as the store side, so its tenant scope always applies', async () => {
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(20);
    const dto = { content: 'Hola' } as any;

    await controller.updateStatus('5', dto);
    await controller.assign('5', dto);
    await controller.addComment('5', dto);
    await controller.editComment('5', '9', dto);
    await controller.editContent('5', { title: 'Nuevo asunto' } as any);

    expect(mockPqrService.adminUpdateStatus).toHaveBeenCalledWith(5, dto, 20, 'store');
    expect(mockPqrService.adminAssign).toHaveBeenCalledWith(5, dto, 20, 'store');
    expect(mockPqrService.adminAddComment).toHaveBeenCalledWith(5, dto, 20, 'store');
    expect(mockPqrService.adminUpdateComment).toHaveBeenCalledWith(5, 9, 'Hola', 20, 'store');
    expect(mockPqrService.editContent).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ title: 'Nuevo asunto' }),
      20,
      { actor: 'store' },
    );
  });
});
