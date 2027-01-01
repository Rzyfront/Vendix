/* eslint-disable @typescript-eslint/no-explicit-any */
import { toolPreviewHash } from '../../../../ai-engine/tools/ai-tool-registry';
import { VexController } from '../../vex/vex.controller';
import { VexiController } from '../../vexi/vexi.controller';
import { VexiVoiceConfirmationService } from '../../vexi/vexi-voice-confirmation.service';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { asUser } from '../staging/testing/staging-memory.double';
import { ANA, customers, world } from './testing/import-tools-world';

/**
 * u5-12a (§10.3). Como dueño de tienda, si ya cargué 300 filas en esta
 * conversación, quiero que las siguientes 300 me lleven al Importador, las
 * apruebe en Vex, en Vexi o hablando.
 *
 * Real controllers, registry, tool and rule; the journal of the plan and the
 * voice session are doubles that only run what they are given.
 */
const CONVERSATION = 77;

function channels(w: ReturnType<typeof world>, agent: 'vex' | 'vexi' = 'vexi') {
  const outputs: any[] = [];
  const planState = {
    applyDurableEffect: async (_input: unknown, dispatch: () => Promise<string>) => {
      const output = await dispatch();
      outputs.push(JSON.parse(output));
      // The answer of the controller is not under test here.
      return { output, result: { status: 'unknown_effect', effect_status: 'unknown', next_action: '', evidence_refs: [], resource_ids: {} } };
    },
  };
  const responseService = { success: (data: unknown) => data };
  const prisma = {
    ai_conversations: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === CONVERSATION && (where.user_id ?? ANA.user_id) === ANA.user_id
          ? { id: CONVERSATION, metadata: { agent_key: agent }, app_key: null }
          : null,
      ),
    },
  };
  const vexi: any = Object.create(VexiController.prototype);
  Object.assign(vexi, {
    responseService, planState, prisma, toolRegistry: w.toolRegistry,
    voiceConfirmations: {
      validate: jest.fn(), effectStepId: jest.fn(), recordResult: jest.fn(async () => null),
      runAuthorized: (_proposal: unknown, dispatch: () => unknown) => dispatch(),
      applyClick: (proposal: unknown, apply: (p: unknown) => unknown) => apply(proposal),
    },
  });
  const vex: any = Object.create(VexController.prototype);
  Object.assign(vex, {
    responseService, planState, toolRegistry: w.toolRegistry, persistStepResult: jest.fn(async () => ({})),
    planApproval: { resolveStepForApply: jest.fn(async ({ stepId }: any) => JSON.parse(stepId)) },
  });
  const step = async (run: any) => {
    const args = { public_id: run.public_id, revision: run.revision };
    const card = await w.propose('import_confirm', args);
    return { tool: 'import_confirm', arguments: args, card };
  };
  return {
    outputs,
    prisma,
    byVex: async (run: any) => {
      const { card, ...what } = await step(run);
      await asUser(ANA, () => vex.applyPlanStep({
        conversation_id: CONVERSATION, plan_id: 'p', step_id: JSON.stringify(what), confirmation_token: card.token,
      }));
    },
    apply: (tool: string, args: Record<string, unknown>, token: string) =>
      vexi.applyConfirmation({ tool, arguments: args, confirmation_token: token, conversation_id: CONVERSATION }),
    byVexi: async (run: any, conversation_id = CONVERSATION) => {
      const { card, ...what } = await step(run);
      await asUser(ANA, () => vexi.applyConfirmation({ ...what, confirmation_token: card.token, conversation_id }));
    },
    /** The voice proposes inside its conversation, as `VexiRealtimeService` does. */
    byVoice: async (run: any) => {
      const what = { tool: 'import_confirm', arguments: { public_id: run.public_id, revision: run.revision } };
      const card = await w.propose(what.tool, what.arguments, ANA, { conversationId: CONVERSATION, invokingAgentKey: 'vexi' });
      if (!card.token) return card.message;
      const proposal = {
        ...what, confirmationToken: card.token, conversationId: CONVERSATION, agentKey: 'vexi', previewHash: toolPreviewHash(card.preview),
      };
      return () => asUser(ANA, () => vexi.applyVoiceProposalWithClick(proposal));
    },
  };
}

