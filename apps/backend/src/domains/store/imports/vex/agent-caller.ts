import { createParamDecorator, type ExecutionContext } from '@nestjs/common';

/** Headers the internal bridge adds to every call of an agent (`internalAuthHeaders`). */
export const AGENT_HEADER = 'x-vendix-agent';
export const AGENT_CONVERSATION_HEADER = 'x-vendix-conversation';

/** Who asks, when it is an assistant and not the screen (§10.3). */
export interface ImportAgentCaller {
  agent_key: string;
  /** `null` (sandbox, verifier): the strictest rule, each call on its own. */
  conversation_id: number | null;
}

interface RequestHeaders {
  headers?: Record<string, string | string[] | undefined>;
}

/** `null` = the screen: nothing changes for it (D4). An empty header is still an agent. */
export function agentCallerOf(request: RequestHeaders): ImportAgentCaller | null {
  const agent = request.headers?.[AGENT_HEADER];
  if (agent === undefined) return null;
  const conversation = String(request.headers?.[AGENT_CONVERSATION_HEADER] ?? '');
  const id = /^\d{1,15}$/.test(conversation) ? Number(conversation) : 0;
  return { agent_key: String(agent).trim() || 'agent', conversation_id: id > 0 ? id : null };
}

export const AgentCaller = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  agentCallerOf(context.switchToHttp().getRequest<RequestHeaders>()),
);
