import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { AIToolRegistry, toolPreviewHash } from '../../../ai-engine/tools/ai-tool-registry';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixWhatsappApprovalsService } from './approvals.service';
import { APPROVABLE_CHANGES, APPROVAL_READ_TOOL_NAMES } from './approval-changes';
import { CHOICE, readChoice, readCommand } from './assistant-commands';
import { CHANNEL_RULES, CHANNEL_RULES_WITH_CHANGES, CONSULT_TOOL_NAMES, consultTools } from './consult-tools';
import { FIXED_QUERIES, FixedQueriesService } from './fixed-queries.service';
import { safeReply } from './safe-reply';
import { VendixWhatsappAssistantService } from './vendix-whatsapp-assistant.service';

const NORTE = { id: 1, name: 'Tienda Norte' };
const SUR = { id: 2, name: 'Tienda Sur' };
const ALL = Object.values(FIXED_QUERIES).map(({ permission }) => permission);

function build(options: {
  stores?: { id: number; name: string }[];
  active_store_id?: number | null;
  permissions?: string[];
  linked?: boolean;
  approvals_on?: boolean;
  pending?: { id: number; status: 'pending' | 'awaiting_amount'; store_id: number };
} = {}) {
  const { stores = [NORTE], active_store_id = null, permissions = ALL, linked = true, approvals_on = false, pending } = options;
  const updateMany = jest.fn();
  const reply = jest.fn();
  const storesFor = jest.fn(async () => stores);
  const seen: unknown[] = [];
  const askFromChannel = jest.fn(async (_input: { tools: string[]; question: string; channel_rules: string }) => {
    seen.push(RequestContextService.asyncLocalStorage.getStore()?.store_id);
    return {
      reply: 'Vendiste **$10.000** ayer.',
      out_of_scope: false,
      conversation_id: 11,
      proposal: null as { tool: string; arguments: Record<string, unknown> } | null,
    };
  });
  const assertChannelAccess = jest.fn().mockResolvedValue(undefined);
  const answer = jest.fn().mockResolvedValue('cifras');
  const downloadAudio = jest.fn().mockResolvedValue({ status: 'ok', content: Buffer.from('x'), mimetype: 'audio/ogg' });
  const transcribe = jest.fn().mockResolvedValue({ text: '¿Cuánto vendí hoy?' });
  const canUseAIFeature = jest.fn().mockResolvedValue({ allowed: true });
  const approvals = {
    isOn: jest.fn(async () => approvals_on),
    open: jest.fn(async () => pending ?? null),
    transferChoices: jest.fn(async () => [] as { id: number; title: string; description: string }[]),
    typeAmount: jest.fn().mockResolvedValue(null),
    expired: jest.fn(async () => null),
    forgetExpired: jest.fn(),
    propose: jest.fn(async () => ({ step: 'ask', body: 'resumen', id: 5, store_id: 1 })),
    proposeTransfer: jest.fn(async () => ({ step: 'ask', body: 'resumen', id: 5, store_id: 1 })),
    approve: jest.fn(async () => ({ step: 'done', body: '✅ Listo' })),
    discard: jest.fn(async () => ({ step: 'done', body: 'Listo, no se aplicó nada.' })),
  };
  const registered = (name: string) =>
    Object.prototype.hasOwnProperty.call(APPROVABLE_CHANGES, name)
      ? { requiresConfirmation: true, preview: () => null }
      : { readOnly: true };
  const service = new VendixWhatsappAssistantService(
    {
      platform_whatsapp_links: {
        findFirst: async () => (linked ? { id: 7, user_id: 9, active_store_id } : null),
        updateMany,
      },
    } as never,
    {
      storesFor,
      context: async (user_id: number, store_id: number) => ({
        user_id,
        store_id,
        permissions,
        roles: ['admin'],
        is_super_admin: false,
        is_owner: false,
      }),
    } as never,
    { reply } as never,
    { downloadAudio } as never,
    { answer } as never,
    { askFromChannel, assertChannelAccess } as never,
    { get: registered } as never,
    { transcribe } as never,
    { canUseAIFeature } as never,
    approvals as never,
  );
  const send = async (input: any) => {
    await service.handle({ message_id: 'wamid.1', link_id: 7, to: '+573000000001', input });
    return reply.mock.calls.at(-1)?.[0];
  };
  return {
    say: (text: string) => send({ type: 'text', text }),
    tap: (id: string) => send({ type: 'choice', id }),
    audio: () => send({ type: 'audio', media_id: '1' }),
    updateMany, reply, storesFor, askFromChannel, assertChannelAccess, answer, downloadAudio, transcribe, canUseAIFeature, seen, approvals,
  };
}

