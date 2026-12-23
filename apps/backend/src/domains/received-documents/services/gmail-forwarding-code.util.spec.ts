import {
  GMAIL_FORWARDING_SENDER,
  extractGmailForwardingCode,
  extractGmailForwardingLink,
  looksLikeGmailForwardingMail,
  normalizeGmailForwardingLink,
} from './gmail-forwarding-code.util';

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

  it('extracts the confirmation link and ignores the cancel link', () => {
    const confirm = 'https://mail-settings.google.com/mail/vf-%5BANGjdJ-x_1%5D-abc';
    const cancel = 'https://mail-settings.google.com/mail/uf-%5BANGjdJ-x_1%5D-abc';
    expect(extractGmailForwardingLink(`Confirm:\n${confirm}\nCancel:\n${cancel}`)).toBe(confirm);
    expect(extractGmailForwardingLink(`<a href="${confirm}">x</a> ${confirm}.`)).toBe(confirm);
    expect(extractGmailForwardingLink(`Confirmar [${confirm}]`)).toBe(confirm);
    expect(extractGmailForwardingLink('https://mail.google.com/mail/vf-[tok]')).toBe('https://mail.google.com/mail/vf-[tok]');
    expect(extractGmailForwardingLink(cancel)).toBeNull();
    expect(extractGmailForwardingLink(`${confirm} ${confirm}-other`)).toBeNull();
    expect(extractGmailForwardingLink(`${confirm}\n${'x'.repeat(256 * 1024)}`)).toBeNull();
  });

  it.each([
    'http://mail-settings.google.com/mail/vf-a',
    'https://mail-settings.google.com.evil.example/mail/vf-a',
    'https://evil.google.com/mail/vf-a',
    'https://mail.google.com@evil.example/mail/vf-a',
    'https://user@mail.google.com/mail/vf-a',
    'https://mail.google.com:8443/mail/vf-a',
    'https://mail.google.com/url?q=https://evil.example/mail/vf-a',
    'https://mail.google.com/mail/vf-a/../../other',
    'javascript:alert(1)',
    null,
  ])('rejects a link that is not the Google confirmation: %s', (value) => {
    expect(normalizeGmailForwardingLink(value)).toBeNull();
  });
});
