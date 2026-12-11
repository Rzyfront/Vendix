import { randomUuid } from './random-uuid.util';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('randomUuid', () => {
  it('uses crypto.randomUUID when the page is a secure context', () => {
    expect(randomUuid()).toMatch(UUID_V4);
  });

  // http://<host>:<port> (no localhost, no HTTPS) is not a secure context:
  // the browser does not expose crypto.randomUUID there, and calling it
  // threw while building the POS Cobro step, so «Cobrar» never enabled.
  it('still returns a v4 UUID when crypto.randomUUID is not available', () => {
    const original = Object.getOwnPropertyDescriptor(Crypto.prototype, 'randomUUID');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (Crypto.prototype as any).randomUUID;
    try {
      expect(typeof (crypto as { randomUUID?: unknown }).randomUUID).toBe('undefined');
      const a = randomUuid();
      const b = randomUuid();
      expect(a).toMatch(UUID_V4);
      expect(b).toMatch(UUID_V4);
      expect(a).not.toBe(b);
    } finally {
      if (original) Object.defineProperty(Crypto.prototype, 'randomUUID', original);
    }
  });
});
