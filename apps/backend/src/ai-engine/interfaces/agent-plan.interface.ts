import type { ToolExecutionResult } from '../tools/interfaces/tool.interface';
/**
 * Internal task list of an agent turn chain.
 *
 * The plan is cognitive scaffolding, never product surface: it is persisted in
 * the objective repository (or legacy conversation metadata with the flag OFF),
 * so it survives the turn boundaries a
 * write approval or a clarifying question impose, and it is fed back to the
 * model on every turn so the model never re-derives what is left. It is never
 * rendered, streamed or narrated to the person.
 */
export type AgentPlanStatus =
  | 'active'
  | 'paused'
  | 'done'
  | 'superseded'
  | 'abandoned';

export type AgentPlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'failed'
  | 'rejected'
  | 'waiting_user'
  | 'skipped';

export interface AgentPlanVerificationContract {
  workflow_key: string;
  step_id: string;
  inputs: Record<string, unknown>;
}

export interface AgentPlanDeliverable {
  id: string;
  description: string;
  verified: boolean;
  /** Fixed at plan declaration, checked by a server-owned workflow verifier. */
  verification?: AgentPlanVerificationContract;
  evidence_refs?: string[];
  /** Real value read from the system (id, number, state) proving it exists. */
  evidence?: string;
}

export interface AgentPlanStep {
  order: number;
  title: string;
  kind: 'verificacion' | 'cambio';
  /** Verifiable criterion that makes this step done. */
  done_when: string;
  status: AgentPlanStepStatus;
  evidence?: string;
  note?: string;
  /** Only while `waiting_user`: the question asked. */
  question?: string;
  attempts: number;
  /** D2 executable DAG metadata, not private reasoning or authorization. */
  depends_on?: number[];
  expected_input?: string;
  expected_output?: string;
  candidate_tools?: string[];
  approval?: 'none' | 'individual';
  verifier?: string;
}

export interface AgentPlan {
  id: string;
  status: AgentPlanStatus;
  goal: string;
  deliverables: AgentPlanDeliverable[];
  steps: AgentPlanStep[];
  created_at: string;
  updated_at: string;
}

/** Names of the plan tools the agent loop intercepts when a hook is present. */
export const AGENT_PLAN_TOOLS = [
  'propose_plan',
  'update_plan_step',
  'verify_deliverables',
  'ask_user',
  'revise_plan',
  'pause_plan',
  'resume_plan',
] as const;

export type AgentPlanToolName = (typeof AGENT_PLAN_TOOLS)[number];

export function isAgentPlanTool(name: string): name is AgentPlanToolName {
  return (AGENT_PLAN_TOOLS as readonly string[]).includes(name);
}

/** More than this is not a round of questions, it is a form. */
export const MAX_USER_QUESTIONS = 50;
const MAX_QUESTION_OPTIONS = 6;

/**
 * `ask_user` arguments as the person reads them: one question as is, several
 * as one numbered list to answer in a single message.
 */
export function userQuestions(args: Record<string, any>): {
  questions: string[];
  text: string;
} {
  const clean = (value: unknown) =>
    typeof value === 'string' ? value.trim() : '';
  const items = (Array.isArray(args?.questions) ? args.questions : [])
    .map((item: unknown) => {
      const raw = item as { question?: unknown; options?: unknown } | null;
      return {
        question: clean(typeof item === 'string' ? item : raw?.question),
        options: (Array.isArray(raw?.options) ? raw.options : [])
          .map(clean)
          .filter(Boolean)
          .slice(0, MAX_QUESTION_OPTIONS),
      };
    })
    .filter((item) => item.question);
  const lead = clean(args?.question);
  if (!items.length) return { questions: lead ? [lead] : [], text: lead };
  const line = (item: (typeof items)[number]) =>
    item.options.length
      ? `${item.question} (${item.options.join(' / ')})`
      : item.question;
  const list =
    items.length === 1
      ? line(items[0])
      : items.map((item, index) => `${index + 1}. ${line(item)}`).join('\n');
  const intro =
    lead || (items.length > 1 ? 'Para seguir necesito que me aclares esto:' : '');
  return {
    questions: items.map((item) => item.question),
    text: [intro, list].filter(Boolean).join('\n\n'),
  };
}

export interface AgentPlanToolOutcome {
  /** Tool result handed back to the model (JSON string). */
  result: string;
  /**
   * Set by `ask_user`: the turn ends and `text` is what the person reads.
   * The loop yields it as the turn's final text.
   */
  endTurn?: { text: string };
}

/**
 * Bridge between the agent loop (which knows nothing about conversations) and
 * the plan persisted for one conversation. Built per turn by the chat surface;
 * absent on surfaces with no conversation (background queue, MCP, voice
 * bridge), where the planning tools fall back to their stateless handlers.
 */
export interface AgentPlanHook {
  /** Durable identity only; never an approval or credential. */
  readonly objectiveId?: string;
  /** Releases a hook-owned lease; shared turn sessions release at their boundary. */
  release?(): Promise<void>;
  execute(
    name: AgentPlanToolName,
    args: Record<string, any>,
    options?: {
      assertToolAllowed: (
        name: string,
        args: Record<string, unknown>,
      ) => boolean | Promise<boolean>;
      onRead?: (
        result: ToolExecutionResult,
        meta: {
          tool_name: string;
          call_id: string;
          artifact_id: string;
          arguments: Record<string, unknown>;
        },
      ) => Promise<void>;
    },
  ): Promise<AgentPlanToolOutcome>;
  /** The plan if its status is `active`, else null. */
  snapshot(): Promise<AgentPlan | null>;
}
