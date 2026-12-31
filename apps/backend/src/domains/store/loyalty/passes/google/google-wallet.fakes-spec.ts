import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { GoogleWalletUrls } from './google-wallet.client';

type Json = Record<string, any>;
export interface FakeRequest {
  at: number;
  method: string;
  path: string;
  body: Json;
}

interface FakeAnswer {
  status: number;
  body?: Json;
  headers?: Record<string, string>;
}

/**
 * Google de mentira, por HTTP y en esta máquina: guarda clases y objetos con las reglas
 * de la API (409 si ya existe, 404 si no, `null` borra el campo).
 */
export class FakeGoogleWallet {
  readonly requests: FakeRequest[] = [];
  readonly classes = new Map<string, Json>();
  readonly objects = new Map<string, Json>();
  /** Devuelve una respuesta para fallar; nada, para seguir normal. */
  onRequest: (request: FakeRequest) => FakeAnswer | void = () => undefined;
  token_error: Json | null = null;
  tokens = 0;
  urls!: GoogleWalletUrls;
  private server!: Server;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => (text += chunk));
      req.on('end', () => {
        const { status, body, headers } = this.answer(req.method!, req.url!, text, req.headers.authorization);
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(body ?? {}));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.urls = { api: `${base}/v1`, token: `${base}/token`, save: 'https://pay.google.com/gp/v/save' };
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    this.requests.length = 0;
    this.classes.clear();
    this.objects.clear();
    this.onRequest = () => undefined;
    this.token_error = null;
    this.tokens = 0;
  }

  /** Lo que se escribió, sin sesiones ni lecturas. */
  writes(kind: 'loyaltyClass' | 'loyaltyObject'): FakeRequest[] {
    return this.requests.filter(({ method, path }) => method !== 'GET' && path.startsWith(kind));
  }

  private answer(method: string, url: string, text: string, authorization?: string): FakeAnswer {
    if (url === '/token') {
      this.tokens += 1;
      return this.token_error
        ? { status: 400, body: this.token_error }
        : { status: 200, body: { access_token: `sesion-${this.tokens}`, expires_in: 3600 } };
    }
    if (!/^Bearer sesion-\d+$/.test(authorization ?? '')) return { status: 401 };
    const path = decodeURIComponent(url.replace(/^\/v1\//, ''));
    const request = { at: Date.now(), method, path, body: text ? JSON.parse(text) : {} };
    this.requests.push(request);
    const forced = this.onRequest(request);
    if (forced) return forced;
    if (path.includes('?')) return { status: 200, body: { resources: [] } };
    const [kind, id, action] = path.split('/');
    const shelf = kind === 'loyaltyClass' ? this.classes : this.objects;
    const key = id ?? request.body.id;
    const saved = shelf.get(key);
    if (action === 'addMessage') {
      if (!saved) return { status: 404 };
      // Como Google: no descarta uno repetido.
      saved.messages = [...(saved.messages ?? []), request.body.message];
      return { status: 200, body: { resource: saved } };
    }
    if (method === 'POST') {
      if (saved) return { status: 409 };
      if (kind === 'loyaltyObject' && !this.classes.has(request.body.classId)) return { status: 404 };
      shelf.set(key, kind === 'loyaltyObject' ? { hasUsers: false, ...request.body } : request.body);
    } else if (!saved) {
      return { status: 404 };
    } else if (method === 'PATCH') {
      shelf.set(
        key,
        Object.fromEntries(Object.entries({ ...saved, ...request.body }).filter(([, value]) => value !== null)),
      );
    }
    return { status: 200, body: shelf.get(key) };
  }
}
