import { EMAIL_TEST_DEFAULT_SAMPLE_NOTE, EMAIL_TEST_NO_DEFAULT_NOTE, emailTestNote } from './notification-flow-test';

describe('emailTestNote (QUI-1196)', () => {
  const channels = (email: boolean) => ({ in_app: true, email, whatsapp: false });

  it('tells that an e-mail built by its module is tested with its default sample', () => {
    expect(emailTestNote({ audience: 'admin', channels: channels(true), templates: false }, true)).toBe(
      EMAIL_TEST_DEFAULT_SAMPLE_NOTE,
    );
  });

  it('tells that the default e-mail of a customer notice is tested with sample data', () => {
    const flow = { audience: 'customer' as const, channels: channels(true), templates: true };
    expect(emailTestNote(flow, true)).toBe(EMAIL_TEST_DEFAULT_SAMPLE_NOTE);
    expect(emailTestNote(flow, false)).toBeNull();
  });

  it('an order message without template says there is no default e-mail to test', () => {
    const flow = { audience: 'customer' as const, channels: channels(true), templates: true, default_email: false };
    expect(emailTestNote(flow, true)).toBe(EMAIL_TEST_NO_DEFAULT_NOTE);
    expect(emailTestNote(flow, false)).toBeNull();
  });

  it('has nothing to tell when the test is the real e-mail or there is no e-mail', () => {
    expect(emailTestNote({ audience: 'admin', channels: channels(true), templates: true }, true)).toBeNull();
    expect(emailTestNote({ audience: 'customer', channels: channels(false), templates: true }, true)).toBeNull();
  });
});
