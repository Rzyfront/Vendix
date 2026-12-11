/**
 * Signup source (OPS-37 / SEO-TECH-06).
 *
 * On the commercial site (vendix.online) the first page of a visit remembers
 * where the visitor came from: UTM params, whether the URL carried a gclid
 * (never its value), the referring host (never the full URL) and the landing
 * path (never the query). The register form sends it with `register-owner`
 * and the backend derives the channel.
 *
 * First-party only: it never leaves Vendix except inside the signup request,
 * it is not tied to analytics consent (GA4 stays behind the banner) and it
 * expires after 30 days.
 */

export const SIGNUP_ATTRIBUTION_KEY = 'vendix_signup_attribution';
export const SIGNUP_ATTRIBUTION_DAYS = 30;
export const SIGNUP_ATTRIBUTION_HOSTS = ['vendix.online', 'www.vendix.online'];

const UTM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const;

export interface SignupAttributionPayload {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  has_gclid?: boolean;
  referrer_host?: string;
  landing_path: string;
  captured_at: string;
}

export interface AttributionWindow {
  location: Pick<Location, 'hostname' | 'pathname' | 'search'>;
  document: Pick<Document, 'referrer'>;
  localStorage: Pick<Storage, 'getItem' | 'setItem'>;
}

function isOwnHost(host: string): boolean {
  return host === 'vendix.online' || host.endsWith('.vendix.online');
}

/** True when the visit carries a source (campaign, ad click or external referrer). */
export function hasSignupSignal(a: SignupAttributionPayload): boolean {
  return !!(a.utm_source || a.utm_medium || a.has_gclid || a.referrer_host);
}

export function readSignupAttribution(
  win: Pick<AttributionWindow, 'localStorage'> | null,
  now: Date = new Date(),
): SignupAttributionPayload | null {
  if (!win) return null;
  let raw: string | null = null;
  try {
    raw = win.localStorage.getItem(SIGNUP_ATTRIBUTION_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as SignupAttributionPayload | null;
    if (!value || typeof value.captured_at !== 'string') return null;
    const captured = new Date(value.captured_at).getTime();
    if (Number.isNaN(captured)) return null;
    const maxAge = SIGNUP_ATTRIBUTION_DAYS * 24 * 60 * 60 * 1000;
    if (now.getTime() - captured > maxAge) return null;
    return value;
  } catch {
    return null;
  }
}

/** What the current page says about the source of the visit. */
export function attributionFromPage(
  win: Pick<AttributionWindow, 'location' | 'document'>,
  now: Date = new Date(),
): SignupAttributionPayload {
  const params = new URLSearchParams(win.location.search);
  const payload: SignupAttributionPayload = {
    landing_path: (win.location.pathname || '/').slice(0, 200),
    captured_at: now.toISOString(),
  };
  for (const key of UTM_KEYS) {
    const value = params.get(key)?.trim();
    if (value) payload[key] = value.slice(0, 100);
  }
  if (params.get('gclid')) payload.has_gclid = true;

  try {
    const referrer = win.document.referrer;
    if (referrer) {
      const host = new URL(referrer).hostname.toLowerCase().replace(/^www\./, '');
      if (host && !isOwnHost(host)) payload.referrer_host = host;
    }
  } catch {
    /* malformed referrer: no source */
  }
  return payload;
}

/**
 * Called once per app load. Only on the commercial hosts (store subdomains
 * have nothing to attribute). Keeps the first touch that carried a source; a
 * later visit with a source replaces a stored «direct» one, and a direct
 * visit is stored only when there is nothing yet.
 */
export function captureSignupAttribution(
  win: AttributionWindow | null,
  now: Date = new Date(),
): SignupAttributionPayload | null {
  if (!win || !SIGNUP_ATTRIBUTION_HOSTS.includes(win.location.hostname)) {
    return null;
  }
  const current = readSignupAttribution(win, now);
  const candidate = attributionFromPage(win, now);
  const keep =
    current && (hasSignupSignal(current) || !hasSignupSignal(candidate));
  if (keep) return current;
  try {
    win.localStorage.setItem(SIGNUP_ATTRIBUTION_KEY, JSON.stringify(candidate));
  } catch {
    /* storage unavailable: nothing to send at signup */
  }
  return candidate;
}

/** After a successful signup the source is spent: a later signup starts clean. */
export function clearSignupAttribution(
  win: { localStorage: Pick<Storage, 'removeItem'> } | null,
): void {
  try {
    win?.localStorage.removeItem(SIGNUP_ATTRIBUTION_KEY);
  } catch {
    /* storage unavailable */
  }
}
