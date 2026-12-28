import {
  AddiAllyConfig,
  AddiApplicationRequest,
  AddiConfig,
  AddiEnvironment,
} from './addi.types';

/**
 * Addresses of Addi's public guide. In staging the audience is NOT the API
 * host: that is how Addi publishes it.
 */
const HOSTS: Record<AddiEnvironment, Record<'auth' | 'audience' | 'api' | 'channels', string>> = {
  [AddiEnvironment.SANDBOX]: {
    auth: 'https://auth.addi-staging.com',
    audience: 'https://api.staging.addi.com',
    api: 'https://api.addi-staging.com',
    channels: 'https://channels-public-api.addi-staging.com',
  },
  [AddiEnvironment.PRODUCTION]: {
    auth: 'https://auth.addi.com',
    audience: 'https://api.addi.com',
    api: 'https://api.addi.com',
    channels: 'https://channels-public-api.addi.com',
  },
};

const TIMEOUT_MS = 10_000;
/** Addi evaluates the request before sending the customer to its page. */
const APPLICATION_TIMEOUT_MS = 25_000;
const CANCELLATION_TIMEOUT_MS = 25_000;

export class AddiApiError extends Error {
  constructor(
    message: string,
    /** Without it, Addi did not answer: nothing can be concluded. */
    readonly statusCode?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'AddiApiError';
  }
}

/** Addi takes amounts as text and always with decimals («255000.0»). */
export function addiAmount(value: number): string {
  const cents = Math.round(value * 100);
  return cents % 100 === 0 ? (cents / 100).toFixed(1) : (cents / 100).toFixed(2);
}

/** Ten digits, without the country code nor separators. */
export function addiCellphone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits;
}

export class AddiClient {
  private readonly hosts: (typeof HOSTS)[AddiEnvironment];

  constructor(private readonly config: AddiConfig) {
    this.hosts = HOSTS[config.environment] ?? HOSTS[AddiEnvironment.SANDBOX];
  }

  /** One token per operation, as Addi asks. */
  async getToken(): Promise<string> {
    const { body } = await this.request(`${this.hosts.auth}/oauth/token`, {
      method: 'POST',
      body: {
        audience: this.hosts.audience,
        grant_type: 'client_credentials',
        client_id: this.config.client_id,
        client_secret: this.config.client_secret,
      },
    });
    const token = (body as { access_token?: unknown } | null)?.access_token;
    if (typeof token !== 'string' || !token) throw new AddiApiError('Addi did not send a token');
    return token;
  }

  /** Minimum and maximum the merchant can finance. It needs no keys. */
  async getAllyConfig(amount: number): Promise<AddiAllyConfig> {
    const slug = encodeURIComponent(this.config.ally_slug);
    const { body } = await this.request(
      `${this.hosts.channels}/allies/${slug}/config?requestedamount=${Math.round(amount)}`,
      { method: 'GET' },
    );
    return (body ?? {}) as AddiAllyConfig;
  }

  /** Opens the request and returns the Addi page where the customer finishes it. */
  async createApplication(data: AddiApplicationRequest): Promise<string> {
    const token = await this.getToken();
    const { customer } = data;
    const address = { lineOne: customer.address, city: customer.city, country: 'CO' };
    const { status, location } = await this.request(`${this.hosts.api}/v1/online-applications`, {
      method: 'POST',
      token,
      timeoutMs: APPLICATION_TIMEOUT_MS,
      body: {
        orderId: data.reference,
        totalAmount: addiAmount(data.amount),
        shippingAmount: addiAmount(data.shipping_amount),
        totalTaxesAmount: addiAmount(data.tax_amount),
        currency: 'COP',
        items: data.items.map((item) => ({
          sku: item.sku,
          name: item.name,
          quantity: String(item.quantity),
          unitPrice: item.unit_price,
          tax: item.tax,
        })),
        client: {
          idType: 'CC',
          idNumber: customer.document_number,
          firstName: customer.first_name,
          lastName: customer.last_name,
          email: customer.email,
          cellphone: addiCellphone(customer.phone),
          cellphoneCountryCode: '+57',
          address,
        },
        shippingAddress: address,
        billingAddress: address,
        allyUrlRedirection: {
          callbackUrl: data.callback_url,
          redirectionUrl: data.redirect_url,
        },
      },
    });
    // Addi answers with a redirection and no body.
    if (!location?.startsWith('https://')) {
      throw new AddiApiError(`Addi answered ${status} without the page to pay`);
    }
    return location;
  }

  /** Gives the money back. Addi takes only ONE cancellation per purchase, whole or partial. */
  async cancel(reference: string, amount: number): Promise<unknown> {
    const token = await this.getToken();
    const { body } = await this.request(`${this.hosts.api}/v1/online-applications/cancellations`, {
      method: 'POST',
      token,
      timeoutMs: CANCELLATION_TIMEOUT_MS,
      body: { orderId: reference, amount: addiAmount(amount) },
    });
    return body;
  }

  private async request(
    url: string,
    options: { method: 'GET' | 'POST'; body?: unknown; token?: string; timeoutMs?: number },
  ): Promise<{ status: number; body: unknown; location: string | null }> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method: options.method,
        // The redirection is for the customer's browser, not for us.
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      throw new AddiApiError(`Addi did not answer: ${(error as Error).message}`);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text.slice(0, 500);
    }
    if (response.status >= 400) {
      throw new AddiApiError(`Addi answered ${response.status}`, response.status, body);
    }
    return { status: response.status, body, location: response.headers.get('location') };
  }
}
