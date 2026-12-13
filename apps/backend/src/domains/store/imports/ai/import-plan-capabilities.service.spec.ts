import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import type { AccessCheckResult } from '../../subscriptions/types/access.types';
import { IMPORT_FORMATS_ALL_PLANS } from '../contracts/import-decisions';
import { ImportPlanCapabilitiesService } from './import-plan-capabilities.service';

function access(result: Partial<AccessCheckResult> | Error) {
  const canUseAIFeature = jest.fn(async () => {
    if (result instanceof Error) throw result;
    return {
      allowed: false,
      mode: 'block',
      severity: 'blocker',
      subscription_state: 'active',
      plan_id: 1,
      has_record: true,
      ...result,
    } as AccessCheckResult;
  });
  return {
    service: new ImportPlanCapabilitiesService({
      canUseAIFeature,
    } as unknown as SubscriptionAccessService),
    canUseAIFeature,
  };
}

describe('ImportPlanCapabilitiesService (Q3 = B)', () => {
  it('plan con IA: hojas, CSV, JSON, texto, PDF, imágenes y clasificación con IA', async () => {
    const { service, canUseAIFeature } = access({
      allowed: true,
      mode: 'allow',
    });
    const caps = await service.forStore(5);

    expect(canUseAIFeature).toHaveBeenCalledWith(5, 'text_generation');
    expect(caps).toEqual({
      ai_included: true,
      ai_quota_exhausted: false,
      ai_reason: null,
      formats: {
        sheet: true,
        json: true,
        text: true,
        pdf: true,
        image: true,
        xml: true,
        zip: true,
        bank: true,
      },
      ai_classification: true,
      llm_extraction: true,
    });
  });

  it('plan sin IA: todos los formatos (D3), sin clasificador ni LLM, con el código del CTA', async () => {
    const { service } = access({ reason: 'SUBSCRIPTION_005' });
    const caps = await service.forStore(5);

    for (const format of IMPORT_FORMATS_ALL_PLANS)
      expect(caps.formats[format as 'sheet']).toBe(true);
    // D3: PDF e imágenes también en planes sin IA (un solo nivel de formatos).
    expect(caps.formats.pdf).toBe(true);
    expect(caps.formats.image).toBe(true);
    expect(caps).toMatchObject({
      ai_included: false,
      ai_reason: 'SUBSCRIPTION_005',
      ai_classification: false,
      llm_extraction: false,
    });
  });

  it('cuota del periodo agotada: el plan sigue incluyendo IA y el LLM queda en espera', async () => {
    const { service } = access({
      reason: 'SUBSCRIPTION_006',
      severity: 'critical',
    });
    const caps = await service.forStore(5);

    expect(caps).toMatchObject({
      ai_included: true,
      ai_quota_exhausted: true,
      ai_reason: null,
      ai_classification: true,
      llm_extraction: true,
    });
    expect(caps.formats.pdf).toBe(true);
  });

  it('suscripción bloqueada o ilegible: sin IA, el importador determinista sigue disponible', async () => {
    const blocked = await access({
      reason: 'SUBSCRIPTION_008',
    }).service.forStore(5);
    expect(blocked).toMatchObject({
      ai_included: false,
      ai_reason: 'SUBSCRIPTION_008',
    });
    expect(blocked.formats.sheet).toBe(true);

    const broken = await access(new Error('boom')).service.forStore(5);
    expect(broken).toMatchObject({
      ai_included: false,
      ai_reason: 'SUBSCRIPTION_INTERNAL_ERROR',
      ai_classification: false,
    });
    expect(broken.formats.text).toBe(true);
  });
});
