import type { Prisma } from '@prisma/client';
import { buildWaTemplateSendParameters } from '../../customers/crm/templates/whatsapp-templates';

/**
 * QUI-1196 · WhatsApp requirements of a customer flow (§S6.5), shared by the
 * settings API (validated when the store turns WhatsApp on) and
 * `CustomerFlowSenderService` (validated again on every send).
 */

/** The store WhatsApp number that sends flow messages (Meta Cloud, connected). */
export function connectedWhatsappChannelWhere(
  store_id: number,
): Prisma.social_channelsWhereInput {
  return {
    store_id,
    channel_type: 'whatsapp',
    provider: 'meta_cloud',
    status: 'connected',
  };
}

const BOUND = '\u0000bound';

/**
 * How many variables of a WhatsApp template would NOT be filled with data of
 * the flow: unbound (`''`, they go out with Meta's example as fixed text) or
 * bound to a token the flow does not have. Counts the same slots the sender
 * fills (`buildWaTemplateSendParameters`: text header, body, dynamic link and
 * coupon buttons, carousel cards), so both never disagree.
 */
export function waTemplateUnassignedVariables(
  components: unknown,
  variable_bindings: unknown,
  flow_tokens: ReadonlySet<string>,
): number {
  const params = buildWaTemplateSendParameters(components, variable_bindings, (token) =>
    flow_tokens.has(token) ? BOUND : null,
  );
  const values: string[] = [
    ...(params.header_text === null ? [] : [params.header_text]),
    ...params.body,
    ...params.buttons.map((button) => button.value),
    ...(params.carousel ?? []).flatMap((card) => [
      ...card.body,
      ...card.buttons.filter((button) => button.sub_type === 'url').map((button) => button.value),
    ]),
  ];
  return values.filter((value) => value !== BOUND).length;
}