describe('lo que la persona escribe', () => {
  it.each([
    ['¿Cuánto vendí hoy?', 'sales'],
    ['Hola, cuánto vendimos hoy', 'sales'],
    ['¿Qué se está acabando?', 'low_stock'],
    ['¿Qué cajas están abiertas?', 'cash'],
    ['pagos por confirmar', 'payments'],
    ['¿Hay pedidos nuevos?', 'orders'],
  ])('«%s» es una consulta fija', (text, query) => {
    expect(readCommand(text)).toEqual({ kind: 'query', query });
  });

  it.each(['¿Cuánto vendí ayer?', '¿Cuánto vendí hoy en línea?', '¿Cuánto vendí?', 'tengo una duda de mi tienda'])(
    '«%s» va a Vex: no responde otra cosa',
    (text) => expect(readCommand(text).kind).toBe('ask'),
  );

  it('reconoce AYUDA, TIENDA y SOPORTE, y descarta opciones ajenas', () => {
    expect(readCommand('AYUDA')).toEqual({ kind: 'help' });
    expect(readCommand('Tienda')).toEqual({ kind: 'stores', page: 1 });
    expect(readCommand('tienda Norte')).toEqual({ kind: 'stores', page: 1, name: 'norte' });
    expect(readCommand('quiero hablar con una persona')).toEqual({ kind: 'support' });
    expect(readChoice('wa:store:12')).toEqual({ kind: 'choose_store', store_id: 12 });
    for (const id of ['wa:store:0', 'wa:store:abc', 'wa:query:users', 'otra']) expect(readChoice(id)).toBeNull();
  });
});

describe('ventas de hoy', () => {
  it('dice que la cifra va sin impuestos y muestra los impuestos aparte', async () => {
    const queries = new FixedQueriesService(
      { stores: { findUnique: async () => ({ timezone: 'America/Bogota' }) } } as never,
      { currencies: { findUnique: async () => ({ symbol: '$', decimal_places: 0 }) } } as never,
      { getSalesSummary: async () => ({ total_revenue: 100_000, total_taxes: 19_000, total_orders: 1 }) } as never,
      {} as never,
      {} as never,
      { getStoreCurrency: async () => 'COP' } as never,
    );
    const body = await queries.answer('sales', NORTE);
    expect(body).toContain('Ventas sin impuestos: $100.000\nImpuestos cobrados: $19.000\nNúmero de ventas: 1');
    expect(body).not.toContain('Total');
  });
});

describe('lo que nunca sale por WhatsApp', () => {
  it.each([
    ['correo', 'Escríbele a ana@tienda.com', 'ana@tienda.com'],
    ['celular', 'Llama al 300 123 4567', '4567'],
    ['celular con indicativo', 'Su número es +573001234567.', '573001234567'],
    ['cédula', 'La cédula 1.020.304.567 es de Ana', '304'],
    ['NIT', 'NIT 900123456-7', '900123456'],
    ['cuenta', 'Cuenta de ahorros 123-456789-01', '456789'],
    ['tarjeta', 'Pagó con 4111 1111 1111 1111', '1111'],
    ['celular con paréntesis', 'Llama al (300) 123 4567', '4567'],
    ['celular con puntos', 'Llama al 300.123.4567', '4567'],
    ['fijo', 'Llama al 601 234 5678', '5678'],
    ['cédula con texto en medio', 'cédula del cliente: 1020304', '1020304'],
    ['documento del cliente', 'Documento del cliente: 1020304', '1020304'],
    ['enlace', 'Mira https://vendix.com/r/abc', 'https'],
  ])('oculta %s', (_what, text, secret) => expect(safeReply(text)).not.toContain(secret));

  it('no toca plata, fechas ni pedidos', () => {
    const text = 'Vendiste $12.500.000 el 2026-12-24 en 35 ventas; el pedido WA20261224001 vale $ 300.123.456.';
    expect(safeReply(text)).toBe(text);
  });

  it.each([
    'Código 7701234567890',
    'Código de barras: 7701234567890',
    'SKU 12345678901',
    'Referencia 99887766',
    'Vendiste 12500000',
    'El total es 12500000',
    'Fueron 12500000 pesos',
  ])('deja pasar «%s»', (text) => expect(safeReply(text)).toBe(text));

  it('usa el formato de WhatsApp y recorta', () => {
    expect(safeReply('## Ventas\n**$10**')).toBe('*Ventas*\n*$10*');
    expect(safeReply('hola '.repeat(2000)).length).toBeLessThan(4000);
  });
});

