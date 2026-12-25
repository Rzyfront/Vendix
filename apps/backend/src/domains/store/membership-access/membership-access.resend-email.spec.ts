import { RequestContextService } from '@common/context/request-context.service';
import { MembershipAccessService } from './membership-access.service';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

const STORE = 4;
const OPERATOR = 12;
const CUSTOMER = 50;

function setup() {
  const credentials = {
    findFirst: jest.fn(async () => ({
      id: 1,
      credential_type: 'pin',
      credential_value: '482913',
      customer_id: CUSTOMER,
    })),
  };
  const prisma = {
    withoutScope: () => ({ membership_access_credentials: credentials }),
    users: {
      findUnique: jest.fn(async () => ({
        id: CUSTOMER,
        first_name: 'Ana',
        last_name: 'Socia',
        email: 'ana@correo.co',
      })),
    },
  };
  const email = { sendEmail: jest.fn(async () => ({ success: true, messageId: '<id@ses>' })) };
  const branding = { getNames: jest.fn(async () => ({ storeName: 'Gimnasio A' })) };
  const service = new MembershipAccessService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    email as never,
    branding as never,
    {} as never,
  );
  return { service, email };
}

const outboundLog = (email: { sendEmail: jest.Mock }) =>
  ((email.sendEmail.mock.calls[0] as unknown[])[5] as { outbound_log: Record<string, unknown> })
    .outbound_log;

describe('MembershipAccessService.resendCredentialEmail · inbox origin (QUI-1198 r4 H3)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('an operator re-sending the credential is recorded as «Mensaje directo» with the operator as sender', async () => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE, user_id: OPERATOR } as never);
    const { service, email } = setup();
    await expect(service.resendCredentialEmail(1)).resolves.toEqual({
      email_sent: true,
      email_error: null,
    });
    expect(outboundLog(email)).toEqual({
      store_id: STORE,
      origin: 'direct',
      origin_key: 'membership_access_credentials',
      customer_id: CUSTOMER,
      sent_by_user_id: OPERATOR,
      protected_content: true,
    });
  });

  it('without a user in the request it stays an automatic «Notificación»', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE } as never);
    const { service, email } = setup();
    await service.resendCredentialEmail(1);
    expect(outboundLog(email)).toMatchObject({ origin: 'notification' });
    expect(outboundLog(email)).not.toHaveProperty('sent_by_user_id');
  });
});
