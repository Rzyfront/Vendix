import { GMAIL_FORWARDING_SENDER, extractGmailForwardingCode, looksLikeGmailForwardingMail } from './gmail-forwarding-code.util';

describe('gmail-forwarding-code.util', () => {
  it('exposes the exact Google sender', () => {
    expect(GMAIL_FORWARDING_SENDER).toBe('forwarding-noreply@google.com');
  });

  it('extracts a single English or Spanish confirmation code', () => {
    expect(extractGmailForwardingCode('Please forward mail.\nConfirmation code: 123456789\n')).toBe('123456789');
    expect(extractGmailForwardingCode('Solicitud de reenvío.\nCódigo de confirmación - 654321\n')).toBe('654321');
  });

  it('accepts the same code repeated but rejects two different codes', () => {
    expect(extractGmailForwardingCode('forward\nConfirmation code: 123456\nConfirmation code: 123456')).toBe('123456');
    expect(extractGmailForwardingCode('forward\nConfirmation code: 123456\nConfirmation code: 654321')).toBeNull();
  });

  it('rejects text without a forwarding keyword, without code, or with a short/inline code', () => {
    expect(extractGmailForwardingCode('Confirmation code: 123456')).toBeNull();
    expect(extractGmailForwardingCode('forward but no code here')).toBeNull();
    expect(extractGmailForwardingCode('forward\nConfirmation code: 12345')).toBeNull();
    expect(extractGmailForwardingCode('forward\nyour Confirmation code: 123456 is here')).toBeNull();
  });

  it('rejects oversized text', () => {
    expect(extractGmailForwardingCode(`forward\nConfirmation code: 123456\n${'x'.repeat(256 * 1024)}`)).toBeNull();
  });

  it('keeps the first-gate keyword rule', () => {
    expect(looksLikeGmailForwardingMail('Confirmación')).toBe(true);
    expect(looksLikeGmailForwardingMail('hello')).toBe(false);
    expect(looksLikeGmailForwardingMail(undefined)).toBe(false);
  });
});