describe('herramientas de Vex por WhatsApp (S19)', () => {
  const tool = (extra: object) => ({ readOnly: true, ...extra });

  it('solo pasan las de lectura, aunque alguna de la lista cambie de tipo', () => {
    const registry: Record<string, object> = {
      get_sales_report: tool({}),
      list_orders: tool({ requiresConfirmation: true }),
      find_order: tool({ clientSide: true }),
      get_order: { readOnly: false },
      adjust_stock: tool({}),
    };
    expect(consultTools({ get: (name: string) => registry[name] } as unknown as AIToolRegistry)).toEqual([
      'get_sales_report',
    ]);
  });

  it('no incluye clientes, nómina ni cuentas', () => {
    expect(CONSULT_TOOL_NAMES.join()).not.toMatch(/customer|payroll|employee|bank|endpoint|create|update|delete/);
  });
});

describe('VendixWhatsappAssistantService', () => {
  it('una consulta fija responde sin IA y con la tienda en el contexto', async () => {
    const t = build();
    const sent = await t.say('¿Cuánto vendí hoy?');
    expect(t.answer).toHaveBeenCalledWith('sales', NORTE);
    expect(t.askFromChannel).not.toHaveBeenCalled();
    expect(sent).toMatchObject({ kind: 'ask:sales', body: 'cifras', store_id: 1, link_id: 7, user_id: 9 });
  });

  it('sin permiso no hay dato ni opción en el menú', async () => {
    const t = build({ permissions: ['store:orders:read'] });
    const sent = await t.say('¿Cuánto vendí hoy?');
    expect(t.answer).not.toHaveBeenCalled();
    expect(sent.body).toBe('No tienes permiso para ver «Ventas de hoy» en *Tienda Norte*.');
    const titles = (await t.say('menú')).interactive.rows.map((row: { title: string }) => row.title);
    expect(titles).toEqual(['Pedidos nuevos', 'Hablar con soporte']);
  });

  it('con varias tiendas pide elegir y confirma la elegida', async () => {
    const t = build({ stores: [NORTE, SUR] });
    const asked = await t.say('¿Cuánto vendí hoy?');
    expect(asked.body).toBe('¿Qué tienda quieres consultar?');
    expect(asked.interactive.rows.map((row: { id: string }) => row.id)).toEqual([CHOICE.store(1), CHOICE.store(2)]);
    expect(t.answer).not.toHaveBeenCalled();

    const chosen = await t.tap(CHOICE.store(1));
    expect(chosen.body).toBe('Ahora consultas *Tienda Norte*.');
    expect(t.updateMany).toHaveBeenCalledWith({ where: { id: 7, status: 'active' }, data: { active_store_id: 1 } });
    expect((await t.say('tienda sur')).body).toBe('Ahora consultas *Tienda Sur*.');
  });

  it('un botón viejo de una tienda que ya no tiene no la abre', async () => {
    const t = build({ stores: [NORTE] });
    expect((await t.tap(CHOICE.store(2))).body).toBe('Ya no puedes consultar esa tienda. Elige otra.');
    expect(t.updateMany).not.toHaveBeenCalled();
  });

  it('si perdió la tienda que consultaba no salta sola a otra', async () => {
    const t = build({ stores: [NORTE], active_store_id: 2 });
    expect((await t.say('¿Cuánto vendí hoy?')).body).toBe('Ya no puedes consultar la tienda que tenías. Elige otra.');
    expect(t.answer).not.toHaveBeenCalled();
  });

  it('reparte más de diez tiendas en páginas de Meta', async () => {
    const stores = Array.from({ length: 23 }, (_, i) => ({ id: i + 1, name: `Tienda con un nombre muy largo ${i + 1}` }));
    const t = build({ stores });
    const ids: string[] = [];
    let next = CHOICE.stores();
    for (let page = 0; page < 3; page++) {
      const { rows } = (await t.tap(next)).interactive;
      expect(rows.length).toBeLessThanOrEqual(10);
      for (const row of rows) expect(row.title.length).toBeLessThanOrEqual(24);
      next = rows.at(-1).id;
      ids.push(...rows.slice(0, -1).map((row: { id: string }) => row.id));
    }
    expect(new Set(ids).size).toBe(23);
  });

  it('lo demás va a Vex, solo con herramientas de consulta y en la tienda de la persona', async () => {
    const t = build({ stores: [NORTE, SUR], active_store_id: 2 });
    const sent = await t.say('¿Cuánto vendí ayer?');
    expect(t.seen).toEqual([2]);
    expect(t.askFromChannel.mock.calls[0][0].tools).toEqual([...CONSULT_TOOL_NAMES]);
    expect(sent).toMatchObject({ kind: 'ask:vex', body: '*Tienda Sur*\nVendiste *$10.000* ayer.' });
  });

  it('AYUDA responde aunque falte elegir la tienda o la haya perdido', async () => {
    for (const options of [{ stores: [NORTE, SUR] }, { stores: [NORTE], active_store_id: 2 }]) {
      const sent = await build(options).say('AYUDA');
      expect(sent.body).toContain('SOPORTE: hablar con una persona.');
      expect(sent.interactive.buttons).toContainEqual({ id: CHOICE.support, title: 'Hablar con soporte' });
    }
  });

  it('si falla la lectura de sus tiendas, le pide intentar de nuevo', async () => {
    const t = build();
    t.storesFor.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect((await t.say('¿Cuánto vendí hoy?')).body).toBe('No pude responder ahora. Intenta de nuevo en un momento.');
  });

  it('la pregunta no queda como título en el Historial de la tienda', async () => {
    const t = build();
    await t.say('¿Cuánto vendí ayer?');
    expect(t.askFromChannel.mock.calls[0][0]).toMatchObject({ title: 'Consulta por WhatsApp' });
  });

  it('un tema ajeno se rechaza y ofrece una persona de soporte', async () => {
    const t = build();
    t.askFromChannel.mockResolvedValue({
      reply: 'Solo te ayudo con tu negocio.',
      out_of_scope: true,
      conversation_id: 11,
      proposal: null,
    });
    const sent = await t.say('escríbeme un poema');
    expect(sent.body).toBe('Solo te ayudo con tu negocio.');
    expect(sent.interactive.buttons).toContainEqual({ id: CHOICE.support, title: 'Hablar con soporte' });
    expect((await t.tap(CHOICE.support)).body).toContain('https://wa.me/');
  });

  it.each([
    [ErrorCodes.AI_POOL_001, 'Llegaste al tope.', 'Llegaste al tope. El menú sigue funcionando.'],
    [ErrorCodes.AI_AGENT_004, undefined, 'Vex está apagado en *Tienda Norte*.'],
    [ErrorCodes.SUBSCRIPTION_005, undefined, 'El plan de *Tienda Norte*'],
  ])('explica por qué Vex no responde (%#)', async (entry, detail, expected) => {
    const t = build();
    t.askFromChannel.mockRejectedValue(new VendixHttpException(entry, detail));
    expect((await t.say('¿Cuánto vendí ayer?')).body).toContain(expected);
  });

  it('un error no deja a la persona sin respuesta ni le muestra el detalle', async () => {
    const t = build();
    t.askFromChannel.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'));
    expect((await t.say('¿Cuánto vendí ayer?')).body).toBe('No pude responder ahora. Intenta de nuevo en un momento.');
  });

  it('desconectada o sin tiendas no recibe nada', async () => {
    for (const options of [{ linked: false }, { stores: [] }]) {
      const t = build(options);
      await t.say('¿Cuánto vendí hoy?');
      expect(t.reply).not.toHaveBeenCalled();
    }
  });

  it('un audio se responde como texto', async () => {
    const t = build();
    expect(await t.audio()).toMatchObject({ kind: 'ask:sales', body: 'cifras' });
  });

  it('sin voz en el plan o sin cupo no gasta en el audio', async () => {
    const no_plan = build();
    no_plan.canUseAIFeature.mockResolvedValue({ allowed: false });
    expect((await no_plan.audio()).body).toBe('No puedo oír audios con tu plan. Escríbeme la pregunta.');
    const no_quota = build();
    no_quota.assertChannelAccess.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001, 'Sin cupo.'));
    expect((await no_quota.audio()).body).toBe('Sin cupo. El menú sigue funcionando.');
    for (const t of [no_plan, no_quota]) {
      expect(t.downloadAudio).not.toHaveBeenCalled();
      expect(t.transcribe).not.toHaveBeenCalled();
    }
  });
});

