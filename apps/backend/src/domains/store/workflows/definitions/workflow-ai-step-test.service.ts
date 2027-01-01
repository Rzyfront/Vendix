import { Injectable, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  WORKFLOW_AI_MEDIA_TASKS,
  WorkflowAgentDef,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  closeLeavesOut,
  findStage,
  normalizeDefinition,
  workflowCapability,
} from '@common/workflows/contract';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  WORKFLOW_AI_STEP_APP_KEY,
  WORKFLOW_WA_AGENT_APP_KEY,
  WorkflowAiRunInput,
  WorkflowAiService,
} from '../ai/workflow-ai.service';
import {
  OfferedCapabilityTool,
  offeredCapabilityTools,
} from '../engine/capabilities/capability-tools';
import { agentInstructions, agentNowText, replyText } from '../engine/workflow-agent-step.logic';
import { REPLY_TEMPLATE_CAPABILITY } from '../engine/workflow-agent-closing.logic';
import { WorkflowAgentTemplatesService } from '../engine/workflow-agent-templates.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  buildAiStepMessages,
  failureOfRun,
  validateAiStepAnswer,
} from '../engine/workflow-ai-step.logic';
import { WorkflowAiStepTestDto } from '../dto/workflow-ai-step-test.dto';
import { WorkflowDefinitionsService } from './workflow-definitions.service';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from '../../subscriptions/services/plan-feature-gate.service';

const MAX_TEST_DATA_CHARS = 20_000;
/** QUI-1215: longest sample customer message of a «Responder con IA» test. */
const MAX_AGENT_MESSAGE_CHARS = 2000;

export type AiStepTestResult =
  | {
      status: 'success';
      values: Record<string, unknown>;
      confidence: number | null;
      reason: string | null;
      model: string | null;
      tokens: number;
    }
  | { status: 'skipped_quota' | 'invalid_output' | 'failed'; message: string; tokens?: number };

/** QUI-1215: a tool the «Responder con IA» stage would offer the AI. */
export interface AgentTestTool {
  name: string;
  label: string;
  mode: 'auto' | 'ask';
  kind: 'read' | 'write';
}

/** QUI-1215: a tool call the AI asked for in a test (never executed). */
export interface AgentTestToolCall {
  name: string;
  label: string;
  /** Mode the designer chose; null when the AI named a tool it was not offered. */
  mode: 'auto' | 'ask' | null;
  /** Parsed arguments, or the raw text when they are not JSON. */
  args: unknown;
}

interface AgentTestPreview {
  kind: 'agent';
  instructions: string;
  tools: AgentTestTool[];
  /** Configured tools the tester cannot use: they are not offered. */
  tools_without_permission: Array<{ name: string; label: string }>;
}

export type AgentStepTestResult =
  | (AgentTestPreview & { status: 'preview' })
  | (AgentTestPreview & {
      status: 'success';
      reply: string;
      tool_calls: AgentTestToolCall[];
      model: string | null;
      tokens: number;
    })
  | (AgentTestPreview & { status: 'skipped_quota' | 'failed'; message: string });

const isScalar = (v: unknown) =>
  v === null || ['string', 'number', 'boolean'].includes(typeof v);

/**
 * "Probar paso de IA": one REAL call of the step with sample data. It uses the
 * engine's message builder and answer validation, so what the person sees here
 * is what the step would write. Nothing is written to any request.
 */
@Injectable()
export class WorkflowAiStepTestService {
  constructor(
    private readonly definitions: WorkflowDefinitionsService,
    private readonly ai: WorkflowAiService,
    private readonly prisma: StorePrismaService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
    @Optional() private readonly templates?: WorkflowAgentTemplatesService,
  ) {
    warnIfPlanFeatureGateMissing(planFeatures, WorkflowAiStepTestService.name);
  }

