import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowTrackingLinksService } from './workflow-tracking-links.service';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

const STORE = 7;
const ADMIN = 31;

function setup() {
  const db = {
    workflow_versions: { findFirst: jest.fn(async () => ({ definition: { name: 'Garantías' } })) },
    workflow_tracking_links: {
      findFirst: jest.fn(async () => ({ contact_name: 'Ana' })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 5,
        ...data,
        created_at: new Date(),
        revoked_at: null,
        last_used_at: null,
      })),
    },
  };
  const prisma = {
    workflow_instances: {
      findFirst: jest.fn(async () => ({ id: 9, organization_id: 2, reference: 'SOL-9', version_id: 3 })),
    },
    withoutScope: () => db,
  };
  const email = { sendEmail: jest.fn(async () => ({ success: true, messageId: '<id@ses>' })) };
  const service = new WorkflowTrackingLinksService(prisma as never, email as never);
  jest.spyOn(service, 'urlFor').mockResolvedValue('https://tienda.test/flujos/seguimiento/tok');
  return { service, email };
}

describe('WorkflowTrackingLinksService · inbox origin of the tracking email (QUI-1198)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('r4 H3: an admin re-sending the link is recorded as «Mensaje directo» with the admin as sender', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE, user_id: ADMIN } as never);
    const { service, email } = setup();
    await service.reissue(9, 'ana@correo.co');
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    const options = (email.sendEmail.mock.calls[0] as unknown[])[5] as { outbound_log: Record<string, unknown> };
    expect(options.outbound_log).toEqual({
      store_id: STORE,
      origin: 'direct',
      sent_by_user_id: ADMIN,
      origin_key: 'workflow_tracking_link',
      origin_name: 'Garantías',
      business_ref: { type: 'workflow_instance', id: 9 },
      protected_content: true,
    });
  });

  it('the link sent by the flow on submit stays «Flujo», automatic (no sender)', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined as never);
    const { service, email } = setup();
    await service.createForSubmit({
      store_id: STORE,
      organization_id: 2,
      instance_id: 9,
      reference: 'SOL-9',
      flow_name: 'Garantías',
      contact_name: 'Ana',
      contact_email: 'ana@correo.co',
      send_email: true,
    });
    const options = (email.sendEmail.mock.calls[0] as unknown[])[5] as { outbound_log: Record<string, unknown> };
    expect(options.outbound_log).toMatchObject({ origin: 'flow', origin_key: 'workflow_tracking_link' });
    expect(options.outbound_log).not.toHaveProperty('sent_by_user_id');
  });
});
