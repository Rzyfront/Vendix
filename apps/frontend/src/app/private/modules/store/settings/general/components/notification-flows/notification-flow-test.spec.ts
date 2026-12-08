import {
  EMAIL_TEST_DEFAULT_CUSTOMER_HINT,
  EMAIL_TEST_EMITTER_HINT,
  emailTestUnavailableReason,
} from './notification-flow-test';

describe('emailTestUnavailableReason (QUI-1196 r1 H4)', () => {
  const channels = (email: boolean) => ({ in_app: true, email, whatsapp: false });

  it('explains that an e-mail built by its module has no sample test', () => {
    expect(
      emailTestUnavailableReason({ audience: 'admin', channels: channels(true), templates: false }, true),
    ).toBe(EMAIL_TEST_EMITTER_HINT);
  });

  it('asks for a template to test the default e-mail of a customer notice', () => {
    const flow = { audience: 'customer' as const, channels: channels(true), templates: true };
    expect(emailTestUnavailableReason(flow, true)).toBe(EMAIL_TEST_DEFAULT_CUSTOMER_HINT);
    expect(emailTestUnavailableReason(flow, false)).toBeNull();
  });

  it('has nothing to explain when the e-mail can be tested or does not exist', () => {
    expect(
      emailTestUnavailableReason({ audience: 'admin', channels: channels(true), templates: true }, true),
    ).toBeNull();
    expect(
      emailTestUnavailableReason({ audience: 'customer', channels: channels(false), templates: true }, true),
    ).toBeNull();
  });
});
