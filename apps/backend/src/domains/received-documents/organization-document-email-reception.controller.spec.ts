// The SQS SDK is not needed by controller metadata/routing tests.
jest.mock('@aws-sdk/client-sqs', () => ({}), { virtual: true });

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { OrganizationDocumentEmailReceptionController } from './organization-document-email-reception.controller';

const READ_CONTEXT = {
  organization_id: 3,
  accounting_entity_id: 8,
  store_id: 21,
  actor_id: 55,
  is_organization: true,
  fiscal_scope: 'ORGANIZATION',
};

function build(opts: { suspendedStores?: number[] } = {}) {
  const inboxes = {
    status: jest.fn().mockResolvedValue({ state: 'ok' }),
    configuration: jest.fn().mockResolvedValue({}),
    activate: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
    rotateAddress: jest.fn().mockResolvedValue({}),
  };
  const history = {
    list: jest.fn().mockResolvedValue({ data: [], total: 0, page: 1, limit: 25 }),
    detail: jest.fn().mockResolvedValue({ id: 5 }),
    retry: jest.fn().mockResolvedValue({}),
    discard: jest.fn().mockResolvedValue({}),
  };
  const gmail = { current: jest.fn().mockResolvedValue({}) };
  const contexts = { resolveOrganizationRead: jest.fn().mockResolvedValue(READ_CONTEXT) };
  const responses = {
    success: jest.fn((d) => d),
    updated: jest.fn((d) => d),
    paginated: jest.fn((d) => d),
  };
  const orgPrisma = {
    stores: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.organization_id === 3 && where.id === 21 ? { id: 21 } : null,
      ),
    },
  };
  const storeGate = {
    assertStoreOperable: jest.fn(async (id: number) => {
      if ((opts.suspendedStores ?? []).includes(id)) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_004);
      }
    }),
  };
  const controller = new OrganizationDocumentEmailReceptionController(
    inboxes as any,
    contexts as any,
    responses as any,
    orgPrisma as any,
    storeGate as any,
  );
  (controller as any).gmail = gmail;
  (controller as any).history = history;
  return { controller, inboxes, history, gmail, contexts, orgPrisma, storeGate };
}

const perms = (name: keyof OrganizationDocumentEmailReceptionController) =>
  Reflect.getMetadata(PERMISSIONS_KEY, OrganizationDocumentEmailReceptionController.prototype[name]);

describe('OrganizationDocumentEmailReceptionController', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(3);
  });
  afterEach(() => jest.restoreAllMocks());

  it('passes the chosen store context as a store-shaped context to the services', async () => {
    const { controller, inboxes, history, contexts } = build();
    await controller.status({ store_id: 21 });
    expect(contexts.resolveOrganizationRead).toHaveBeenCalledWith(21);
    expect(inboxes.status).toHaveBeenCalledWith({ ...READ_CONTEXT, is_organization: false });
    await controller.messages({ store_id: 21, page: 1, limit: 25, view: 'not_processed', archived: false });
    expect(history.list).toHaveBeenCalledWith(
      { ...READ_CONTEXT, is_organization: false },
      { page: 1, limit: 25, view: 'not_processed', archived: false },
    );
  });

  it('rejects a missing store_id with a Spanish 400 on reads and writes', async () => {
    const { controller, inboxes } = build();
    await expect(controller.status({})).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller.activate({ consent: true, policy_version: 'v1' }, {})).rejects.toThrow(/establecimiento/);
    expect(inboxes.activate).not.toHaveBeenCalled();
  });

  it('answers 404 for a store of another organization without revealing it', async () => {
    const { controller, contexts, history, orgPrisma } = build();
    await expect(controller.message(5, { store_id: 99 })).rejects.toMatchObject({ status: 404 });
    expect(orgPrisma.stores.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 99, organization_id: 3, is_active: true } }),
    );
    expect(contexts.resolveOrganizationRead).not.toHaveBeenCalled();
    expect(history.detail).not.toHaveBeenCalled();
  });

  it('keeps other forbidden errors untouched', async () => {
    const { controller, contexts } = build();
    contexts.resolveOrganizationRead.mockRejectedValue(new ForbiddenException('La organización autenticada no está activa.'));
    await expect(controller.status({ store_id: 21 })).rejects.toMatchObject({ status: 403 });
  });

  describe('B2 · subscription gate of the chosen store (P1-1)', () => {
    it('activate, rotate address and retry answer the store 403 when its subscription is blocked', async () => {
      const { controller, inboxes, history } = build({ suspendedStores: [21] });
      const q = { store_id: 21 };
      for (const call of [
        () => controller.activate({ consent: true, policy_version: 'v1' } as any, q),
        () => controller.rotate({} as any, q),
        () => controller.retryMessage(5, {} as any, q),
      ]) {
        await expect(call()).rejects.toMatchObject({ status: 403, errorCode: 'SUBSCRIPTION_004' });
      }
      expect(inboxes.activate).not.toHaveBeenCalled();
      expect(inboxes.rotateAddress).not.toHaveBeenCalled();
      expect(history.retry).not.toHaveBeenCalled();
    });

    it('reads, switching the inbox configuration and discarding stay open, like the store panel', async () => {
      const { controller, inboxes, history, storeGate } = build({ suspendedStores: [21] });
      const q = { store_id: 21 };
      await controller.status(q);
      await controller.messages({ ...q, page: 1, limit: 25 } as any);
      await controller.update({ enabled: false } as any, q);
      await controller.discardMessage(5, {} as any, q);
      expect(inboxes.update).toHaveBeenCalled();
      expect(history.discard).toHaveBeenCalled();
      expect(storeGate.assertStoreOperable).not.toHaveBeenCalled();
    });

    it('an operable store writes normally and the gate is asked for that store', async () => {
      const { controller, inboxes, storeGate } = build();
      await controller.activate({ consent: true, policy_version: 'v1' } as any, { store_id: 21 });
      expect(storeGate.assertStoreOperable).toHaveBeenCalledWith(21);
      expect(inboxes.activate).toHaveBeenCalled();
    });

    it('a store of another organization stays a 404: the gate never reveals it', async () => {
      const { controller, storeGate } = build({ suspendedStores: [99] });
      await expect(controller.activate({ consent: true, policy_version: 'v1' } as any, { store_id: 99 })).rejects.toMatchObject({ status: 404 });
      expect(storeGate.assertStoreOperable).not.toHaveBeenCalled();
    });
  });

  it('uses the exact organization permission names', () => {
    expect(perms('status')).toEqual(['organization:invoicing:received:read']);
    expect(perms('messages')).toEqual(['organization:invoicing:received:read']);
    expect(perms('configuration')).toEqual(['organization:invoicing:received:connections:configure']);
    expect(perms('activate')).toEqual(['organization:invoicing:received:connections:configure']);
    expect(perms('discardMessage')).toEqual(['organization:invoicing:received:connections:configure']);
    expect(perms('retryMessage')).toEqual(['organization:invoicing:received:connections:sync']);
  });
});
