// `enableImplicitConversion` reads `design:type` through Reflect; Nest's
// bootstrap loads it at runtime, the spec has to load it itself.
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePlanDto } from './plan.dto';
import { UpdatePlanDto } from './update-plan.dto';
import { API_PLAN_AI_MESSAGE } from '../utils/api-plan-ai.util';

// Same options as the global ValidationPipe (apps/backend/src/main.ts).
const PIPE_OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

async function apiPlanErrors(cls: any, payload: Record<string, unknown>) {
  const dto = plainToInstance(cls, payload, { enableImplicitConversion: true });
  const errors = await validate(dto as object, PIPE_OPTIONS);
  return errors.filter((e) => e.property === 'is_api_plan');
}

const BASE = { code: 'api', name: 'API', base_price: 1 };

// PR A planes (3A) — an API plan cannot be saved with AI on.
describe('CreatePlanDto / UpdatePlanDto — API plan without AI', () => {
  it.each([
    ['is_ai_plan', { is_ai_plan: true }],
    [
      'ai_entitlements',
      {
        ai_entitlements: [
          { agent_key: 'vex', capability_key: 'chat', enabled: true, on_limit: 'block' },
        ],
      },
    ],
    ['ai_feature_flags', { ai_feature_flags: { tool_agents: { enabled: true } } }],
  ])('create: is_api_plan with %s on ⇒ rejected with the message', async (_k, ai) => {
    const errors = await apiPlanErrors(CreatePlanDto, {
      ...BASE,
      is_api_plan: true,
      ...ai,
    });
    expect(errors).toHaveLength(1);
    expect(Object.values(errors[0].constraints ?? {})).toEqual([API_PLAN_AI_MESSAGE]);
  });

  it('update: is_api_plan with is_ai_plan on ⇒ rejected', async () => {
    const errors = await apiPlanErrors(UpdatePlanDto, {
      is_api_plan: true,
      is_ai_plan: true,
    });
    expect(errors).toHaveLength(1);
  });

  it('is_api_plan with AI off and only engine config ⇒ accepted', async () => {
    const errors = await apiPlanErrors(CreatePlanDto, {
      ...BASE,
      is_api_plan: true,
      is_ai_plan: false,
      ai_entitlements: [
        { agent_key: 'vex', capability_key: 'chat', enabled: false, on_limit: 'block' },
      ],
      ai_feature_flags: { async_queue: { enabled: true }, tool_agents: { enabled: false } },
    });
    expect(errors).toHaveLength(0);
  });

  it('an AI plan that is not an API plan ⇒ accepted (previous behavior)', async () => {
    const errors = await apiPlanErrors(CreatePlanDto, {
      ...BASE,
      is_api_plan: false,
      is_ai_plan: true,
    });
    expect(errors).toHaveLength(0);
  });
});