  async test(
    id: number,
    dto: WorkflowAiStepTestDto,
  ): Promise<AiStepTestResult | AgentStepTestResult> {
    // QUI-1092: testing an AI node runs it: same plan switch as running it.
    // QUI-1215: the «Responder con IA» preview spends nothing, but the stage
    // needs the same plan to run, so its test keeps the same switch.
    await this.planFeatures?.assertIncludes(
      'ai_workflow_nodes',
      RequestContextService.getStoreId(),
    );
    // Store-scoped: a foreign id is a 404 here.
    const draft = await this.definitions.getDraft(id);
    const raw = draft.definition ?? (await this.definitions.export(id)).definition;
    const definition = raw ? normalizeDefinition(raw as unknown as WorkflowDefinitionV1) : null;
    const stage = definition ? findStage(definition, dto.stage_key) : undefined;
    if (definition && stage?.type === 'ai_agent' && stage.agent) {
      return this.testAgent(id, stage, stage.agent, dto);
    }
    if (!definition || !stage || stage.type !== 'ai' || !stage.ai) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_AI_STAGE_INVALID);
    }
    // QUI-1094: the audio nodes read and write files; there is no sample run.
    if (WORKFLOW_AI_MEDIA_TASKS.includes(stage.ai.task)) {
      throw new VendixHttpException(
        ErrorCodes.WORKFLOW_AI_STAGE_INVALID,
        'La prueba con datos de ejemplo no está disponible para los nodos de transcripción y voz.',
      );
    }
    const data = this.checkData(dto.data, stage.ai.inputs);

    const run = await this.ai.run({
      appKey: WORKFLOW_AI_STEP_APP_KEY,
      purpose: 'ai_step_test',
      messages: buildAiStepMessages(definition, stage, data),
      definitionId: id,
      stageKey: stage.key,
    });
    if (run.status !== 'success') {
      return { status: run.status, message: failureOfRun(run).reason };
    }
    const checked = validateAiStepAnswer(definition, stage, run.json);
    if (!checked.ok) {
      return { status: 'invalid_output', message: checked.failure.reason, tokens: run.tokens.total };
    }
    return {
      status: 'success',
      values: checked.answer.values,
      confidence: checked.answer.confidence,
      reason: checked.answer.reason,
      model: run.model,
      tokens: run.tokens.total,
    };
  }

  /**
   * QUI-1215 T13 · «Probar con un mensaje de ejemplo»: what the AI of a
   * «Responder con IA» stage would receive for one customer message (the
   * engine's own instructions and tools) and, only with `run_model`, one
   * metered call of the model. No tool ever runs and nothing is sent: the
   * tool calls the AI asks for come back as data.
   */
  private async testAgent(
    id: number,
    stage: WorkflowStageDef,
    agent: WorkflowAgentDef,
    dto: WorkflowAiStepTestDto,
  ): Promise<AgentStepTestResult> {
    const message = typeof dto.message === 'string' ? dto.message.trim() : '';
    if (!message || message.length > MAX_AGENT_MESSAGE_CHARS) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_AI_TEST_INVALID);
    }
    const storeId = RequestContextService.getStoreId();
    const store = storeId
      ? await this.prisma.withoutScope().stores.findFirst({
          where: { id: storeId },
          select: { name: true },
        })
      : null;
    // The draft has no publisher yet: the tester's own permissions decide
    // what is offered, so a test never shows a tool its author cannot use.
    // At run time the engine uses the publisher's (checked again per call).
    const permissions = RequestContextService.getContext()?.permissions ?? [];
    let offered = offeredCapabilityTools(agent, permissions, { conversation: true });
    // QUI-1547: as in a real turn, the tool is offered only with a template to send.
    const withTemplates = offered.some((o) => o.capability.key === REPLY_TEMPLATE_CAPABILITY);
    const templates =
      withTemplates && storeId ? ((await this.templates?.list(storeId, null, agent.rules)) ?? []) : [];
    if (!templates.length) offered = offered.filter((o) => o.capability.key !== REPLY_TEMPLATE_CAPABILITY);
    // A test has no chat: no customer is identified, as in a new chat.
    const instructions = agentInstructions(agent, {
      storeName: store?.name ?? null,
      customerName: null,
      customerIdentified: false,
      now: agentNowText(new Date(), await this.storeTimezone(storeId)),
      templates,
    });
    const preview: AgentTestPreview = {
      kind: 'agent',
      instructions,
      tools: offered.map(toolOf),
      tools_without_permission: withoutPermission(agent, permissions),
    };
    if (dto.run_model !== true) return { status: 'preview', ...preview };

    const input: WorkflowAiRunInput = {
      appKey: WORKFLOW_WA_AGENT_APP_KEY,
      // Counted with the other AI step tests of the store.
      purpose: 'ai_step_test',
      messages: [
        { role: 'system', content: instructions },
        { role: 'user', content: message },
      ],
      definitionId: id,
      stageKey: stage.key,
      allowEmpty: true,
    };
    if (offered.length > 0) {
      input.tools = offered.map((o) => o.definition);
      input.toolChoice = 'auto';
    }
    const run = await this.ai.run(input);
    if (run.status !== 'success') {
      return { status: run.status, message: failureOfRun(run).reason, ...preview };
    }
    return {
      status: 'success',
      ...preview,
      reply: replyText(run.content),
      tool_calls: (run.toolCalls ?? []).map((c) => toolCallOf(c.function, offered)),
      model: run.model,
      tokens: run.tokens.total,
    };
  }

  /** Only the step's declared inputs, with plain values, and a bounded size. */
  private checkData(
    data: Record<string, unknown> | undefined,
    inputs: string[],
  ): Record<string, unknown> {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_AI_TEST_INVALID);
    }
    const allowed = new Set(inputs);
    const valid =
      Object.entries(data).every(([k, v]) => allowed.has(k) && isScalar(v)) &&
      JSON.stringify(data).length <= MAX_TEST_DATA_CHARS;
    if (!valid) throw new VendixHttpException(ErrorCodes.WORKFLOW_AI_TEST_INVALID);
    return data;
  }

  /** Same clock as the engine (review r2 H7): the store's zone, Bogotá as fallback. */
  private async storeTimezone(storeId: number | null | undefined): Promise<string> {
    if (!storeId) return DEFAULT_STORE_TIMEZONE;
    try {
      return await resolveStoreTimezone(this.prisma, storeId);
    } catch {
      return DEFAULT_STORE_TIMEZONE;
    }
  }
}