describe('300 + 300 en la misma conversación, por cualquier canal', () => {
  useImportScope();

  it.each([
    ['Vex', 'byVex', 'vex'],
    ['Vexi', 'byVexi', 'vexi'],
  ] as const)('la segunda, aprobada por %s, va por enlace', async (_name, by, from) => {
    const w = world();
    const { run: first } = await w.ready(customers(300));
    const { run: second } = await w.ready(customers(300));
    const c = channels(w);
    await c.byVex(first);
    expect(c.outputs[0]).toMatchObject({ status: 'queued', url: `/admin/settings/imports/${first.public_id}?from=vex&conversation=77` });
    await c[by](second);
    expect(c.outputs[1]).toMatchObject({
      requires_importer: true,
      handoff: { reason: 'rows', url: `/admin/settings/imports/${second.public_id}?from=${from}&conversation=77` },
    });
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    expect(w.redis.values.get('import:vex:1:77')).toBe(300);
  });

  it('por voz, la segunda ya no trae tarjeta: dice el motivo y el enlace; una propuesta de antes tampoco carga', async () => {
    const w = world();
    const { run: first } = await w.ready(customers(300));
    const { run: second } = await w.ready(customers(300));
    const c = channels(w);
    const before = (await c.byVoice(second)) as () => Promise<unknown>;
    await c.byVex(first);
    const message = await c.byVoice(second);
    expect(message).toContain('en esta conversación ya van 300');
    expect(message).toContain(`/admin/settings/imports/${second.public_id}?from=vexi&conversation=77`);
    await expect(before()).rejects.toMatchObject({ errorCode: 'AI_AGENT_005' });
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
    expect(w.redis.values.get('import:vex:1:77')).toBe(300);
  });

  it('por voz, revisar la propuesta con el cupo lleno dice el motivo y el enlace, sin pedir el sí', async () => {
    const w = world();
    const { run: first } = await w.ready(customers(300));
    const { run: second } = await w.ready(customers(300));
    await channels(w).byVex(first);
    const session = { conversationId: CONVERSATION, agentKey: 'vexi', objectiveId: null, stepId: null };
    const voice: any = Object.create(VexiVoiceConfirmationService.prototype);
    Object.assign(voice, {
      registry: w.toolRegistry,
      consent: { validateSession: async () => session },
      authority: {
        resolveAuthority: async () => ({ objective_id: null, step_id: null }), assertWritable: async () => undefined,
        runAuthorized: (_current: unknown, run: () => unknown) => run(),
      },
      requireOffered: () => undefined,
    });
    const what = { tool: 'import_confirm', arguments: { public_id: second.public_id, revision: second.revision } };
    // The two moments that look at the change again: opening the proposal and validating it before the «sí».
    for (const look of [
      () => voice.challenge({ session_id: 's', ...what }),
      () => voice.validate({ ...session, ...what }),
    ]) {
      const error: any = await asUser(ANA, look).then(() => null, (e: unknown) => e);
      expect(String(error?.message)).toContain('en esta conversación ya van 300');
      expect(String(error?.message)).toContain(`/admin/settings/imports/${second.public_id}?from=vexi&conversation=77`);
    }
  });

  it('la primera por voz también cuenta', async () => {
    const w = world();
    const { run: first } = await w.ready(customers(300));
    const { run: second } = await w.ready(customers(300));
    const c = channels(w);
    await ((await c.byVoice(first)) as () => Promise<unknown>)();
    await c.byVexi(second);
    expect(c.outputs.map((o) => o.requires_importer ?? false)).toEqual([false, true]);
  });

  it('import_start aprobado con la tarjeta: el enlace trae la conversación y a Vex', async () => {
    const w = world();
    w.onAnalyze(async (run) => { await w.stage(run, customers(2)); await w.settle(run); });
    const c = channels(w, 'vex');
    const args = { attachment_ids: [w.attach(1, 'clientes.xlsx')] };
    const { token } = await w.propose('import_start', args);
    await asUser(ANA, () => c.apply('import_start', args, token!));
    expect(c.outputs[0].url).toBe(`/admin/settings/imports/${c.outputs[0].public_id}?from=vex&conversation=77`);
  });

  it('la conversación de otra persona no se usa: ni en el enlace ni en su contador', async () => {
    const w = world();
    const { run } = await w.ready(customers(300));
    const c = channels(w);
    await c.byVexi(run, 999);
    expect(c.outputs[0]).toMatchObject({ status: 'queued', url: `/admin/settings/imports/${run.public_id}?from=vexi` });
    expect(w.redis.values.size).toBe(0);
  });
});