describe('aprobar cambios desde el chat', () => {
  const proposal = { tool: 'update_product_price', arguments: { product_id: 1 } };
  const WHO = { link_id: 7, user_id: 9 };

  it('apagado: Vex no conoce ninguna herramienta que cambie datos', async () => {
    const t = build();
    await t.say('cámbiale el precio al café');
    const { tools, channel_rules } = t.askFromChannel.mock.calls[0][0];
    expect(tools).toEqual([...CONSULT_TOOL_NAMES]);
    expect(channel_rules).toBe(CHANNEL_RULES);
  });

  it('encendido: ofrece solo la lista cerrada y el cambio sale con «Aprobar» y «Cancelar»', async () => {
    const t = build({ approvals_on: true });
    t.askFromChannel.mockResolvedValue({ reply: 'Ya lo cambié', out_of_scope: false, conversation_id: 11, proposal });
    const sent = await t.say('cámbiale el precio al café');
    const { tools, channel_rules } = t.askFromChannel.mock.calls[0][0];
    expect(tools).toEqual([...CONSULT_TOOL_NAMES, ...APPROVAL_READ_TOOL_NAMES, ...Object.keys(APPROVABLE_CHANGES)]);
    expect(channel_rules).toBe(CHANNEL_RULES_WITH_CHANGES);
    expect(t.approvals.propose).toHaveBeenCalledWith(WHO, NORTE, { ...proposal, conversation_id: 11 });
    // Lo que escribió la IA no sale: el resumen es de Vendix.
    expect(sent).toMatchObject({
      kind: 'approval:ask',
      body: 'resumen',
      interactive: { buttons: [{ id: CHOICE.approve(5), title: 'Aprobar' }, { id: CHOICE.discard(5), title: 'Cancelar' }] },
    });
  });

  it('una propuesta fuera de la lista no llega a la persona', async () => {
    const t = build({ approvals_on: true });
    t.askFromChannel.mockResolvedValue({
      reply: '', out_of_scope: false, conversation_id: 11, proposal: { tool: 'run_payroll', arguments: {} },
    });
    expect((await t.say('paga la nómina')).kind).toBe('ask_error');
    expect(t.approvals.propose).not.toHaveBeenCalled();
  });

  it('los botones responden sin pasar por Vex', async () => {
    const t = build({ stores: [NORTE, SUR] });
    expect((await t.tap(CHOICE.approve(5))).body).toBe('✅ Listo');
    expect(t.approvals.approve).toHaveBeenCalledWith(WHO, 5);
    await t.tap(CHOICE.discard(5));
    expect(t.approvals.discard).toHaveBeenCalledWith(WHO, 5);
    expect(t.askFromChannel).not.toHaveBeenCalled();
  });

  it('escribir «sí» no aprueba: recuerda el botón', async () => {
    const t = build({ approvals_on: true, pending: { id: 5, status: 'pending', store_id: 1 } });
    const sent = await t.say('Sí');
    expect(sent.body).toBe('Para aprobarlo, toca *Aprobar*.');
    expect(sent.interactive.buttons[0]).toEqual({ id: CHOICE.approve(5), title: 'Aprobar' });
    expect(t.approvals.approve).not.toHaveBeenCalled();
  });

  it('un audio nunca aprueba, ni con el valor exacto', async () => {
    const t = build({ approvals_on: true, pending: { id: 5, status: 'awaiting_amount', store_id: 1 } });
    for (const text of ['Sí', '150000']) {
      t.transcribe.mockResolvedValue({ text });
      await t.audio();
    }
    expect(t.approvals.approve).not.toHaveBeenCalled();
    expect(t.approvals.typeAmount).not.toHaveBeenCalled();
  });

  it('con un cambio pendiente, una pregunta se responde igual', async () => {
    const t = build({ approvals_on: true, pending: { id: 5, status: 'awaiting_amount', store_id: 1 } });
    expect((await t.say('¿Cuánto vendí hoy?')).kind).toBe('ask:sales');
  });

  it('los pagos por confirmar se eligen de la lista', async () => {
    const t = build();
    t.approvals.transferChoices.mockResolvedValue([{ id: 3, title: '$45.000', description: 'Enviada hoy' }]);
    expect((await t.say('pagos por confirmar')).interactive.rows[0]).toMatchObject({ id: CHOICE.transfer(3), title: '$45.000' });
    await t.tap(CHOICE.transfer(3));
    expect(t.approvals.proposeTransfer).toHaveBeenCalledWith(WHO, NORTE, 3);
  });

  it('aplicar un pago comprobado dice que no hay pantalla: el ticket lo saca el equipo que cobró', async () => {
    const preview = { status: 'ok' as const, target: 'Aplicar el pago', changes: [] };
    const apply = jest.fn().mockResolvedValue({ applied_to: { order_label: 'Orden 12' } });
    const service = Object.assign(Object.create(VendixWhatsappApprovalsService.prototype), {
      checks: { apply },
      queries: { exactMoney: async () => String },
      readCheckedPayment: async () => ({ amount: 5000, preview }),
    });
    const outcome = await service.applyCheckedPayment(
      { arguments: { check_id: 9, payment_ref: 'order_payment:10' }, preview_hash: toolPreviewHash(preview) },
      { permissions: ['store:payments:validate'] },
      { started: false },
    );
    expect(outcome.status).toBe('applied');
    expect(apply).toHaveBeenCalledWith(9, 'order_payment:10', { unattended: true });
    // Si la caja recargó la página, ya no lo saca sola: la respuesta dice dónde imprimirlo.
    expect(outcome.text).toMatch(/el ticket no salió en la caja, imprímelo desde la orden/);
  });

  describe('cobrar por WhatsApp avisa que el ticket no sale solo', () => {
    const NOTICE = /El ticket no sale solo desde WhatsApp/;
    const charge = async (output: object) => {
      const service = Object.assign(Object.create(VendixWhatsappApprovalsService.prototype), {
        tools: { get: () => ({ requiresConfirmation: true, preview: () => undefined }) },
        chat: { assertVexAccess: async () => undefined },
        recordInVex: jest.fn().mockResolvedValue(undefined),
        engine: {
          apply: async (_row: unknown, _user: number, channel: any) => {
            await channel.onApplied({ args: {}, output: JSON.stringify(output), summary: null });
            return { status: 'applied', text: '✅ Listo.' };
          },
        },
      });
      return (await service.applyTool({ action: 'pay_order' }, 1, NORTE, { started: false })).text;
    };

    it.each([
      ['orden pagada', { ticket_cobro: { order_id: 7 }, quedo: { saldo_pendiente: 0 } }],
      ['último abono de la cartera', { ticket_cobro: { order_id: 7, invoice: false }, resultado: { account: { balance: '0' } } }],
    ])('%s: avisa', async (_case, output) => {
      expect(await charge(output)).toMatch(NOTICE);
    });

    it.each([
      ['abono que deja saldo', { ticket_cobro: { order_id: 7 }, quedo: { saldo_pendiente: 500 } }],
      ['cartera con saldo', { ticket_cobro: { order_id: 7 }, resultado: { account: { balance: '500' } } }],
      ['pago por confirmar', { ticket_cobro: { order_id: 7 }, quedo: { saldo_pendiente: 0, cobro_por_confirmar: 500 } }],
      ['pago en línea por aprobar', { ticket_cobro: { order_id: 7, pending: true } }],
      ['cambio que no cobra', { summary: 'Cambié el precio.' }],
    ])('%s: no avisa', async (_case, output) => {
      expect(await charge(output)).toBe('✅ Listo.');
    });

    it.each([
      ['de una reserva', { order_id: 7 }, true],
      ['sin orden', {}, false],
    ])('confirmar una transferencia %s', async (_case, data, warns) => {
      const preview = { status: 'ok' as const, target: 'Confirmar una transferencia', changes: [] };
      const service = Object.assign(Object.create(VendixWhatsappApprovalsService.prototype), {
        transfers: { confirm: async () => ({ success: true, data }) },
        queries: { exactMoney: async () => String },
        readTransfer: async () => ({ amount: 5000, preview }),
      });
      const { text } = await service.applyTransfer(
        { arguments: { payment_request_id: 3 }, preview_hash: toolPreviewHash(preview) },
        { permissions: ['store:payment_requests:manage'] },
        { started: false },
      );
      expect(NOTICE.test(text)).toBe(warns);
    });
  });
});
