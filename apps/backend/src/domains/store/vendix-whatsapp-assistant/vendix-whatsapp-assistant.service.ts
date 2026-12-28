import { randomUUID } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { platform_whatsapp_links } from '@prisma/client';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { RequestContext, RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  AssistantStore,
  VendixWhatsappAccessService,
} from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { VendixWhatsappAssistantJob } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-assistant.queue';
import { VendixWhatsappMediaService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-media.service';
import { VendixWhatsappSenderService } from '../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { VENDIX_SUPPORT_WHATSAPP_URL } from '../../../vendix-whatsapp/vendix-whatsapp.constants';
import { AIChatService, VEX_WHATSAPP_CONVERSATION_SURFACE } from '../ai-chat/ai-chat.service';
import { McpChangesService } from '../mcp/changes/mcp-changes.service';
import { SubscriptionAccessService } from '../subscriptions/services/subscription-access.service';
import { MAX_CHUNK_BYTES } from '../vexi/vexi-speech.constants';
import { VexiVoiceService } from '../vexi/vexi-voice.service';
import { APPROVAL_READ_TOOL_NAMES, approvableTools } from './approval-changes';
import { ApprovalReply, Approver, VendixWhatsappApprovalsService } from './approvals.service';
import {
  AssistantCommand,
  CHOICE,
  FixedQueryKey,
  looksLikeAmount,
  normalizeText,
  readChoice,
  readCommand,
  soundsLikeApproval,
} from './assistant-commands';
import {
  LIST_ROWS,
  MENU_BUTTON,
  ROW_DESCRIPTION,
  ROW_TITLE,
  Reply,
  SUPPORT_BUTTON,
  buttons,
  cut,
} from './assistant-reply';
import { CHANNEL_RULES, CHANNEL_RULES_WITH_CHANGES, consultTools } from './consult-tools';
import { FIXED_QUERIES, FixedQueriesService } from './fixed-queries.service';
import { PaymentCheckReplies } from './payment-check-replies.service';
import { safeReply } from './safe-reply';

/** Sin preguntas en este tiempo, Vex empieza una conversación nueva. */
const THREAD_IDLE_MS = 6 * 3_600_000;
const MAX_ITERATIONS = 10;
const TIMEOUT_SECONDS = 90;

/**
 * QUI-1380, entrega 2: dueños y administradores preguntan por su negocio desde
 * el chat. En cada mensaje se vuelve a leer quién es, qué tiendas tiene y qué
 * permisos conserva (S16). Aquí nada cambia datos de la tienda (S19): un cambio
 * solo pasa por `VendixWhatsappApprovalsService`, cuando la persona lo aprueba.
 */
@Injectable()
export class VendixWhatsappAssistantService {
  private readonly logger = new Logger(VendixWhatsappAssistantService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly access: VendixWhatsappAccessService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly media: VendixWhatsappMediaService,
    private readonly queries: FixedQueriesService,
    private readonly chat: AIChatService,
    private readonly tools: AIToolRegistry,
    private readonly voice: VexiVoiceService,
    private readonly subscriptions: SubscriptionAccessService,
    private readonly approvals: VendixWhatsappApprovalsService,
    @Optional() private readonly mcp_changes?: McpChangesService,
    @Optional() private readonly payments?: PaymentCheckReplies,
  ) {}

  async handle(job: VendixWhatsappAssistantJob): Promise<void> {
    let user_id: number | undefined;
    let reply: Reply;
    try {
      const link = await this.prisma.platform_whatsapp_links.findFirst({
        where: { id: job.link_id, status: 'active' },
      });
      // Se desconectó mientras el mensaje esperaba.
      if (!link?.user_id) return;
      user_id = link.user_id;
      const stores = await this.access.storesFor(user_id);
      if (stores.length === 0) return;
      reply = await this.reply(job, link, user_id, stores);
    } catch (error) {
      // El texto de la persona no va al registro.
      this.logger.error(`Question ${job.message_id} failed: ${(error as Error).message}`);
      reply = {
        kind: 'ask_error',
        body: 'No pude responder ahora. Intenta de nuevo en un momento.',
        interactive: buttons(MENU_BUTTON, SUPPORT_BUTTON),
      };
    }
    await this.sender.reply({
      reference: `reply:${job.message_id}`.slice(0, 191),
      to: job.to,
      link_id: job.link_id,
      user_id,
      ...reply,
    });
  }

  private async reply(
    job: VendixWhatsappAssistantJob,
    link: platform_whatsapp_links,
    user_id: number,
    stores: AssistantStore[],
  ): Promise<Reply> {
    const { input } = job;
    const command =
      input.type === 'text' ? readCommand(input.text) : input.type === 'choice' ? readChoice(input.id) : null;
    const who = { link_id: link.id, user_id };
    // Un cambio ya propuesto es de su tienda, no de la que se consulta ahora.
    if (command?.kind === 'approve') return approval(await this.approvals.approve(who, command.id));
    if (command?.kind === 'discard') return approval(await this.approvals.discard(who, command.id));
    if (command?.kind === 'mcp_approve' || command?.kind === 'mcp_discard') {
      return this.answerMcpChange(user_id, command);
    }
    if (input.type === 'text') {
      const answered = await this.answerPending(who, input.text);
      if (answered) return answered;
    }
    if (command?.kind === 'support') return support();
    if (command?.kind === 'choose_store') return this.chooseStore(link, stores, command.store_id);
    if (command?.kind === 'stores') {
      const wanted = command.name;
      if (!wanted) return pickStore(stores, command.page);
      const matches = stores.filter((store) => normalizeText(store.name) === wanted || normalizeText(store.name) === `tienda ${wanted}`);
      return matches.length === 1 ? this.chooseStore(link, stores, matches[0].id) : pickStore(stores, 1);
    }

    // Con una sola tienda no hay nada que elegir, salvo que haya perdido la suya.
    const store = link.active_store_id
      ? stores.find(({ id }) => id === link.active_store_id)
      : stores.length === 1
        ? stores[0]
        : undefined;
    if (command?.kind === 'help') return help(stores, store);
    if (!store && input.type === 'image') {
      return pickStore(stores, 1, '¿De qué tienda es ese pago? Elígela y envíame la foto otra vez.');
    }
    if (!store) {
      return pickStore(
        stores,
        1,
        link.active_store_id ? 'Ya no puedes consultar la tienda que tenías. Elige otra.' : undefined,
      );
    }
    const context = await this.access.context(user_id, store.id);
    if (!context) return pickStore(stores, 1);
    return RequestContextService.runIsolated({ ...context, request_id: randomUUID() }, () =>
      input.type === 'image'
        ? this.answerPhoto(input.media_id, store)
        : input.type === 'audio'
          ? this.answerAudio(input.media_id, who, store, stores, context)
          : this.answer(command ?? { kind: 'menu' }, who, store, stores, context),
    );
  }

  /** Lo propuso una IA externa y se aprueba aquí o en Vendix: lo primero que llegue. */
  private async answerMcpChange(
    user_id: number,
    { kind, id }: { kind: 'mcp_approve' | 'mcp_discard'; id: number },
  ): Promise<Reply> {
    const answer = await this.mcp_changes?.answerFromWhatsapp(
      user_id,
      id,
      kind === 'mcp_approve' ? 'approve' : 'discard',
    );
    return {
      kind: 'approval:done',
      body: answer ? safeReply(answer.text) : 'Ese cambio ya no está disponible.',
      interactive: buttons(MENU_BUTTON),
      store_id: answer?.store_id,
    };
  }

  /**
   * El valor de un cambio de dinero, o un «sí» que debe ir en el botón. Solo
   * texto escrito: un audio se puede entender mal y nunca aprueba (S22).
   */
  private async answerPending(who: Approver, text: string): Promise<Reply | null> {
    const row = await this.approvals.open(who);
    if (!row) return looksLikeAmount(text) ? this.expiredAmount(who) : null;
    const typed = await this.approvals.typeAmount(who, row, text);
    if (typed) return approval(typed);
    if (!soundsLikeApproval(text)) return null;
    return approval(
      row.status === 'awaiting_amount'
        ? await this.approvals.approve(who, row.id)
        : { step: 'ask', body: 'Para aprobarlo, toca *Aprobar*.', id: row.id, store_id: row.store_id ?? undefined },
    );
  }

  /** Un valor para un cambio que venció no es una pregunta para Vex. */
  private async expiredAmount(who: Approver): Promise<Reply | null> {
    const expired = await this.approvals.expired(who);
    return expired && approval(expired);
  }

  private async chooseStore(
    link: platform_whatsapp_links,
    stores: AssistantStore[],
    store_id: number,
  ): Promise<Reply> {
    const store = stores.find(({ id }) => id === store_id);
    // El botón pudo quedar viejo: la persona ya no tiene esa tienda.
    if (!store) return pickStore(stores, 1, 'Ya no puedes consultar esa tienda. Elige otra.');
    await this.prisma.platform_whatsapp_links.updateMany({
      where: { id: link.id, status: 'active' },
      data: { active_store_id: store.id },
    });
    return {
      kind: 'ask_store',
      body: `Ahora consultas *${store.name}*.`,
      interactive: buttons(MENU_BUTTON),
      store_id: store.id,
    };
  }

  private async answer(
    command: AssistantCommand,
    who: Approver,
    store: AssistantStore,
    stores: AssistantStore[],
    context: RequestContext,
  ): Promise<Reply> {
    switch (command.kind) {
      case 'query':
        return this.answerQuery(command.query, store, context);
      case 'ask':
        await this.approvals.forgetExpired(who);
        return this.askVex(command.question, who, store);
      case 'transfer':
        return approval(await this.approvals.proposeTransfer(who, store, command.id));
      case 'payment':
        return this.payments ? this.payments.byAmount(store, command.amount) : menu(store, stores, context);
      case 'payment_pick':
        return this.payments ? this.payments.byPick(store, command.check_id, command.notice_id) : menu(store, stores, context);
      case 'payment_apply':
        return approval(await this.approvals.proposePaymentCheck(who, store, command.check_id, command.payment_ref));
      case 'help':
        return help(stores, store);
      default:
        return menu(store, stores, context);
    }
  }

  private async answerQuery(
    key: FixedQueryKey,
    store: AssistantStore,
    context: RequestContext,
  ): Promise<Reply> {
    const { title, permission } = FIXED_QUERIES[key];
    if (!context.permissions?.includes(permission)) {
      return {
        kind: 'ask_denied',
        body: `No tienes permiso para ver «${title}» en *${store.name}*.`,
        interactive: buttons(MENU_BUTTON),
        store_id: store.id,
      };
    }
    const transfers = key === 'payments' ? await this.approvals.transferChoices(context) : [];
    if (transfers.length > 0) {
      return {
        kind: `ask:${key}`,
        body: `${await this.queries.answer(key, store)}\nElige uno para confirmarlo.`,
        interactive: {
          type: 'list',
          button: 'Confirmar pago',
          rows: [
            ...transfers.map(({ id, ...row }) => ({ id: CHOICE.transfer(id), ...row })),
            MENU_BUTTON,
          ],
        },
        store_id: store.id,
      };
    }
    return {
      kind: `ask:${key}`,
      body: await this.queries.answer(key, store),
      interactive: buttons(MENU_BUTTON),
      store_id: store.id,
    };
  }

  private async askVex(question: string, who: Approver, store: AssistantStore): Promise<Reply> {
    try {
      // Sin aprobaciones, Vex ni siquiera conoce las herramientas que cambian datos.
      const changes = (await this.approvals.isOn(store.id)) ? approvableTools(this.tools) : [];
      const { reply, out_of_scope, proposal, conversation_id } = await this.chat.askFromChannel({
        question,
        title: 'Consulta por WhatsApp',
        surface: VEX_WHATSAPP_CONVERSATION_SURFACE,
        tools: [...consultTools(this.tools, changes.length ? APPROVAL_READ_TOOL_NAMES : []), ...changes],
        channel_rules: changes.length ? CHANNEL_RULES_WITH_CHANGES : CHANNEL_RULES,
        idle_ms: THREAD_IDLE_MS,
        max_iterations: MAX_ITERATIONS,
        timeout_seconds: TIMEOUT_SECONDS,
      });
      if (proposal) {
        if (!changes.includes(proposal.tool)) throw new Error(`Unexpected proposal ${proposal.tool}`);
        return approval(await this.approvals.propose(who, store, { ...proposal, conversation_id }));
      }
      const body = safeReply(reply);
      if (!body) throw new Error('Vex answered nothing');
      return out_of_scope
        ? { kind: 'ask_scope', body, interactive: buttons(MENU_BUTTON, SUPPORT_BUTTON), store_id: store.id }
        : { kind: 'ask:vex', body: `*${store.name}*\n${body}`, store_id: store.id };
    } catch (error) {
      const refused = refusal(error, store);
      if (refused) return refused;
      throw error;
    }
  }

  /** La foto de un comprobante se consulta directo, sin conversar con Vex. */
  private async answerPhoto(media_id: string, store: AssistantStore): Promise<Reply> {
    if (!this.payments) return { kind: 'ask_photo', body: 'No puedo ver fotos ahora. Escríbeme el valor.', store_id: store.id };
    return this.payments.byPhoto(store, media_id);
  }

  /** El audio se convierte en texto con la voz de Vex y sigue como una pregunta. */
  private async answerAudio(
    media_id: string,
    who: Approver,
    store: AssistantStore,
    stores: AssistantStore[],
    context: RequestContext,
  ): Promise<Reply> {
    const write = (body: string): Reply => ({ kind: 'ask_audio', body, store_id: store.id });
    try {
      // Antes de gastar en el audio: Vex encendido, con plan y con cupo.
      await this.chat.assertChannelAccess();
    } catch (error) {
      const refused = refusal(error, store);
      if (refused) return refused;
      throw error;
    }
    const voice = await this.subscriptions.canUseAIFeature(store.id, 'realtime_voice');
    if (!voice.allowed) return write('No puedo oír audios con tu plan. Escríbeme la pregunta.');
    const audio = await this.media.downloadAudio(media_id, MAX_CHUNK_BYTES);
    if (audio.status === 'too_large') return write('El audio es muy largo. Envía uno más corto o escríbeme.');
    if (audio.status !== 'ok') return write('No pude oír el audio. Escríbeme la pregunta.');
    let text: string;
    try {
      ({ text } = await this.voice.transcribe(undefined, {
        buffer: audio.content,
        mimetype: audio.mimetype,
        size: audio.content.length,
        originalname: 'audio',
      } as Express.Multer.File));
    } catch (error) {
      this.logger.warn(`Audio not transcribed: ${(error as Error).message}`);
      return write('No pude oír el audio. Escríbeme la pregunta.');
    }
    if (!text) return write('No escuché nada en el audio. Envíalo otra vez o escríbeme.');
    const command = readCommand(text.slice(0, 1000));
    if (command.kind === 'support') return support();
    if (command.kind === 'stores') return pickStore(stores, 1);
    return this.answer(command, who, store, stores, context);
  }
}

function approval({ step, body, store_id, id }: ApprovalReply): Reply {
  const cancel = { id: CHOICE.discard(id ?? 0), title: 'Cancelar' };
  return {
    kind: `approval:${step}`,
    body,
    interactive:
      step === 'ask'
        ? buttons({ id: CHOICE.approve(id ?? 0), title: 'Aprobar' }, cancel)
        : buttons(step === 'amount' ? cancel : MENU_BUTTON),
    store_id,
  };
}

function support(): Reply {
  return {
    kind: 'ask_support',
    body: `Escríbele a una persona de soporte de Vendix: ${VENDIX_SUPPORT_WHATSAPP_URL}`,
  };
}

/** También sin tienda elegida: quien pide ayuda siempre llega a una persona. */
function help(stores: AssistantStore[], store?: AssistantStore): Reply {
  return {
    kind: 'ask_help',
    body: [
      `${store ? `Consultas *${store.name}*. ` : ''}Pregúntame por tu negocio, por ejemplo «¿cuánto vendí hoy?».`,
      ...(stores.length > 1 || !store ? ['TIENDA: elegir la tienda.'] : []),
      'SOPORTE: hablar con una persona.',
      'BAJA: no recibir avisos.',
      'DESVINCULAR: desconectar este celular.',
    ].join('\n'),
    interactive: buttons(MENU_BUTTON, SUPPORT_BUTTON),
    store_id: store?.id,
  };
}

function menu(store: AssistantStore, stores: AssistantStore[], context: RequestContext): Reply {
  const queries = (Object.keys(FIXED_QUERIES) as FixedQueryKey[]).filter((key) =>
    context.permissions?.includes(FIXED_QUERIES[key].permission),
  );
  return {
    kind: 'ask_menu',
    body: `Consultas *${store.name}*. Elige una opción o escríbeme tu pregunta.`,
    interactive: {
      type: 'list',
      button: 'Ver opciones',
      rows: [
        ...queries.map((key) => ({ id: CHOICE.query(key), title: FIXED_QUERIES[key].title })),
        ...(stores.length > 1 ? [{ id: CHOICE.stores(), title: 'Cambiar de tienda' }] : []),
        { id: CHOICE.support, title: 'Hablar con soporte' },
      ],
    },
    store_id: store.id,
  };
}

function pickStore(stores: AssistantStore[], page: number, notice?: string): Reply {
  // Con más de diez, la última fila lleva a las siguientes.
  const size = stores.length > LIST_ROWS ? LIST_ROWS - 1 : LIST_ROWS;
  const pages = Math.ceil(stores.length / size);
  const current = Math.min(page, pages);
  const rows = stores.slice((current - 1) * size, current * size).map((store) => ({
    id: CHOICE.store(store.id),
    title: cut(store.name, ROW_TITLE),
    ...(store.name.length > ROW_TITLE ? { description: cut(store.name, ROW_DESCRIPTION) } : {}),
  }));
  if (pages > 1) {
    rows.push({ id: CHOICE.stores(current === pages ? 1 : current + 1), title: 'Ver más tiendas' });
  }
  return {
    kind: 'ask_stores',
    body: notice ?? '¿Qué tienda quieres consultar?',
    interactive: { type: 'list', button: 'Elegir tienda', rows },
  };
}

/** Motivos que la persona puede entender y resolver. El resto es un error. */
function refusal(error: unknown, store: AssistantStore): Reply | null {
  if (!(error instanceof VendixHttpException)) return null;
  const reply = (body: string): Reply => ({
    kind: 'ask_refused',
    body,
    interactive: buttons(MENU_BUTTON, SUPPORT_BUTTON),
    store_id: store.id,
  });
  const code = error.errorCode;
  if (code === 'AI_POOL_001') return reply(`${error.message} El menú sigue funcionando.`);
  if (code === 'AI_AGENT_004') {
    return reply(`Vex está apagado en *${store.name}*. Se enciende en Vendix, en Configuración. El menú sigue funcionando.`);
  }
  if (code === 'AUTH_PERM_001') return reply('Solo los dueños y administradores pueden preguntarle a Vex.');
  if (code.startsWith('SUBSCRIPTION_')) {
    return reply(`El plan de *${store.name}* no permite preguntarle a Vex ahora. El menú sigue funcionando.`);
  }
  return null;
}
