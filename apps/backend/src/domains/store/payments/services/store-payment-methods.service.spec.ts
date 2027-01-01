import { Test, TestingModule } from '@nestjs/testing';
import { StorePaymentMethodsService } from '../services/store-payment-methods.service';
import { PaymentEncryptionService } from './payment-encryption.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';

describe('StorePaymentMethodsService', () => {
  let service: StorePaymentMethodsService;
  let prisma: StorePrismaService;

  const mockStorePaymentMethod = {
    id: 1,
    store_id: 1,
    system_payment_method_id: 1,
    display_name: 'Stripe',
    state: 'enabled',
    display_order: 0,
    created_at: new Date(),
    updated_at: new Date(),
    system_payment_method: {
      id: 1,
      name: 'Stripe',
      type: 'card',
      is_active: true,
    },
  };

  const mockUser = {
    id: 1,
    email: 'admin@example.com',
    roles: ['super_admin'],
  };

  const mockSystemPaymentMethod = {
    id: 1,
    name: 'Stripe',
    type: 'card',
    is_active: true,
  };

  const mockPrismaService = {
    store_payment_methods: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    system_payment_methods: {
      findUnique: jest.fn(),
    },
    store_users: {
      findFirst: jest.fn(),
    },
    stores: {
      findUnique: jest.fn(),
    },
    bank_accounts: {
      findMany: jest.fn(),
    },
    // enableForStore checks for an existing row through `withoutScope()`: the
    // store filter would hide a row belonging to the very store being enabled
    // when the ALS context has not been established yet. The mock exposes the
    // same model doubles so the tests' spies still govern that read.
    withoutScope() {
      return {
        store_payment_methods: this.store_payment_methods,
        system_payment_methods: this.system_payment_methods,
      };
    },
    // Mock scopedClient getter
    get scopedClient() {
      return {
        store_payment_methods: this.store_payment_methods,
      };
    },
    // Mock baseClient getter
    get baseClient() {
      return {
        system_payment_methods: this.system_payment_methods,
      };
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StorePaymentMethodsService,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        // encryptConfig/decryptConfig are identity here: these tests assert the
        // CRUD contract, not the cipher (EncryptionService owns that, with its
        // own key-cascade tests). maskConfig returns the config untouched so a
        // response assertion can still see the fields it expects.
        {
          provide: PaymentEncryptionService,
          useValue: {
            encryptConfig: jest.fn((cfg) => cfg),
            decryptConfig: jest.fn((cfg) => cfg),
            maskConfig: jest.fn((cfg) => cfg),
          },
        },
      ],
    }).compile();

    service = module.get<StorePaymentMethodsService>(
      StorePaymentMethodsService,
    );
    prisma = module.get<StorePrismaService>(StorePrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getEnabledForStore', () => {
    it('should return store payment methods', async () => {
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findMany')
        .mockResolvedValue([mockStorePaymentMethod]);
      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });

      const result = await service.getEnabledForStore();

      expect(result).toEqual([mockStorePaymentMethod]);
    });
  });

  describe('enableForStore', () => {
    // enableForStore is a WRITE: it takes the tenant from the ALS context rather
    // than a parameter, so without a context it throws Forbidden before any
    // business rule runs. Each case here asserts a rule, so the context is
    // established first.
    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1 } as any);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should enable a payment method for a store', async () => {
      const enableDto = {
        display_name: 'Stripe Custom',
      };

      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });
      jest
        .spyOn(mockPrismaService.system_payment_methods, 'findUnique')
        .mockResolvedValue(mockSystemPaymentMethod);
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findFirst')
        .mockResolvedValue(null); // Not already enabled
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'create')
        .mockResolvedValue(mockStorePaymentMethod);

      const result = await service.enableForStore(1, enableDto);

      expect(result).toEqual(mockStorePaymentMethod);
    });

    it('should throw BadRequestException if system method not found', async () => {
      const enableDto = {};

      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });
      jest
        .spyOn(mockPrismaService.system_payment_methods, 'findUnique')
        .mockResolvedValue(null);

      try {
        await service.enableForStore(999, enableDto);
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
      }
    });

    it('should throw BadRequestException if already enabled', async () => {
      const enableDto = {};

      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });
      jest
        .spyOn(mockPrismaService.system_payment_methods, 'findUnique')
        .mockResolvedValue(mockSystemPaymentMethod);
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findFirst')
        .mockResolvedValue(mockStorePaymentMethod);

      try {
        await service.enableForStore(1, enableDto);
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
      }
    });
  });

  describe('updateStoreMethod', () => {
    it('should update a store payment method', async () => {
      const updateDto = { display_name: 'Stripe Updated' };
      const updatedMethod = { ...mockStorePaymentMethod, ...updateDto };

      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findFirst')
        .mockResolvedValue(mockStorePaymentMethod);
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'update')
        .mockResolvedValue(updatedMethod);

      const result = await service.updateStoreMethod(1, updateDto);

      expect(result).toEqual(updatedMethod);
    });
  });

  describe('removeFromStore', () => {
    it('should delete a store payment method', async () => {
      jest
        .spyOn(mockPrismaService.store_users, 'findFirst')
        .mockResolvedValue({ id: 1 });
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findFirst')
        .mockResolvedValue({
          ...mockStorePaymentMethod,
          _count: { payments: 0 },
        });
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'delete')
        .mockResolvedValue(mockStorePaymentMethod);

      const result = await service.removeFromStore(1);

      expect(result).toEqual({
        success: true,
        message: 'Payment method removed from store',
      });
    });

    it('uno ya usado no se quita, y lo dice en español', async () => {
      jest
        .spyOn(mockPrismaService.store_payment_methods, 'findFirst')
        .mockResolvedValue({ ...mockStorePaymentMethod, _count: { payments: 3 } });
      const remove = jest.spyOn(mockPrismaService.store_payment_methods, 'delete');
      remove.mockClear();

      await expect(service.removeFromStore(1)).rejects.toThrow(
        'Ese método de pago ya se usó en 3 pago(s) y no se puede quitar. Desactívalo.',
      );
      expect(remove).not.toHaveBeenCalled();
    });
  });

  describe('bank_transfer store availability filtering & validation (QUI-1061)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 20, organization_id: 1 } as any);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('getEnabledForStore removes bank_transfer accounts no longer assigned to the store while preserving legacy entries', async () => {
      mockPrismaService.store_payment_methods.findMany.mockResolvedValue([
        {
          id: 5,
          store_id: 20,
          display_name: 'Transferencia',
          state: 'enabled',
          custom_config: {
            accounts: [
              { id: 101, bank_name: 'Bancolombia', account_number: '111' },
              { id: 202, bank_name: 'Davivienda', account_number: '222' },
              { bank_name: 'Nequi Legacy', account_number: '300111', legacy: true },
            ],
          },
          system_payment_method: {
            id: 2,
            name: 'Transferencia',
            type: 'bank_transfer',
            is_active: true,
          },
        },
      ]);
      mockPrismaService.bank_accounts.findMany.mockResolvedValue([{ id: 101 }]);

      const result = await service.getEnabledForStore();

      expect(mockPrismaService.bank_accounts.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: [101, 202] },
          organization_id: 1,
          status: 'active',
          OR: [
            { store_id: 20 },
            { store_id: null, available_in_all_stores: true },
            { store_id: null, store_assignments: { some: { store_id: 20 } } },
          ],
        },
        select: { id: true },
      });
      expect((result[0].custom_config as any).accounts).toEqual([
        { id: 101, bank_name: 'Bancolombia', account_number: '111' },
        { bank_name: 'Nequi Legacy', account_number: '300111', legacy: true },
      ]);
    });

    it('updateStoreMethod rejects bank_account_id not assigned to the store', async () => {
      mockPrismaService.store_payment_methods.findFirst.mockResolvedValue({
        id: 5,
        store_id: 20,
        system_payment_method: { id: 2, type: 'bank_transfer', is_active: true },
      });
      mockPrismaService.bank_accounts.findMany.mockResolvedValue([]);

      await expect(
        service.updateStoreMethod(5, {
          custom_config: {
            accounts: [
              { id: 999, bank_name: 'Ajena', account_number: '999-000' },
            ],
          },
        }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.BANK_ACCOUNT_NOT_ASSIGNED_TO_STORE.code,
      });
      expect(mockPrismaService.store_payment_methods.update).not.toHaveBeenCalled();
    });

    it('enableForStore rejects bank_account_id not assigned to the store', async () => {
      mockPrismaService.system_payment_methods.findUnique.mockResolvedValue({
        id: 2,
        name: 'Transferencia',
        type: 'bank_transfer',
        is_active: true,
        requires_config: true,
      });
      mockPrismaService.store_payment_methods.findFirst.mockResolvedValue(null);
      mockPrismaService.bank_accounts.findMany.mockResolvedValue([]);

      await expect(
        service.enableForStore(2, {
          custom_config: {
            accounts: [
              { id: 999, bank_name: 'Ajena', account_number: '999-000' },
            ],
          },
        }),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.BANK_ACCOUNT_NOT_ASSIGNED_TO_STORE.code,
      });
      expect(mockPrismaService.store_payment_methods.create).not.toHaveBeenCalled();
    });

    it('getEnabledForStore and findOne preserve record properties (e.g. id) for non-bank_transfer methods such as Wompi', async () => {
      const wompiRecord = {
        id: 42,
        store_id: 20,
        display_name: 'Wompi',
        state: 'enabled',
        custom_config: { public_key: 'pub_test_123' },
        system_payment_method: {
          id: 7,
          name: 'Wompi',
          type: 'wompi',
          is_active: true,
        },
      };
      mockPrismaService.store_payment_methods.findMany.mockResolvedValue([
        wompiRecord,
      ]);
      mockPrismaService.store_payment_methods.findUnique.mockResolvedValue(
        wompiRecord,
      );

      const enabled = await service.getEnabledForStore();
      const wompiMethod = enabled.find(
        (m) => m.system_payment_method?.type === 'wompi',
      );
      expect(wompiMethod).toBeDefined();
      const enabledId: number = wompiMethod!.id;
      expect(enabledId).toBe(42);

      const single = await service.findOne(42);
      const singleId: number = single.id;
      expect(singleId).toBe(42);
      expect(single.display_name).toBe('Wompi');
    });
  });

  describe('pasarelas conectadas en Conectores (QUI-1405)', () => {
    const wompi = (custom_config: unknown, state = 'disabled') => ({
      id: 42,
      state,
      custom_config,
      system_payment_method: { id: 7, type: 'wompi', is_active: true },
    });
    const KEYS = {
      public_key: 'pub_test_1',
      private_key: 'prv_test_1',
      events_secret: 'e',
      integrity_secret: 'i',
      environment: 'SANDBOX',
    };
    const as = (permissions: string[]) =>
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1, permissions } as any);

    afterEach(() => jest.restoreAllMocks());

    it('solo quien configura pagos recibe las llaves; los demás saben que está conectada', async () => {
      mockPrismaService.store_payment_methods.findMany.mockResolvedValue([wompi(KEYS)]);
      as([]);
      const [hidden] = await service.getEnabledForStore();
      expect(hidden).toMatchObject({ custom_config: null, gateway_connected: true });
      as(['store:payment_methods:manage']);
      const [shown] = await service.getEnabledForStore();
      expect(shown).toMatchObject({ custom_config: KEYS, gateway_connected: true });
    });

    it('no se activa sin conexión; conectada, sí', async () => {
      as(['store:payment_methods:manage']);
      const { update, findFirst, findUnique } = mockPrismaService.store_payment_methods;
      update.mockReset().mockResolvedValue(wompi({ ...KEYS, previous_keys: [KEYS] }));
      const found = (row: unknown) => {
        findFirst.mockResolvedValue(row);
        findUnique.mockResolvedValue(row);
      };
      found(wompi(null, 'requires_configuration'));
      await expect(service.reEnableForStore(42)).rejects.toThrow('Conecta Wompi');
      expect(update).not.toHaveBeenCalled();
      found(wompi(KEYS));
      expect((await service.reEnableForStore(42)).custom_config).toEqual(KEYS);
      expect(update).toHaveBeenCalledTimes(1);
      expect((await service.disableForStore(42)).custom_config).toEqual(KEYS);
    });

    it('las llaves no se guardan por aquí ni se muestran las de la cuenta anterior', async () => {
      as(['store:payment_methods:manage']);
      const { update, findFirst, findMany } = mockPrismaService.store_payment_methods;
      update.mockReset();
      findFirst.mockResolvedValue(wompi(KEYS));
      await expect(service.updateStoreMethod(42, { custom_config: KEYS } as any)).rejects.toThrow('Conectores');
      mockPrismaService.system_payment_methods.findUnique.mockResolvedValue({ id: 9, type: 'wompi', is_active: true });
      await expect(service.enableForStore(9, { custom_config: KEYS } as any)).rejects.toThrow('Conectores');
      expect(update).not.toHaveBeenCalled();
      findMany.mockResolvedValue([wompi({ ...KEYS, previous_keys: [{ ...KEYS, replaced_at: '2026-12-20' }] })]);
      const [shown] = await service.getEnabledForStore();
      expect(shown.custom_config).toEqual(KEYS);
    });
  });
});
