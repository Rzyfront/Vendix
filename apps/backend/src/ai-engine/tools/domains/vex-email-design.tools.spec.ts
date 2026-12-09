import { RequestContextService } from '@common/context/request-context.service';
import { EmailVexDesignService } from '../../../domains/store/email-vex-design/email-vex-design.service';
import { createVexEmailDesignTools } from './vex-email-design.tools';
import {
  buildEmailVariableCatalog,
  catalogKeys,
} from '../../../domains/store/templates/variables/message-variables.catalog';
import { findInvalidEmailVariables } from '../../../domains/store/templates/variables/template-variables.validator';

const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:email_templates:write', 'store:templates:manage'],
} as any;

const BASE = `<mjml><mj-body><mj-section><mj-column><mj-text>Hola {{customer.first_name|cliente}}</mj-text></mj-column></mj-section></mj-body></mjml>`;
const wrap = (inner: string) =>
  `<mjml><mj-body><mj-section><mj-column>${inner}</mj-column></mj-section></mj-body></mjml>`;

async function setup() {
  const service = new EmailVexDesignService();
  await service.initOrSyncSession({
    storeId: 22,
    userId: 88,
    conversationId: 5,
    templateKey: 'new',
    draft: { subject: 'Asunto base', mjml: BASE },
  });
  const byName = Object.fromEntries(
    createVexEmailDesignTools({ design: service }).map((t) => [t.name, t]),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(
      (await RequestContextService.run(ctx, () =>
        byName[name].handler!(args, { store_id: 22, conversation_id: 5 } as any),
      )) as string,
    );
  return { service, byName, call };
}

describe('vex_email_* tools (diseñador de correos)', () => {
  it('registra las tres herramientas con el permiso de escritura de plantillas', async () => {
    const { byName } = await setup();
    expect(Object.keys(byName).sort()).toEqual(['vex_email_apply', 'vex_email_discard', 'vex_email_read']);
    for (const tool of Object.values(byName)) {
      expect(tool.requiredPermissions).toEqual(['store:templates:manage']);
    }
  });

  it('vex_email_read devuelve asunto, MJML y las variables permitidas', async () => {
    const { call } = await setup();
    const out = await call('vex_email_read');
    expect(out.data.subject).toBe('Asunto base');
    expect(out.data.mjml).toBe(BASE);
    expect(out.data.allowed_tokens).toEqual(expect.arrayContaining(['store.logo_url', 'store.url']));
  });

  it('acepta un documento válido con logo y botón a la tienda', async () => {
    const { call } = await setup();
    const doc = wrap(
      '<mj-image src="{{store.logo_url}}" alt="{{store.name}}" /><mj-button href="{{store.url}}">Ir a la tienda</mj-button>',
    );
    const out = await call('vex_email_apply', { mjml: doc, subject: 'Navidad', summary: 'Promo de Navidad' });
    expect(out.error).toBeUndefined();
    expect(out.data.summary).toBe('Promo de Navidad');
    expect(out.data.history_depth).toBe(1);
  });

  it.each([
    ['mj-raw', wrap('<mj-raw><b>x</b></mj-raw>')],
    ['script', wrap('<mj-text><script>alert(1)</script></mj-text>')],
    ['iframe', wrap('<mj-text><iframe src="https://x.co"></iframe></mj-text>')],
    ['atributo on*', wrap('<mj-text><a onclick="x()">hola</a></mj-text>')],
    ['atributo on* sin espacio', wrap('<mj-text><img/onerror=alert(1) src=x></mj-text>')],
    ['javascript:', wrap('<mj-button href="javascript:alert(1)">Ir</mj-button>')],
    ['javascript: con entidades', wrap('<mj-button href="&#106;avascript:alert(1)">Ir</mj-button>')],
    ['variable desconocida', wrap('<mj-text>{{foo.bar}}</mj-text>')],
    ['sin mj-body', '<mjml><mj-head></mj-head></mjml>'],
    ['sin raíz mjml', '<mj-body></mj-body>'],
    ['@import en mj-style', '<mjml><mj-head><mj-style>@import url(x);</mj-style></mj-head><mj-body></mj-body></mjml>'],
  ])('rechaza %s sin tocar el borrador', async (_label, doc) => {
    const { call, service } = await setup();
    const out = await call('vex_email_apply', { mjml: doc, summary: 'x' });
    expect(out.error).toBeTruthy();
    expect(out.next_step).toBeTruthy();
    expect(out.issues.length).toBeGreaterThan(0);
    expect((await service.getState(22, 5))?.mjml).toBe(BASE);
  });

  it('el rechazo por variable desconocida lista las permitidas', async () => {
    const { call } = await setup();
    const out = await call('vex_email_apply', { mjml: wrap('<mj-text>{{foo.bar}}</mj-text>'), summary: 'x' });
    expect(out.issues[0].message).toContain('{{foo.bar}}');
    expect(out.issues[0].message).toContain('{{customer.first_name}}');
  });

  it('valida las variables con la misma regla que Guardar: rechaza lo que Guardar rechaza y acepta lo que acepta (QUI-1199 S7)', async () => {
    const cases = [
      '{{customer.first_name}}',
      '{{customer.first_name|cliente}}',
      '{{ store.name }}',
      '{{foo.bar}}',
      '{{customer.first_name',
      '{{store.nombre}}',
    ];
    for (const token of cases) {
      const { call } = await setup();
      const out = await call('vex_email_apply', { mjml: wrap(`<mj-text>${token}</mj-text>`), summary: 'x' });
      const saveIssues = findInvalidEmailVariables([{ field: 'mjml', text: token }]);
      expect({ token, rejected: Boolean(out.error) }).toEqual({ token, rejected: saveIssues.length > 0 });
    }
  });

  it('una variable no válida en el asunto también se rechaza', async () => {
    const { call, service } = await setup();
    const out = await call('vex_email_apply', { mjml: BASE, subject: 'Hola {{cliente.nombre}}', summary: 'x' });
    expect(out.error).toBeTruthy();
    expect(out.issues[0].code).toBe('TOKEN_INVALID');
    expect(out.issues[0].message).toContain('{{cliente.nombre}}');
    expect((await service.getState(22, 5))?.subject).toBe('Asunto base');
  });

  it('cada variable del catálogo único de correo se acepta', async () => {
    const keys = [...catalogKeys(buildEmailVariableCatalog())];
    const { call } = await setup();
    const out = await call('vex_email_apply', {
      mjml: wrap(`<mj-text>${keys.map((key) => `{{${key}}}`).join(' ')}</mj-text>`),
      summary: 'todas',
    });
    expect(out.error).toBeUndefined();
  });

  it('acepta los tokens nuevos de reserva, estadía, servicio y orden (Rafael 7-dic)', async () => {
    const { call } = await setup();
    const tokens =
      '{{booking.duration}} {{booking.location}} {{booking.status}} {{booking.balance_due}} ' +
      '{{stay.room_type}} {{stay.nights}} {{stay.guests}} {{product.duration}} ' +
      '{{order.scheduled_date}} {{order.scheduled_slot}} {{order.payment_method}} {{order.carrier}}';
    const out = await call('vex_email_apply', {
      mjml: wrap(`<mj-text>${tokens}</mj-text><mj-button href="{{booking.manage_url}}">Reprogramar</mj-button>`),
      summary: 'Datos de la reserva',
    });
    expect(out.error).toBeUndefined();
    expect(out.data.summary).toBe('Datos de la reserva');
    const read = await call('vex_email_read');
    expect(read.data.allowed_tokens).toEqual(expect.arrayContaining(['stay.precheckin_url', 'order.shipping_address']));
  });

  it('rechaza documentos de más de 200 KB', async () => {
    const { call } = await setup();
    const big = wrap(`<mj-text>${'a'.repeat(205 * 1024)}</mj-text>`);
    const out = await call('vex_email_apply', { mjml: big, summary: 'x' });
    expect(out.issues[0].code).toBe('MJML_TOO_LARGE');
  });

  it('vex_email_discard restaura el borrador previo y falla si no hay nada que deshacer', async () => {
    const { call, service } = await setup();
    const empty = await call('vex_email_discard');
    expect(empty.error).toBeTruthy();

    await call('vex_email_apply', { mjml: wrap('<mj-text>Nuevo</mj-text>'), subject: 'Otro', summary: 'Cambio' });
    const undone = await call('vex_email_discard');
    expect(undone.error).toBeUndefined();
    const state = await service.getState(22, 5);
    expect(state?.mjml).toBe(BASE);
    expect(state?.subject).toBe('Asunto base');
  });

  it('exige la conversación del turno', async () => {
    const { byName } = await setup();
    const raw = await RequestContextService.run(ctx, () =>
      byName['vex_email_read'].handler!({ conversation_id: 5 }, { store_id: 22 } as any),
    );
    expect(JSON.parse(raw as string).error).toContain('conversación');
  });

  it('sin el switch de plan responde con el detalle del gate y no aplica', async () => {
    const service = new EmailVexDesignService();
    await service.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 5, templateKey: 'new', draft: { subject: 's', mjml: BASE },
    });
    const planFeatures = {
      assertIncludes: jest.fn().mockRejectedValue(new Error('Plan sin Vex')),
    };
    const tool = createVexEmailDesignTools({ design: service, planFeatures }).find(
      (t) => t.name === 'vex_email_apply',
    )!;
    const out = JSON.parse(
      (await RequestContextService.run(ctx, () =>
        tool.handler!({ mjml: wrap('<mj-text>x</mj-text>'), summary: 'x' }, { store_id: 22, conversation_id: 5 } as any),
      )) as string,
    );
    expect(out.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect((await service.getState(22, 5))?.mjml).toBe(BASE);
    expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', 22);
  });
});
