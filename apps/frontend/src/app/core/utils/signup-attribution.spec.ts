import {
  SIGNUP_ATTRIBUTION_KEY,
  AttributionWindow,
  captureSignupAttribution,
  clearSignupAttribution,
  readSignupAttribution,
} from './signup-attribution';

function fakeWindow(opts: {
  hostname?: string;
  pathname?: string;
  search?: string;
  referrer?: string;
  stored?: Record<string, string>;
}): AttributionWindow & { store: Record<string, string> } {
  const store: Record<string, string> = { ...(opts.stored ?? {}) };
  return {
    store,
    location: {
      hostname: opts.hostname ?? 'vendix.online',
      pathname: opts.pathname ?? '/',
      search: opts.search ?? '',
    },
    document: { referrer: opts.referrer ?? '' },
    localStorage: {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = v;
      },
    },
  };
}

describe('signup attribution (OPS-37)', () => {
  const NOW = new Date('2026-12-09T15:00:00Z');

  it('stores UTM, gclid flag, external referrer host and landing path, never the query', () => {
    const win = fakeWindow({
      pathname: '/sectores/restaurantes',
      search: '?utm_source=google&utm_medium=cpc&utm_campaign=pos&gclid=abc123',
      referrer: 'https://www.google.com/search?q=pos+colombia',
    });

    const a = captureSignupAttribution(win, NOW);

    expect(a).toEqual({
      landing_path: '/sectores/restaurantes',
      captured_at: NOW.toISOString(),
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'pos',
      has_gclid: true,
      referrer_host: 'google.com',
    });
    expect(win.store[SIGNUP_ATTRIBUTION_KEY]).not.toContain('abc123');
    expect(win.store[SIGNUP_ATTRIBUTION_KEY]).not.toContain('pos+colombia');
  });

  it('does nothing outside the commercial host (store subdomains)', () => {
    const win = fakeWindow({ hostname: 'mitienda.vendix.online', search: '?utm_source=x' });
    expect(captureSignupAttribution(win, NOW)).toBeNull();
    expect(win.store[SIGNUP_ATTRIBUTION_KEY]).toBeUndefined();
  });

  it('keeps the first touch with a source; internal navigation does not overwrite it', () => {
    const win = fakeWindow({ referrer: 'https://l.instagram.com/' });
    captureSignupAttribution(win, NOW);

    const later = fakeWindow({
      pathname: '/auth/register',
      referrer: 'https://vendix.online/pricing',
      stored: win.store,
    });
    const a = captureSignupAttribution(later, new Date(NOW.getTime() + 60_000));

    expect(a?.referrer_host).toBe('l.instagram.com');
    expect(a?.landing_path).toBe('/');
  });

  it('a stored direct visit is replaced by a later visit with a source', () => {
    const direct = fakeWindow({});
    captureSignupAttribution(direct, NOW);
    const withSource = fakeWindow({
      search: '?utm_source=newsletter',
      stored: direct.store,
    });

    const a = captureSignupAttribution(withSource, NOW);

    expect(a?.utm_source).toBe('newsletter');
  });

  it('expires after 30 days and can be cleared after the signup', () => {
    const win = fakeWindow({ referrer: 'https://bing.com/' });
    captureSignupAttribution(win, NOW);

    const in29 = new Date(NOW.getTime() + 29 * 24 * 3600 * 1000);
    const in31 = new Date(NOW.getTime() + 31 * 24 * 3600 * 1000);
    expect(readSignupAttribution(win, in29)?.referrer_host).toBe('bing.com');
    expect(readSignupAttribution(win, in31)).toBeNull();

    const removable = {
      localStorage: {
        removeItem: (k: string) => {
          delete win.store[k];
        },
      },
    };
    clearSignupAttribution(removable);
    expect(readSignupAttribution(win, in29)).toBeNull();
  });
});
