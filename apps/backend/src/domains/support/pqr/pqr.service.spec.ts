import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  PqrService,
  PQR_SOURCE_CHANNELS,
  buildSuperAdminPqrReadWhere,
  buildVisibleCommentsWhere,
  filterVisibleCommentsForActor,
  resolvePqrSenderOrigin,
} from './pqr.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { ticket_priority_enum, ticket_status_enum } from '@prisma/client';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../../store/workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

describe('PqrService — QUI-791 multi-tenant PQR flow', () => {
  let service: PqrService;
  let prisma: GlobalPrismaService;
  let eventEmitter: EventEmitter2;

  const mockGlobalPrisma = {
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) =>
      cb(mockGlobalPrisma),
    ),
    stores: {
      findUnique: jest.fn(),
    },
    organizations: {
      findFirst: jest.fn(),
    },
    users: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    support_comments: {
      create: jest.fn(),
    },
    support_status_history: {
      create: jest.fn(),
    },
    support_tickets: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };

  const mockEventEmitter = {
    emit: jest.fn(),
  };

  const mockAnonUser = {
    id: 99,
    email: 'anon-pqr@vendix.online',
  };

  const mockPlatformOrg = {
    id: 1,
    name: 'Vendix HQ',
    is_platform: true,
  };

  const mockStore = {
    id: 10,
    name: 'Nike Store',
    organization_id: 6,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PqrService,
        {
          provide: GlobalPrismaService,
          useValue: mockGlobalPrisma,
        },
        {
          provide: EventEmitter2,
          useValue: mockEventEmitter,
        },
      ],
    }).compile();

    service = module.get<PqrService>(PqrService);
    prisma = module.get<GlobalPrismaService>(GlobalPrismaService);
    eventEmitter = module.get<EventEmitter2>(EventEmitter2);

    jest.clearAllMocks();

    mockGlobalPrisma.users.findFirst.mockResolvedValue(mockAnonUser);
    // Ticket number generator relies on count or queryRaw fallback
    mockGlobalPrisma.support_tickets.count.mockResolvedValue(1);
    mockGlobalPrisma.support_tickets.create.mockImplementation(async ({ data }) => ({
      id: 101,
      ...data,
      created_at: new Date(),
      updated_at: new Date(),
      resolved_at: null,
      closed_at: null,
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('adminAddComment() — QUI-1198 r7 H4', () => {
    it('a public response names its author in pqr.response_sent; an internal note emits nothing', async () => {
      const ticket = {
        id: 31,
        ticket_number: 'PQR-31',
        description: 'Cobro doble',
        status: 'OPEN',
        first_response_at: new Date('2026-12-01'),
        requester_email: 'ana@correo.co',
        requester_first_name: 'Ana',
        requester_last_name: null,
      };
      // `Once` values only: the createPublic cases below read the same mocks.
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValueOnce(ticket).mockResolvedValueOnce(ticket);
      const author = { id: 15, first_name: 'Laura', last_name: 'Ruiz' };
      mockGlobalPrisma.users.findUnique.mockResolvedValueOnce(author).mockResolvedValueOnce(author);
      mockGlobalPrisma.support_comments.create.mockResolvedValueOnce({ id: 900 }).mockResolvedValueOnce({ id: 901 });

      await service.adminAddComment(31, { content: 'Ya lo revisamos', is_internal: false } as never, 15, 'store');
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        'pqr.response_sent',
        expect.objectContaining({ ticket_id: 31, author_name: 'Laura Ruiz', author_user_id: 15 }),
      );

      mockEventEmitter.emit.mockClear();
      await service.adminAddComment(31, { content: 'Nota', is_internal: true } as never, 15, 'store');
      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith('pqr.response_sent', expect.anything());
    });
  });

  describe('r9 H2 · a Vendix super admin never shows up as the store advisor', () => {
    const ticket = {
      id: 32,
      ticket_number: 'PQR-32',
      description: 'Cobro doble',
      status: 'OPEN',
      first_response_at: new Date('2026-12-01'),
      requester_email: 'ana@correo.co',
      requester_first_name: 'Ana',
      requester_last_name: null,
      store_id: 10,
      source_channel: PQR_SOURCE_CHANNELS.STORE_PANEL,
    };

    it('a comment from the super-admin route emits no author (the store sees a notification)', async () => {
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValueOnce(ticket);
      mockGlobalPrisma.users.findUnique.mockResolvedValueOnce({ id: 1, first_name: 'Admin', last_name: 'Vendix' });
      mockGlobalPrisma.support_comments.create.mockResolvedValueOnce({ id: 902 });

      await service.adminAddComment(32, { content: 'Respuesta', is_internal: false } as never, 1, 'platform');
      const payload = mockEventEmitter.emit.mock.calls.find(([name]: [string]) => name === 'pqr.response_sent')?.[1];
      expect(payload).toEqual(expect.objectContaining({ ticket_id: 32, comment_content: 'Respuesta' }));
      expect(payload).not.toHaveProperty('author_user_id');
    });
  });

  describe('createPublic()', () => {
    it('resolves owningOrgId from store when store_id is provided', async () => {
      mockGlobalPrisma.stores.findUnique.mockResolvedValue(mockStore);

      const dto = {
        name: 'Juan Pérez',
        email: 'juan@gmail.com',
        phone: '3001234567',
        subject: 'Demora en entrega',
        description: 'Mi pedido no ha llegado',
        pqr_type: 'CLAIM' as const,
        store_id: 10,
      };

      const result = await service.createPublic(dto as any, '127.0.0.1');

      expect(mockGlobalPrisma.stores.findUnique).toHaveBeenCalledWith({
        where: { id: 10 },
        select: { organization_id: true },
      });

      expect(mockGlobalPrisma.support_tickets.create).toHaveBeenCalledTimes(1);
      const createData = mockGlobalPrisma.support_tickets.create.mock.calls[0][0].data;
      expect(createData.organization_id).toBe(6);
      expect(createData.store_id).toBe(10);
      expect(createData.title).toBe('Demora en entrega');
      expect(createData.requester_email).toBe('juan@gmail.com');
      expect(createData.source_channel).toBe(PQR_SOURCE_CHANNELS.STOREFRONT);
      expect(createData.tags).toEqual(['pqr', 'claim', 'ip:127.0.0.1']);

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        'pqr.created',
        expect.objectContaining({
          ticket: expect.objectContaining({
            organization_id: 6,
            store_id: 10,
            source_channel: PQR_SOURCE_CHANNELS.STOREFRONT,
            title: 'Demora en entrega',
          }),
          contact: expect.objectContaining({
            name: 'Juan Pérez',
            email: 'juan@gmail.com',
            pqr_type: 'CLAIM',
          }),
        }),
      );

      expect(result.id).toBe(101);
    });

    it('uses platform org when neither store_id nor organization_id is provided', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);

      const dto = {
        name: 'Carlos Gomez',
        email: 'carlos@gmail.com',
        subject: 'Duda sobre la plataforma',
        description: 'Cómo registro una tienda?',
        pqr_type: 'PETITION' as const,
      };

      const result = await service.createPublic(dto as any, '127.0.0.1');

      expect(mockGlobalPrisma.organizations.findFirst).toHaveBeenCalledWith({
        where: { is_platform: true },
      });

      const createData = mockGlobalPrisma.support_tickets.create.mock.calls[0][0].data;
      expect(createData.organization_id).toBe(1);
      expect(createData.store_id).toBeNull();
      expect(createData.source_channel).toBe(PQR_SOURCE_CHANNELS.PUBLIC_FORM);
      expect(result.id).toBe(101);
    });

    it('throws SUP_PQR_001 when store_id is provided but store is not found', async () => {
      mockGlobalPrisma.stores.findUnique.mockResolvedValue(null);

      const dto = {
        name: 'Juan',
        email: 'juan@test.com',
        subject: 'Test',
        description: 'Test',
        pqr_type: 'PETITION' as const,
        store_id: 9999,
      };

      await expect(service.createPublic(dto as any, '127.0.0.1')).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_001.code,
      });
    });

    it('throws SUP_PQR_002 when anon-pqr user is not found in the database', async () => {
      mockGlobalPrisma.stores.findUnique.mockResolvedValue(mockStore);
      mockGlobalPrisma.users.findFirst.mockResolvedValue(null);

      const dto = {
        name: 'Juan',
        email: 'juan@test.com',
        subject: 'Test',
        description: 'Test',
        pqr_type: 'PETITION' as const,
        store_id: 10,
      };

      await expect(service.createPublic(dto as any, '127.0.0.1')).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_002.code,
      });
    });

    it.each(['SUP_PQR_001', 'SUP_PQR_002'] as const)(
      'QUI-1202: %s never shows internal causes to the visitor',
      (code) => {
        const { message } = new VendixHttpException(ErrorCodes[code]).getResponse() as {
          message: string;
        };
        expect(message).toContain('Intenta de nuevo');
        expect(message).not.toMatch(/seeder|base de datos|usuario anónimo|organización/i);
      },
    );

    it('stamps source_channel=storefront for a store even if input attempts to spoof store_panel', async () => {
      mockGlobalPrisma.stores.findUnique.mockResolvedValue(mockStore);

      const dto = {
        name: 'Cliente Tienda',
        email: 'cliente@example.com',
        subject: 'Demora en pedido',
        description: 'Mi pedido lleva varios días sin actualizar estado',
        pqr_type: 'CLAIM' as const,
        store_id: 10,
        source_channel: 'store_panel',
      };

      await service.createPublic(dto as any, '10.0.0.1');

      const createData =
        mockGlobalPrisma.support_tickets.create.mock.calls[0][0].data;
      expect(createData.source_channel).toBe(PQR_SOURCE_CHANNELS.STOREFRONT);
    });
  });

  describe('createFromStorePanel() — QUI-1271', () => {
    it('stamps source_channel=store_panel and pins tenant from server scope ignoring spoofed DTO ids', async () => {
      const dto = {
        name: 'Equipo Tienda',
        email: 'equipo@tienda.co',
        subject: 'Solicitud de soporte para tienda',
        description: 'Necesitamos revisar la configuración del módulo de pagos',
        pqr_type: 'PETITION' as const,
        store_id: 999,
        organization_id: 888,
      };

      const result = await service.createFromStorePanel(
        dto as any,
        { storeId: 10, organizationId: 6 },
        '192.168.1.5',
      );

      const createData =
        mockGlobalPrisma.support_tickets.create.mock.calls[0][0].data;
      expect(createData.organization_id).toBe(6);
      expect(createData.store_id).toBe(10);
      expect(createData.source_channel).toBe(PQR_SOURCE_CHANNELS.STORE_PANEL);
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        'pqr.created',
        expect.objectContaining({
          ticket: expect.objectContaining({
            organization_id: 6,
            store_id: 10,
            source_channel: PQR_SOURCE_CHANNELS.STORE_PANEL,
          }),
        }),
      );
      expect(result.id).toBe(101);
    });
  });

  describe('superAdminFindOne() — QUI-1271', () => {
    it('queries with buildSuperAdminPqrReadWhere() and returns store and organization info', async () => {
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 77,
        ticket_number: 'PQRS-6-00001',
        title: 'Soporte desde panel',
        description: 'Detalle suficientemente largo para el servidor',
        status: ticket_status_enum.NEW,
        category: 'PETITION',
        priority: ticket_priority_enum.P3,
        organization_id: 6,
        store_id: 10,
        source_channel: PQR_SOURCE_CHANNELS.STORE_PANEL,
        organization: { id: 6, name: 'Org Demo', slug: 'org-demo' },
        store: { id: 10, name: 'Tienda Norte', slug: 'tienda-norte' },
        assigned_to: null,
        comments: [],
        status_history: [],
        requester_first_name: 'Ana',
        requester_last_name: 'Pérez',
        requester_email: 'ana@demo.co',
        requester_phone: null,
        requester_document_type: null,
        requester_document_num: null,
        created_at: new Date('2026-12-15'),
        updated_at: new Date('2026-12-15'),
        resolved_at: null,
        closed_at: null,
        first_response_at: null,
      });

      const res = await service.superAdminFindOne(77);

      expect(mockGlobalPrisma.support_tickets.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 77,
            ...buildSuperAdminPqrReadWhere(),
          },
          include: expect.objectContaining({
            organization: { select: { id: true, name: true, slug: true } },
            store: { select: { id: true, name: true, slug: true } },
          }),
        }),
      );
      expect(res.success).toBe(true);
      expect(res.data.store).toEqual({
        id: 10,
        name: 'Tienda Norte',
        slug: 'tienda-norte',
      });
      expect(res.data.organization).toEqual({
        id: 6,
        name: 'Org Demo',
        slug: 'org-demo',
      });
    });

    it('throws SUP_PQR_003 when the id is not a PQR', async () => {
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue(null);

      await expect(service.superAdminFindOne(88)).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_003.code,
      });
    });
  });

  describe('store isolation vs super-admin scope on writes — QUI-1271', () => {
    it('store-actor writes pin organization_id and store_id so another store cannot mutate them', async () => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue(null);

      await expect(
        service.adminUpdateStatus(
          55,
          { status: ticket_status_enum.IN_PROGRESS } as any,
          20,
          'store',
        ),
      ).rejects.toMatchObject({ errorCode: ErrorCodes.SUP_PQR_003.code });

      expect(mockGlobalPrisma.support_tickets.findFirst).toHaveBeenCalledWith({
        where: {
          tags: { has: 'pqr' },
          organization_id: 6,
          store_id: 10,
          id: 55,
        },
      });
    });

    it('platform-actor status update uses buildSuperAdminPqrReadWhere() to follow up store-panel PQRs across orgs', async () => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 77,
        ticket_number: 'PQRS-6-00001',
        description: 'Detalle de solicitud de tienda',
        store_id: 10,
        source_channel: PQR_SOURCE_CHANNELS.STORE_PANEL,
        status: ticket_status_enum.NEW,
        first_response_at: null,
        requester_email: 'ana@demo.co',
        requester_first_name: 'Ana',
        requester_last_name: 'Pérez',
      });
      mockGlobalPrisma.support_tickets.update.mockResolvedValue({
        id: 77,
        ticket_number: 'PQRS-6-00001',
        title: 'Soporte',
        status: ticket_status_enum.IN_PROGRESS,
        category: 'PETITION',
        priority: ticket_priority_enum.P3,
        created_at: new Date(),
        updated_at: new Date(),
      });
      mockGlobalPrisma.support_status_history.create.mockResolvedValue({});

      const res = await service.adminUpdateStatus(
        77,
        { status: ticket_status_enum.IN_PROGRESS } as any,
        1,
        'platform',
      );

      expect(mockGlobalPrisma.support_tickets.findFirst).toHaveBeenCalledWith({
        where: {
          ...buildSuperAdminPqrReadWhere(),
          id: 77,
        },
      });
      expect(res.success).toBe(true);
    });
  });

  describe('findByTicketNumberPublic()', () => {
    it('returns sanitized public PQR view for a platform ticket', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 50,
        ticket_number: 'PQRS-1-00001',
        title: 'Garantía de producto',
        status: ticket_status_enum.IN_PROGRESS,
        category: 'CLAIM',
        priority: ticket_priority_enum.P2,
        organization_id: 1,
        created_at: new Date('2026-09-01'),
        updated_at: new Date('2026-09-02'),
        resolved_at: null,
        closed_at: null,
        comments: [
          {
            id: 1,
            content: 'Estamos revisando su caso con el almacén.',
            author_name: 'Soporte Vendix',
            author_type: 'admin',
            created_at: new Date('2026-09-02'),
          },
        ],
      });

      const result = await service.findByTicketNumberPublic('PQRS-1-00001');

      expect(mockGlobalPrisma.organizations.findFirst).toHaveBeenCalledWith({
        where: { is_platform: true },
        select: { id: true },
      });
      expect(mockGlobalPrisma.support_tickets.findFirst).toHaveBeenCalledWith({
        where: {
          ticket_number: 'PQRS-1-00001',
          tags: { has: 'pqr' },
        },
        select: expect.any(Object),
      });

      expect(result).toEqual({
        ticket_number: 'PQRS-1-00001',
        title: 'Garantía de producto',
        status: ticket_status_enum.IN_PROGRESS,
        pqr_type: 'CLAIM',
        priority: ticket_priority_enum.P2,
        created_at: new Date('2026-09-01'),
        updated_at: new Date('2026-09-02'),
        resolved_at: null,
        closed_at: null,
        public_responses: [
          {
            id: 1,
            content: 'Estamos revisando su caso con el almacén.',
            author_name: 'Soporte Vendix',
            author_type: 'admin',
            created_at: new Date('2026-09-02'),
          },
        ],
      });
    });

    it('throws SUP_PQR_003 when ticket does not exist or lacks pqr tag', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue(null);

      await expect(service.findByTicketNumberPublic('NON-EXISTENT')).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_003.code,
      });
    });

    it('throws SUP_PQR_003 for a store ticket even when it exists (ADR-05)', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 51,
        ticket_number: 'PQRS-6-00001',
        title: 'Pedido incompleto',
        status: ticket_status_enum.NEW,
        category: 'CLAIM',
        priority: ticket_priority_enum.P3,
        organization_id: 6,
        created_at: new Date('2026-09-03'),
        updated_at: new Date('2026-09-03'),
        resolved_at: null,
        closed_at: null,
        comments: [],
      });

      await expect(service.findByTicketNumberPublic('PQRS-6-00001')).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_003.code,
      });
    });
  });

  describe('adminFindAll() — multi-tenant scoping', () => {
    it('scopes queries by both organization_id and store_id when store context is present', async () => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);

      mockGlobalPrisma.support_tickets.count.mockResolvedValue(1);
      mockGlobalPrisma.support_tickets.findMany.mockResolvedValue([
        {
          id: 101,
          ticket_number: 'PQRS-6-00002',
          title: 'Pedido incompleto',
          description: 'Falta un producto',
          status: ticket_status_enum.NEW,
          category: 'CLAIM',
          priority: ticket_priority_enum.P3,
          store_id: 10,
          organization_id: 6,
          created_at: new Date(),
          updated_at: new Date(),
          assigned_to: null,
        },
      ]);

      const result = await service.adminFindAll({ page: 1, limit: 20 });

      expect(mockGlobalPrisma.support_tickets.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tags: { has: 'pqr' },
            organization_id: 6,
            store_id: 10,
          }),
        }),
      );

      expect(result.success).toBe(true);
      expect(result.data.length).toBe(1);
      expect(result.meta.total).toBe(1);
    });

    it('scopes queries by organization_id only when store context is absent (org-admin)', async () => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(undefined);

      mockGlobalPrisma.support_tickets.count.mockResolvedValue(2);
      mockGlobalPrisma.support_tickets.findMany.mockResolvedValue([]);

      await service.adminFindAll({ page: 1, limit: 20 });

      expect(mockGlobalPrisma.support_tickets.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tags: { has: 'pqr' },
            organization_id: 6,
          },
        }),
      );
    });
  });

  /**
   * B3 — `PATCH /store/support/pqr/:id` cannot plant Vex capability tags on a
   * PQR (nor drop ones a ticket already has): those belong to the capability
   * flow, and a planted key would collect other stores' votes.
   */
  describe('adminUpdate() — B3 etiquetas reservadas de capacidad', () => {
    it('descarta vex-capability-request, capability:<clave> y capability-vote:<hmac>', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 10,
        organization_id: 6,
      } as any);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 50,
        tags: ['pqr', 'complaint'],
      });
      mockGlobalPrisma.support_tickets.update.mockImplementation(
        async ({ data }: any) => ({
          id: 50,
          ticket_number: 'PQR-6-0001',
          category: 'COMPLAINT',
          status: 'OPEN',
          priority: 'P3',
          created_at: new Date(),
          updated_at: new Date(),
          ...data,
        }),
      );

      await service.adminUpdate(
        50,
        {
          tags: [
            'pqr',
            'vex-capability-request',
            'capability:storefront-cart-button-color',
            'capability-vote:abc',
            'seguimiento',
          ],
        } as any,
        11,
      );

      expect(
        mockGlobalPrisma.support_tickets.update.mock.calls[0][0].data.tags,
      ).toEqual(['pqr', 'seguimiento']);
    });

    it('sin tags en el DTO no toca las etiquetas', async () => {
      mockGlobalPrisma.organizations.findFirst.mockResolvedValue(mockPlatformOrg);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 10,
        organization_id: 6,
      } as any);
      mockGlobalPrisma.support_tickets.findFirst.mockResolvedValue({
        id: 50,
        tags: ['pqr'],
      });
      mockGlobalPrisma.support_tickets.update.mockImplementation(
        async ({ data }: any) => ({ id: 50, ticket_number: 'PQR-6-0001', ...data }),
      );

      await service.adminUpdate(50, { priority: 'P2' } as any, 11);

      expect(
        mockGlobalPrisma.support_tickets.update.mock.calls[0][0].data.tags,
      ).toBeUndefined();
    });
  });
});

