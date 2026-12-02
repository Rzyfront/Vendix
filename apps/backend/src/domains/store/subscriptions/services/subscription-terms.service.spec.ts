import { ErrorCodes } from '@common/errors';
import {
  SubscriptionTermsService,
  TERMS_NOT_ACCEPTED_MESSAGE,
  TERMS_OUTDATED_MESSAGE,
  hashTermsText,
} from './subscription-terms.service';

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
    'plan without terms (%p) asks for nothing and records nothing',
    async (text) => {
      prisma.subscription_plans.findUnique.mockResolvedValue({
        id: 7,
        terms_text: text,
        terms_version: 0,
      });

      const result = await service.assertAndRecordAcceptance({
        ...base,
        accepted: undefined,
        version: undefined,
      });

      expect(result).toBeNull();
      expect(prisma.subscription_terms_acceptances.create).not.toHaveBeenCalled();
    },
  );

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

    expect(result).toEqual({ id: 99, terms_version: 2 });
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
