import type { AISpeechRequestOptions } from '../../../../ai-engine/interfaces/ai-provider.interface';
import type { RequestContext } from '../../../../common/context/request-context.service';
import type { LearningAiProposal } from '../../../../common/learning-routes/learning-routes.contract';
import type { LearningAiRequestDto } from './dto/learning-ai.dto';

export const LEARNING_ROUTES_AI_QUEUE = 'learning-routes-ai';

/** Aplicaciones del motor de IA. Sin modelo propio usan el modelo por defecto del motor. */
export const LEARNING_DESIGNER_APP_KEY = 'learning_route_designer';
export const LEARNING_IMAGE_APP_KEY = 'learning_route_image';
export const LEARNING_VOICE_APP_KEY = 'learning_route_voice';

export interface ProposeJob {
  route_id: number;
  user_id: number;
  request: LearningAiRequestDto;
}

export type ProposeResult =
  | { ok: true; proposal: LearningAiProposal }
  | { ok: false; error: string };

export interface LearningVoice {
  config_id: number;
  /** Cómo se guarda y se muestra. */
  label: string;
  options: AISpeechRequestOptions;
}

export type MediaJob = {
  media_id: number;
  fingerprint: string;
  user_id: number;
} & ({ kind: 'audio'; text: string; voice: LearningVoice } | { kind: 'image'; prompt: string });

/**
 * El gasto es de la plataforma. Sin tienda en el contexto el motor no revisa planes ni
 * descuenta saldo, y registra el consumo como «Plataforma (sin tienda)». Hace falta
 * aunque la sesión sea de Súper Admin: esa sesión también puede traer una tienda.
 */
export function platformContext(userId: number, requestId: string): RequestContext {
  return { user_id: userId, is_super_admin: true, is_owner: false, request_id: requestId };
}
