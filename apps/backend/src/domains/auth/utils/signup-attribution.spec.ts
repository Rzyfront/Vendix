import {
  buildSignupAttribution,
  classifySignupChannel,
} from './signup-attribution';

describe('signup attribution (OPS-37)', () => {
  const NOW = new Date('2026-12-09T15:00:00Z');

  it('returns null when the browser sent nothing (old client, app, API)', () => {
    expect(buildSignupAttribution(undefined, NOW)).toBeNull();
    expect(buildSignupAttribution(null, NOW)).toBeNull();
  });

  it('classifies a Google organic visit and keeps only the host and the path', () => {
    const a = buildSignupAttribution(
      {
        referrer_host: 'www.google.com.co',
        landing_path: '/sectores/restaurantes?x=1#top',
        captured_at: '2026-12-08T20:00:00-05:00',
      },
      NOW,
    );
    expect(a).toMatchObject({
      channel: 'organic_search',
      referrer_host: 'google.com.co',
      landing_path: '/sectores/restaurantes',
      first_seen_at: '2026-12-09T01:00:00.000Z',
      recorded_at: NOW.toISOString(),
      has_gclid: false,
    });
  });

  it('marks paid traffic by gclid or a paid utm_medium', () => {
    expect(buildSignupAttribution({ has_gclid: true }, NOW)?.channel).toBe('paid');
    expect(
      buildSignupAttribution(
        { utm_source: 'Google', utm_medium: 'CPC', utm_campaign: 'pos-colombia' },
        NOW,
      ),
    ).toMatchObject({
      channel: 'paid',
      utm_source: 'google',
      utm_medium: 'cpc',
      utm_campaign: 'pos-colombia',
    });
  });

  it('a utm_source without a paid medium is a campaign; a social medium is social', () => {
    expect(
      buildSignupAttribution({ utm_source: 'newsletter', utm_medium: 'email' }, NOW)
        ?.channel,
    ).toBe('campaign');
    expect(
      buildSignupAttribution({ utm_source: 'instagram', utm_medium: 'social' }, NOW)
        ?.channel,
    ).toBe('social');
  });

  it('social and other external referrers', () => {
    expect(classifySignupChannel({ utm_source: null, utm_medium: null, has_gclid: false, referrer_host: 'l.instagram.com' })).toBe('social');
    expect(classifySignupChannel({ utm_source: null, utm_medium: null, has_gclid: false, referrer_host: 't.co' })).toBe('social');
    expect(classifySignupChannel({ utm_source: null, utm_medium: null, has_gclid: false, referrer_host: 'blog.contadores.co' })).toBe('referral');
  });

  it('Vendix own hosts and malformed hosts are not a source: direct', () => {
    expect(
      buildSignupAttribution({ referrer_host: 'vendix.online', landing_path: '/' }, NOW),
    ).toMatchObject({ channel: 'direct', referrer_host: null, landing_path: '/' });
    expect(
      buildSignupAttribution({ referrer_host: 'tienda.vendix.online' }, NOW)?.channel,
    ).toBe('direct');
    expect(
      buildSignupAttribution({ referrer_host: 'evil.com/path?q=1' }, NOW)?.referrer_host,
    ).toBeNull();
  });

  it('caps lengths, drops a non-path landing and an invalid date', () => {
    const a = buildSignupAttribution(
      {
        utm_campaign: 'x'.repeat(300),
        landing_path: 'https://otra.com/',
        captured_at: 'not-a-date',
      },
      NOW,
    );
    expect(a?.utm_campaign).toHaveLength(100);
    expect(a?.landing_path).toBeNull();
    expect(a?.first_seen_at).toBeNull();
  });
});