function toolOf(o: OfferedCapabilityTool): AgentTestTool {
  return {
    name: o.capability.ai.tool_name,
    label: o.capability.label,
    mode: o.mode,
    kind: o.capability.kind,
  };
}

/** Configured AI tools (not `off`) the tester's permissions leave out. */
function withoutPermission(
  agent: WorkflowAgentDef,
  permissions: readonly string[],
): Array<{ name: string; label: string }> {
  const out: Array<{ name: string; label: string }> = [];
  for (const tool of agent.tools ?? []) {
    if (tool.mode === 'off') continue;
    if (closeLeavesOut(agent.on_close, tool.capability)) continue;
    const cap = workflowCapability(tool.capability);
    if (!cap || !cap.ai.enabled || !cap.ai.conversation || permissions.includes(cap.permission)) continue;
    if (out.some((t) => t.name === cap.ai.tool_name)) continue;
    out.push({ name: cap.ai.tool_name, label: cap.label });
  }
  return out;
}

function toolCallOf(
  fn: { name: string; arguments: string },
  offered: readonly OfferedCapabilityTool[],
): AgentTestToolCall {
  const tool = offered.find((o) => o.capability.ai.tool_name === fn.name);
  let args: unknown = fn.arguments;
  try {
    args = JSON.parse(fn.arguments);
  } catch {
    // Not JSON: the raw text is shown as the AI wrote it.
  }
  return {
    name: fn.name,
    label: tool?.capability.label ?? fn.name,
    mode: tool?.mode ?? null,
    args,
  };
}
