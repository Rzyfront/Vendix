/**
 * Signup source (OPS-37 / SEO-TECH-06): where a new organization came from.
 *
 * The browser sends what it saw on the first commercial page of the visit
 * (UTM params, whether there was a gclid, the referring host, the landing
 * path). The channel is derived HERE, never trusted from the client, so the
 * monthly close counts signups by channel with one rule.
 *
 * Stored in `organizations.signup_attribution`. No personal data: no full
 * referrer URL, no query string, no gclid value, no IP.
 */

export const SIGNUP_CHANNELS = [
  'paid',
  'campaign',
  'organic_search',
  'social',
  'referral',
  'direct',
] as const;
export type SignupChannel = (typeof SIGNUP_CHANNELS)[number];

export interface SignupAttributionInput {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  has_gclid?: boolean;
  referrer_host?: string;
  landing_path?: string;
  captured_at?: string;
}

export interface SignupAttribution {
  channel: SignupChannel;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  has_gclid: boolean;
  referrer_host: string | null;
  landing_path: string | null;
  first_seen_at: string | null;
  recorded_at: string;
}

const SEARCH_HOSTS = [
  'google.',
  'bing.com',
  'duckduckgo.com',
  'search.yahoo.com',
  'yahoo.com',
  'ecosia.org',
  'search.brave.com',
  'yandex.',
];

const SOCIAL_HOSTS = [
  'facebook.com',
  'fb.com',
  'instagram.com',
  'l.instagram.com',
  'lm.facebook.com',
  't.co',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'lnkd.in',
  'tiktok.com',
  'youtube.com',
  'whatsapp.com',
  'wa.me',
  'pinterest.com',
  'threads.net',
];

const PAID_MEDIUMS = ['cpc', 'ppc', 'paid', 'paidsearch', 'paid_search', 'paid_social', 'display', 'ads'];
const SOCIAL_MEDIUMS = ['social', 'social_media', 'social-network', 'organic_social'];

/** Own hosts: a referrer from them is navigation inside Vendix, not a source. */
const OWN_HOST_SUFFIXES = ['vendix.online', 'vendix.com'];

function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function hostMatches(host: string, patterns: string[]): boolean {
  return patterns.some((p) =>
    p.endsWith('.')
      ? host.startsWith(p) || host.includes(`.${p}`)
      : host === p || host.endsWith(`.${p}`),
  );
}

export function isOwnHost(host: string): boolean {
  return OWN_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

export function classifySignupChannel(
  a: Pick<
    SignupAttribution,
    'utm_source' | 'utm_medium' | 'has_gclid' | 'referrer_host'
  >,
): SignupChannel {
  const medium = a.utm_medium?.toLowerCase() ?? null;
  if (a.has_gclid || (medium && PAID_MEDIUMS.includes(medium))) return 'paid';
  if (medium && SOCIAL_MEDIUMS.includes(medium)) return 'social';
  if (a.utm_source) return 'campaign';
  const host = a.referrer_host;
  if (host) {
    if (hostMatches(host, SEARCH_HOSTS)) return 'organic_search';
    if (hostMatches(host, SOCIAL_HOSTS)) return 'social';
    return 'referral';
  }
  return 'direct';
}

/**
 * Normalizes what the browser sent and derives the channel. Returns null when
 * nothing was sent (old client, mobile app, API): the organization then keeps
 * `signup_attribution = NULL`, which the monthly close reads as «sin dato».
 */
export function buildSignupAttribution(
  input: SignupAttributionInput | null | undefined,
  now: Date = new Date(),
): SignupAttribution | null {
  if (!input || typeof input !== 'object') return null;

  let referrerHost = clean(input.referrer_host, 253)?.toLowerCase() ?? null;
  if (referrerHost) {
    referrerHost = referrerHost.replace(/^www\./, '');
    if (!/^[a-z0-9.-]+$/.test(referrerHost) || isOwnHost(referrerHost)) {
      referrerHost = null;
    }
  }

  let landingPath = clean(input.landing_path, 200);
  if (landingPath && !landingPath.startsWith('/')) landingPath = null;
  // Path only: drop any query or fragment that slipped through.
  if (landingPath) landingPath = landingPath.split(/[?#]/)[0] || '/';

  const capturedAt = clean(input.captured_at, 40);
  const firstSeen =
    capturedAt && !Number.isNaN(new Date(capturedAt).getTime())
      ? new Date(capturedAt).toISOString()
      : null;

  const base = {
    utm_source: clean(input.utm_source, 100)?.toLowerCase() ?? null,
    utm_medium: clean(input.utm_medium, 100)?.toLowerCase() ?? null,
    utm_campaign: clean(input.utm_campaign, 100),
    utm_term: clean(input.utm_term, 100),
    utm_content: clean(input.utm_content, 100),
    has_gclid: input.has_gclid === true,
    referrer_host: referrerHost,
    landing_path: landingPath,
    first_seen_at: firstSeen,
    recorded_at: now.toISOString(),
  };

  return { channel: classifySignupChannel(base), ...base };
}
