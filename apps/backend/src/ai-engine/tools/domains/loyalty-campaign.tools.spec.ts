import { createLoyaltyCampaignTools } from './loyalty-campaign.tools';

/** QUI-1492 — la campaña por la tarjeta: Vex la deja en borrador, nunca la envía. */

const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11, roles: [] };
const ARGS = { name: 'Vuelve', segment_ids: [1], benefit: 'early_reward', message: 'Te adelantamos el premio' };

function setup(estimate: Record<string, unknown> = {}) {
  const campaigns = {
    estimate: jest.fn().mockResolvedValue({
      recipients: 12,
      max_recipients: 500,
      exceeds_max_recipients: false,
      notices_off: false,
      prize_cost: { amount: 108_000, currency: 'COP', basis: 'cost', uses_left: null },
      ...estimate,
    }),
    create: jest.fn().mockResolvedValue({ id: 6, name: 'Vuelve', estimate: { recipients: 12 } }),
    get: jest.fn().mockResolvedValue({ id: 6, name: 'Vuelve', status: 'draft', body: ARGS.message }),
    timezone: jest.fn().mockResolvedValue('America/Bogota'),
    send: jest.fn(),
    launch: jest.fn(),
  };
  const [tool, ...others] = createLoyaltyCampaignTools({
    crmCampaignsService: campaigns,
    crmSegmentsService: { get: jest.fn().mockResolvedValue({ id: 1, name: 'No han vuelto' }) },
  } as never);
  return {
    campaigns,
    tool,
    others,
    preview: (over: object = {}) => tool.preview!({ ...ARGS, ...over }, CONTEXT as never),
    run: async (over: object = {}) => JSON.parse(await tool.handler!({ ...ARGS, ...over }, CONTEXT as never)),
  };
}

describe('prepare_loyalty_campaign', () => {
  it('pide el permiso de campañas y aprobar la vista previa', () => {
    const { tool, others } = setup();
    expect(others).toEqual([]);
    expect(tool).toMatchObject({
      domain: 'loyalty',
      requiredPermissions: ['store:crm_campaigns:send'],
      requiresConfirmation: true,
    });
    expect(tool.readOnly).toBeFalsy();
  });

  it('muestra a quién llega y cuánto cuesta, sin guardar nada', async () => {
    const { campaigns, preview } = setup();
    const shown = await preview();
    expect(shown.status).toBe('ok');
    expect(shown.changes.map(({ field, to }) => [field, to])).toEqual([
      ['segments', 'No han vuelto'],
      ['benefit', 'Premio adelantado'],
      ['message', ARGS.message],
      ['recipients', 12],
      ['prize_cost', 'Hasta $108.000 en premios'],
    ]);
    expect(shown.message).toContain('no se envía nada');
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it.each(['2027-01-03T23:59:00-05:00', '2027-01-04T04:59:00Z'])(
    'dice hasta cuándo dura el doble sello con el día y la hora de la tienda (%s)',
    async (double_stamp_until) => {
      const { campaigns, preview, run } = setup();
      const over = { benefit: 'double_stamp', double_stamp_until };
      const until = (await preview(over)).changes.find(({ field }) => field === 'double_stamp_until')?.to;
      expect(String(until)).toMatch(/^domingo, 3 de enero de 2027.*11:59\sp\.\sm\.$/);
      await run(over);
      expect(campaigns.create).toHaveBeenCalledWith(
        expect.objectContaining({ loyalty_benefit: expect.objectContaining({ ends_at: double_stamp_until }) }),
      );
    },
  );

  it('guarda un solo borrador por la tarjeta, lo relee y no lo envía', async () => {
    const { campaigns, run } = setup();
    expect(await run()).toMatchObject({ verificado: true, data: { campaign_id: 6, recipients: 12 } });
    expect(campaigns.create).toHaveBeenCalledTimes(1);
    expect(campaigns.create).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'loyalty_card', loyalty_benefit: expect.objectContaining({ kind: 'early_reward' }) }),
    );
    expect(campaigns.send).not.toHaveBeenCalled();
    expect(campaigns.launch).not.toHaveBeenCalled();
  });

  it('avisa si no le llegaría a nadie', async () => {
    expect(await setup({ notices_off: true, recipients: 0 }).preview()).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('apagó los avisos'),
    });
  });

  it.each([
    [{ segment_ids: [] }, 'a quién va dirigida'],
    [{ benefit: 'regalo' }, 'doble sello, premio adelantado o cupón'],
    [{ benefit: 'double_stamp' }, 'hasta qué día y hora'],
    // Sin zona horaria no se sabe cuándo termina.
    [{ benefit: 'double_stamp', double_stamp_until: '2030-01-31T23:59:00' }, 'hasta qué día y hora'],
    [{ benefit: 'coupon' }, 'Falta el cupón'],
    [{ message: 'x'.repeat(161) }, '160 caracteres'],
  ])('rechaza %j', async (over, message) => {
    const { campaigns, preview, run } = setup();
    expect(await preview(over)).toMatchObject({ status: 'error', message: expect.stringContaining(message) });
    expect((await run(over)).error).toContain(message);
    expect(campaigns.create).not.toHaveBeenCalled();
  });
});