describe('QUI-1271 r1 · el superadmin ve todas las PQRS', () => {
  const baseTicket = {
    id: 80,
    ticket_number: 'PQRS-6-00080',
    title: 'Pedido incompleto',
    description: 'Detalle suficientemente largo para el servidor',
    status: ticket_status_enum.NEW,
    category: 'CLAIM',
    priority: ticket_priority_enum.P3,
    organization_id: 6,
    store_id: 10 as number | null,
    source_channel: 'storefront',
    comments: [] as unknown[],
    status_history: [],
  };
  const note = (id: number, author_type: string, is_internal = true) => ({
    id,
    author_type,
    is_internal,
    content: `c${id}`,
  });

  function build(ticket: Record<string, unknown> | null) {
    const prisma = {
      support_tickets: {
        findFirst: jest.fn().mockResolvedValue(ticket),
        update: jest.fn(),
      },
      support_comments: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      support_status_history: { create: jest.fn() },
      users: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const events = { emit: jest.fn() };
    return {
      prisma,
      events,
      service: new PqrService(prisma as never, events as never),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it('el filtro de lectura no excluye ninguna tienda ni canal', () => {
    expect(buildSuperAdminPqrReadWhere()).toEqual({ tags: { has: 'pqr' } });
  });

  it.each([
    ['store_panel', 10, 'store'],
    ['storefront', 10, 'customer'],
    ['public_form', null, 'platform'],
    // Antes del cambio ambas se guardaban igual: no se inventa el origen.
    ['public_form', 10, 'unknown'],
    ['web', 10, 'unknown'],
  ])('origen de %s con tienda %s: %s', (source_channel, store_id, origin) => {
    expect(resolvePqrSenderOrigin({ source_channel, store_id })).toBe(origin);
  });

  it.each([
    ['storefront', 'customer', false],
    ['public_form', 'unknown', false],
    ['store_panel', 'store', true],
  ])('abre el detalle de %s: origen %s, puede responder %s', async (source_channel, origin, canReply) => {
    const { service } = build({ ...baseTicket, source_channel });
    const { data } = await service.superAdminFindOne(80);
    expect(data.sender_origin).toBe(origin);
    expect(data.can_reply).toBe(canReply);
  });

  describe.each(['storefront', 'public_form'])('%s de una tienda es de solo lectura para Vendix', (source_channel) => {
    it.each<[string, (s: PqrService) => Promise<unknown>]>([
      ['comentar', (s) => s.adminAddComment(80, { content: 'Hola', is_internal: true } as never, 1, 'platform')],
      ['editar un comentario', (s) => s.adminUpdateComment(80, 5, 'Hola', 1, 'platform')],
      ['cambiar el estado', (s) => s.adminUpdateStatus(80, { status: 'CLOSED' } as never, 1, 'platform')],
      ['asignar', (s) => s.adminAssign(80, { assigned_to_user_id: 1 } as never, 1, 'platform')],
      ['editar el contenido', (s) => s.editContent(80, { title: 'Otro' }, 1, { actor: 'platform', bypassStatusGuard: true })],
    ])('no puede %s', async (_name, write) => {
      const { service, prisma, events } = build({ ...baseTicket, source_channel });
      await expect(write(service)).rejects.toMatchObject({
        errorCode: ErrorCodes.SUP_PQR_004.code,
      });
      expect(prisma.support_tickets.update).not.toHaveBeenCalled();
      expect(prisma.support_comments.create).not.toHaveBeenCalled();
      expect(prisma.support_comments.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('notas internas: nunca pasan al otro lado', () => {
    const comments = [
      note(1, 'store_admin'),
      note(2, 'platform_admin'),
      note(3, 'store_admin', false),
      note(4, 'platform_admin', false),
      note(5, 'admin'),
    ];
    const ids = (list: unknown[]) => (list as { id: number }[]).map((c) => c.id);

    it.each(['store_panel', 'storefront'])('el superadmin no recibe las de la tienda (%s)', async (source_channel) => {
      const { service, prisma } = build({ ...baseTicket, source_channel, comments });
      const { data } = await service.superAdminFindOne(80);
      expect(ids(data.comments)).toEqual([2, 3, 4]);
      expect(
        prisma.support_tickets.findFirst.mock.calls[0][0].include.comments.where,
      ).toEqual(buildVisibleCommentsWhere('platform'));
    });

    it('la tienda no recibe las de Vendix', async () => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      const { service, prisma } = build({ ...baseTicket, source_channel: 'store_panel', comments });
      const { data } = await service.adminFindOne(80);
      expect(ids(data.comments)).toEqual([1, 3, 4, 5]);
      expect(
        prisma.support_tickets.findFirst.mock.calls[0][0].include.comments.where,
      ).toEqual(buildVisibleCommentsWhere('store'));
    });

    it('nota antigua sin lado: Vendix solo la lee sin tienda; la tienda, nunca la de un superadmin', () => {
      expect(filterVisibleCommentsForActor([note(5, 'admin')], 'platform', null)).toHaveLength(1);
      expect(filterVisibleCommentsForActor([note(5, 'admin')], 'platform', 10)).toHaveLength(0);
      expect(buildVisibleCommentsWhere('store').OR).toContainEqual({
        author_type: 'admin',
        author: {
          user_roles: {
            none: { roles: { name: { in: ['super_admin', 'SUPER_ADMIN'] } } },
          },
        },
      });
      expect(buildVisibleCommentsWhere('platform').OR).toContainEqual({
        author_type: 'admin',
        ticket: { store_id: null },
      });
    });

    it.each([
      ['store', 'store_admin'],
      ['platform', 'platform_admin'],
    ] as const)('una nota escrita desde %s se guarda como %s', async (actor, author_type) => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      const { service, prisma } = build({ ...baseTicket, source_channel: 'store_panel' });
      await service.adminAddComment(80, { content: 'Nota', is_internal: true } as never, 1, actor);
      expect(prisma.support_comments.create.mock.calls[0][0].data).toMatchObject({
        is_internal: true,
        author_type,
      });
    });
  });

  describe('historial: el motivo, las notas y la persona no pasan al otro lado', () => {
    const created_at = new Date('2026-12-15T10:00:00Z');
    const row = (
      id: number,
      author: { role: string; organization_id: number } | null,
    ) => ({
      id,
      ticket_id: 80,
      old_status: 'NEW',
      new_status: 'OPEN',
      change_reason: `motivo ${id}`,
      change_notes: `notas ${id}`,
      changed_by_user_id: author ? id : null,
      created_at,
      changed_by: author && {
        id,
        email: `persona${id}@example.com`,
        first_name: 'Persona',
        last_name: String(id),
        organization_id: author.organization_id,
        user_roles: [{ roles: { name: author.role } }],
      },
    });
    const VENDIX = 1;
    const STORE = 2;
    const DELETED = 3;
    const OTHER_ORG = 4;
    const status_history = [
      row(VENDIX, { role: 'super_admin', organization_id: 1 }),
      row(STORE, { role: 'manager', organization_id: 6 }),
      row(DELETED, null),
      row(OTHER_ORG, { role: 'manager', organization_id: 1 }),
    ];

    const read = async (actor: 'store' | 'platform', store_id: number | null = 10) => {
      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(6);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      const { service } = build({
        ...baseTicket,
        store_id,
        source_channel: 'store_panel',
        status_history,
      });
      const { data } =
        actor === 'store'
          ? await service.adminFindOne(80)
          : await service.superAdminFindOne(80);
      return data.status_history;
    };

    it.each([
      ['store', STORE],
      ['platform', VENDIX],
    ] as const)('%s solo lee el detalle de sus cambios y ve los demás sin él', async (actor, ownId) => {
      const history = await read(actor);
      expect(history).toHaveLength(status_history.length);
      for (const h of history) {
        // The change and its date always reach both sides.
        expect(h).toMatchObject({ old_status: 'NEW', new_status: 'OPEN', created_at });
        if (h.id === ownId) {
          expect(h.change_reason).toBe(`motivo ${ownId}`);
          expect(h.change_notes).toBe(`notas ${ownId}`);
          expect(h.changed_by).toEqual({
            id: ownId,
            email: `persona${ownId}@example.com`,
            first_name: 'Persona',
            last_name: String(ownId),
          });
        } else {
          expect(h).toMatchObject({
            change_reason: null,
            change_notes: null,
            changed_by_user_id: null,
            changed_by: null,
          });
        }
      }
    });

    it('en una PQRS sin tienda Vendix lee todo el historial', async () => {
      const history = await read('platform', null);
      expect(history.map((h) => h.change_reason)).toEqual(
        status_history.map((h) => h.change_reason),
      );
    });
  });
});
