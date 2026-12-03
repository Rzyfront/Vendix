import { ErrorCodes } from '@common/errors';
import {
  SubscriptionTermsService,
  TERMS_NOT_ACCEPTED_MESSAGE,
  TERMS_OUTDATED_MESSAGE,
  hashTermsText,
} from './subscription-terms.service';
import { DEFAULT_TERMS_TEXT } from '../../../superadmin/subscriptions/utils/plan-terms.util';

describe('SubscriptionTermsService.assertAndRecordAcceptance', () => {
  let prisma: any;
  let service: SubscriptionTermsService;

  const base = {
    planId: 7,
    storeId: 3,
    organizationId: 2,
    userId: 11,
  };

  beforeEach(() => {
    prisma = {
      subscription_plans: { findUnique: jest.fn() },
      subscription_terms_acceptances: {
        create: jest.fn().mockResolvedValue({ id: 99, terms_version: 2 }),
      },
    };
    service = new SubscriptionTermsService(prisma);
  });

  it.each([null, '', '   '])(
    'plan with default terms (%p) and a commit without terms fields (cached client) ⇒ passes and records an implicit acceptance',
    async (text) => {
      prisma.subscription_plans.findUnique.mockResolvedValue({
        id: 7,
        terms_text: text,
        terms_version: 0,
      });
      prisma.subscription_terms_acceptances.create.mockResolvedValue({
        id: 101,
        terms_version: 0,
      });

      const result = await service.assertAndRecordAcceptance({
        ...base,
        accepted: undefined,
        version: undefined,
      });

      expect(result).toEqual({ id: 101, terms_version: 0, implicit: true });
      expect(prisma.subscription_terms_acceptances.create).toHaveBeenCalledWith({
        data: {
          plan_id: 7,
          store_id: 3,
          organization_id: 2,
          user_id: 11,
          terms_version: 0,
          terms_hash: hashTermsText(DEFAULT_TERMS_TEXT),
        },
        select: { id: true, terms_version: true },
      });
    },
  );

  it('plan with default terms and an explicit `terms_accepted: false` ⇒ still rejected', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: null,
      terms_version: 0,
    });

    await expect(
      service.assertAndRecordAcceptance({
        ...base,
        accepted: false,
        version: undefined,
      }),
    ).rejects.toMatchObject({ message: TERMS_NOT_ACCEPTED_MESSAGE });
    expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
  });

  it('plan with its own terms and a commit without terms fields ⇒ rejected, nothing recorded', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: 'Términos propios',
      terms_version: 1,
    });

    await expect(
      service.assertAndRecordAcceptance({
        ...base,
        accepted: undefined,
        version: undefined,
      }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.SUBSCRIPTION_VALIDATION.code,
      message: TERMS_NOT_ACCEPTED_MESSAGE,
    });
    expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
  });

  it('accepting the default terms records the hash of the default text', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: null,
      terms_version: 0,
    });
    prisma.subscription_terms_acceptances.create.mockResolvedValue({
      id: 100,
      terms_version: 0,
    });

    const result = await service.assertAndRecordAcceptance({
      ...base,
      accepted: true,
      version: 0,
    });

    expect(result).toEqual({ id: 100, terms_version: 0, implicit: false });
    expect(prisma.subscription_terms_acceptances.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          terms_version: 0,
          terms_hash: hashTermsText(DEFAULT_TERMS_TEXT),
        }),
      }),
    );
  });

  it('unknown plan ⇒ null, nothing recorded (the caller 404s)', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue(null);

    const result = await service.assertAndRecordAcceptance({
      ...base,
      accepted: true,
      version: 0,
    });

    expect(result).toBeNull();
    expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
  });

  it('plan with terms and the box unticked ⇒ 400 with the user message', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: 'Términos',
      terms_version: 2,
    });

    await expect(
      service.assertAndRecordAcceptance({ ...base, accepted: false, version: 2 }),
    ).rejects.toMatchObject({
      errorCode: ErrorCodes.SUBSCRIPTION_VALIDATION.code,
      message: TERMS_NOT_ACCEPTED_MESSAGE,
    });
    expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
  });

  it('accepted an outdated version ⇒ 400 asking to reload', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: 'Términos',
      terms_version: 2,
    });

    await expect(
      service.assertAndRecordAcceptance({ ...base, accepted: true, version: 1 }),
    ).rejects.toMatchObject({ message: TERMS_OUTDATED_MESSAGE });
    expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
  });

  it('accepted the current version ⇒ records who, which version and the text hash', async () => {
    prisma.subscription_plans.findUnique.mockResolvedValue({
      id: 7,
      terms_text: 'Términos',
      terms_version: 2,
    });

    const result = await service.assertAndRecordAcceptance({
      ...base,
      accepted: true,
      version: 2,
    });

    expect(result).toEqual({ id: 99, terms_version: 2, implicit: false });
    expect(prisma.subscription_terms_acceptances.create).toHaveBeenCalledWith({
      data: {
        plan_id: 7,
        store_id: 3,
        organization_id: 2,
        user_id: 11,
        terms_version: 2,
        terms_hash: hashTermsText('Términos'),
      },
      select: { id: true, terms_version: true },
    });
    expect(hashTermsText('Términos')).toMatch(/^[0-9a-f]{64}$/);
  });
});
