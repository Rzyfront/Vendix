/**
 * QUI-1199 (S7, D11) · Variables of email and WhatsApp templates.
 *
 * Both channels keep their existing source: `EMAIL_TEMPLATE_VARIABLE_GROUPS`
 * (QUI-1131) renders email and `WA_TEMPLATE_TOKENS` (QUI-1132) binds WhatsApp
 * parameters. Both are filled by the same `TemplateTokenResolver`, so a use
 * (`scope`) carries the same data groups in both channels
 * (`WA_TEMPLATE_SCOPE_GROUPS`). This module only reshapes them into the
 * shared catalog; it never redefines a variable.
 */
import { EMAIL_TEMPLATE_VARIABLE_GROUPS } from '../../../../email/services/email-template-variables';
import {
  WA_TEMPLATE_SCOPE_GROUPS,
  WA_TEMPLATE_TOKEN_GROUP_LABEL,
  WA_TEMPLATE_TOKENS,
  type WaTemplateTokenGroup,
} from '../../customers/crm/templates/whatsapp-templates';
import type {
  TemplateVariable,
  TemplateVariableCatalog,
  TemplateVariableContext,
  TemplateVariableGroup,
  TemplateVariableGroupKey,
} from './template-variables.types';

/** Uses that narrow the catalog (`template_assignments` scopes with known data). */
export type MessageVariableScope = keyof typeof WA_TEMPLATE_SCOPE_GROUPS;

export const MESSAGE_VARIABLE_SCOPES = Object.keys(WA_TEMPLATE_SCOPE_GROUPS) as MessageVariableScope[];

/**
 * Record the sending place must carry for the group to be filled
 * (`TemplateTokenResolver.resolve` refs). Customer, store and extra are
 * always there.
 */
const GROUP_CONTEXT: Partial<Record<WaTemplateTokenGroup, TemplateVariableContext>> = {
  order: 'order',
  booking: 'booking',
  stay: 'stay',
  product: 'product',
  promotion: 'campaign',
};

/** E-C4: only a campaign fills the customer's segment. */
const KEY_CONTEXT: Record<string, TemplateVariableContext> = {
  'customer.segment': 'campaign',
};

const CONTEXT_DESCRIPTION: Record<TemplateVariableContext, string> = {
  order: 'Se llena cuando el envío es de una orden.',
  booking: 'Se llena cuando el envío es de una reserva de servicio.',
  stay: 'Se llena cuando el envío es de una estadía de hotel.',
  product: 'Se llena cuando el envío es de un producto.',
  campaign: 'Solo se llena en campañas; en otros envíos sale el texto alternativo.',
};

const GROUP_ORDER: WaTemplateTokenGroup[] = [
  'customer',
  'order',
  'product',
  'booking',
  'stay',
  'promotion',
  'store',
  'extra',
];

function describe(label: string, context: TemplateVariableContext | undefined, fallback: string) {
  const parts = [label + '.'];
  if (context) parts.push(CONTEXT_DESCRIPTION[context]);
  if (fallback) parts.push(`Si falta el dato se envía «${fallback}».`);
  return parts.join(' ');
}

function contextOf(group: WaTemplateTokenGroup, key: string): TemplateVariableContext | undefined {
  return KEY_CONTEXT[key] ?? GROUP_CONTEXT[group];
}

function groupsFor(scope: MessageVariableScope | undefined): Set<WaTemplateTokenGroup> {
  return new Set(scope ? WA_TEMPLATE_SCOPE_GROUPS[scope] : GROUP_ORDER);
}

/**
 * r4 H13 · Point 9 groups variables by store, customer, order, products,
 * payment and invoice. The payment data an order send carries (`order.*`, the
 * same keys the resolver fills) is listed in its own «Pago» group, right
 * after the order; it is filled exactly when the order group is. Messages
 * carry no invoice data (`TemplateTokenResolver` has no invoice record), so
 * there is no «Factura» group to offer here.
 */
const PAYMENT_KEYS: ReadonlySet<string> = new Set(['order.payment_method', 'order.balance_due']);

type DisplayGroup = WaTemplateTokenGroup | 'payment';

const DISPLAY_ORDER: DisplayGroup[] = GROUP_ORDER.flatMap((group): DisplayGroup[] =>
  group === 'order' ? ['order', 'payment'] : [group],
);

const DISPLAY_LABEL: Record<DisplayGroup, string> = { ...WA_TEMPLATE_TOKEN_GROUP_LABEL, payment: 'Pago' };

function displayGroupOf(variable: { key: string; group: WaTemplateTokenGroup }): DisplayGroup {
  return PAYMENT_KEYS.has(variable.key) ? 'payment' : variable.group;
}

function toGroups(
  variables: (TemplateVariable & { group: WaTemplateTokenGroup })[],
  allowed: Set<WaTemplateTokenGroup>,
): TemplateVariableGroup[] {
  // A use is filtered by the data it fills (source group), then shown by display group.
  const filled = variables.filter((variable) => allowed.has(variable.group));
  return DISPLAY_ORDER.map((group) => ({
    key: group as TemplateVariableGroupKey,
    label: DISPLAY_LABEL[group],
    variables: filled
      .filter((variable) => displayGroupOf(variable) === group)
      .map((variable) => ({ ...variable, group: group as TemplateVariableGroupKey })),
  })).filter((group) => group.variables.length > 0);
}

/** Email catalog, optionally narrowed to the groups a use fills. */
export function buildEmailVariableCatalog(scope?: MessageVariableScope): TemplateVariableCatalog {
  const variables = EMAIL_TEMPLATE_VARIABLE_GROUPS.flatMap((group) =>
    group.variables.map((variable) => {
      const groupKey = group.key as WaTemplateTokenGroup;
      const context = contextOf(groupKey, variable.key);
      return {
        key: variable.key,
        label: variable.label,
        description: describe(variable.label, context, variable.fallback),
        group: groupKey,
        sample: variable.sample,
        fallback: variable.fallback,
        ...(context && { requires_context: context }),
      };
    }),
  );
  return { channel: 'email', ...(scope && { scope }), groups: toGroups(variables, groupsFor(scope)) };
}

/** WhatsApp catalog, optionally narrowed to the groups a use fills. */
export function buildWhatsappVariableCatalog(scope?: MessageVariableScope): TemplateVariableCatalog {
  const variables = WA_TEMPLATE_TOKENS.map((token) => {
    const context = contextOf(token.group, token.token);
    return {
      key: token.token,
      label: token.label,
      description: describe(token.label, context, token.fallback),
      group: token.group,
      sample: token.sample,
      fallback: token.fallback,
      ...(context && { requires_context: context }),
    };
  });
  return { channel: 'whatsapp', ...(scope && { scope }), groups: toGroups(variables, groupsFor(scope)) };
}

/** All the keys of a catalog. */
export function catalogKeys(catalog: TemplateVariableCatalog): Set<string> {
  return new Set(catalog.groups.flatMap((group) => group.variables.map((variable) => variable.key)));
}
