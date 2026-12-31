import { setTimeout as sleep } from 'timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  type IssuerCredentials,
  PassIssuerRevokedError,
  PassNoticeUnknownError,
  PassPlatformError,
} from '../pass-platform';
import { GoogleWalletLimiter } from './google-wallet.limiter';

export interface GoogleWalletUrls {
  api: string;
  token: string;
  save: string;
}

export const GOOGLE_WALLET: GoogleWalletUrls = {
  api: 'https://walletobjects.googleapis.com/walletobjects/v1',
  token: 'https://oauth2.googleapis.com/token',
  save: 'https://pay.google.com/gp/v/save',
};
export const GOOGLE_WALLET_URLS = Symbol('GOOGLE_WALLET_URLS');

const SCOPE = 'https://www.googleapis.com/auth/wallet_object.issuer';
const HOUR_S = 3_600;
const TRIES = 3;
const RETRY_MS = 400;
const MAX_RETRY_AFTER_MS = 3_000;
/** Largo seguro de un enlace de guardado, según Google. */
export const MAX_SAVE_JWT = 1_800;

type Json = Record<string, unknown>;
export interface GoogleAnswer {
  status: number;
  body: Json;
}

interface GoogleCall {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: object;
  /** Respuestas de error que quien llama sabe manejar. */
  accept?: number[];
  /**
   * Repetirla haría sonar el aviso dos veces: se intenta una sola vez, y si no se sabe
   * si Google la recibió lanza `PassNoticeUnknownError`.
   */
  once?: boolean;
}

/**
 * QUI-1492 §10.3 — la API de Google Wallet con `fetch`: las librerías de Google piden
 * Node 22. Ningún error repite lo que Google escribió: podría traer datos.
 */
@Injectable()
export class GoogleWalletClient {
  private readonly jwt = new JwtService({});
  private readonly tokens = new Map<string, { value: string; expires_at: number }>();

  constructor(
    private readonly limiter: GoogleWalletLimiter,
    @Inject(GOOGLE_WALLET_URLS) private readonly urls: GoogleWalletUrls,
  ) {}

  /** La clave abre sesión hoy y la cuenta tiene acceso a este emisor. */
  async check(issuer: IssuerCredentials, signal: AbortSignal): Promise<void> {
    this.tokens.delete(tokenKey(issuer));
    const query = new URLSearchParams({ issuerId: issuer.issuer_id, maxResults: '1' });
    await this.call(issuer, { method: 'GET', path: `loyaltyClass?${query}` }, signal);
  }

  async call(issuer: IssuerCredentials, call: GoogleCall, signal: AbortSignal): Promise<GoogleAnswer> {
    let answer = await this.authorized(issuer, call, signal);
    if (answer.status === 401) {
      // La sesión guardada pudo vencer antes de tiempo.
      this.tokens.delete(tokenKey(issuer));
      answer = await this.authorized(issuer, call, signal);
    }
    if (answer.status < 300 || call.accept?.includes(answer.status)) return answer;
    const Failure = call.once && answer.status >= 500 ? PassNoticeUnknownError : PassPlatformError;
    throw new Failure(
      answer.status === 403
        ? 'Google no le da permiso a esta cuenta en el emisor'
        : `Google respondió ${answer.status}${reasonOf(answer.body)}`,
    );
  }

  /** §10.2 — solo identificadores: la clase y el objeto ya existen en Google. */
  saveUrl(issuer: IssuerCredentials, ids: { id: string; classId: string }): string {
    const { id, classId } = ids;
    const token = this.jwt.sign(
      { aud: 'google', typ: 'savetowallet', origins: [], payload: { loyaltyObjects: [{ id, classId }] } },
      {
        algorithm: 'RS256',
        issuer: issuer.service_account_email,
        keyid: issuer.key_id,
        privateKey: issuer.private_key,
      },
    );
    if (token.length >= MAX_SAVE_JWT) throw new PassPlatformError('El enlace para guardar quedó muy largo');
    return `${this.urls.save}/${token}`;
  }

  private async authorized(issuer: IssuerCredentials, call: GoogleCall, signal: AbortSignal) {
    const token = await this.token(issuer, signal);
    return this.send(
      `${this.urls.api}/${call.path}`,
      {
        method: call.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(call.body && { 'Content-Type': 'application/json' }),
        },
        body: call.body && JSON.stringify(call.body),
      },
      signal,
      call.once,
    );
  }

  private async token(issuer: IssuerCredentials, signal: AbortSignal): Promise<string> {
    const key = tokenKey(issuer);
    const saved = this.tokens.get(key);
    if (saved && saved.expires_at > Date.now()) return saved.value;
    const assertion = this.jwt.sign(
      { scope: SCOPE, aud: GOOGLE_WALLET.token },
      {
        algorithm: 'RS256',
        issuer: issuer.service_account_email,
        keyid: issuer.key_id,
        privateKey: issuer.private_key,
        expiresIn: HOUR_S,
      },
    );
    const { status, body } = await this.send(
      this.urls.token,
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      },
      signal,
    );
    if (status >= 300) {
      if (isRejectedKey(body)) throw new PassIssuerRevokedError('Google rechazó la clave de este emisor');
      throw new PassPlatformError(`Google no abrió la sesión (${status})`);
    }
    const { access_token, expires_in } = body;
    if (typeof access_token !== 'string') throw new PassPlatformError('Google no abrió la sesión');
    // Un minuto antes, para que no venza en medio de un envío.
    const seconds = Math.max((Number(expires_in) || HOUR_S) - 60, 0);
    this.tokens.set(key, { value: access_token, expires_at: Date.now() + seconds * 1_000 });
    return access_token;
  }

  /** Repite 429, 5xx y cortes de red. Repetir no duplica: cada tarjeta tiene su identificador. */
  private async send(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    once = false,
  ): Promise<GoogleAnswer> {
    const tries = once ? 1 : TRIES;
    let Failure = PassPlatformError;
    try {
      for (let attempt = 1; ; attempt++) {
        await this.limiter.wait(signal);
        const last = attempt === tries;
        let wait = RETRY_MS * 2 ** (attempt - 1) * (1 + Math.random());
        if (once) Failure = PassNoticeUnknownError;
        try {
          const response = await fetch(url, { ...init, signal, redirect: 'error' });
          const body = ((await response.json().catch(() => null)) ?? {}) as Json;
          const answer = { status: response.status, body };
          if (last || !isTemporary(answer)) return answer;
          const seconds = Number(response.headers.get('retry-after'));
          if (seconds > 0) wait = Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
        } catch (error) {
          if (signal.aborted) throw error;
          if (last) throw new Failure('No hubo conexión con Google');
        }
        await sleep(wait, undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted) throw new Failure('Google no respondió a tiempo');
      throw error;
    }
  }
}

const tokenKey = ({ id, service_account_email, key_id }: IssuerCredentials): string =>
  `${id}:${service_account_email}:${key_id}`;

const errorOf = (body: Json): Json =>
  body.error && typeof body.error === 'object' ? (body.error as Json) : {};

/** El código corto del error (`badRequest`, `INVALID_ARGUMENT`), nunca su texto. */
function reasonOf(body: Json): string {
  const error = errorOf(body);
  const first = Array.isArray(error.errors) ? (error.errors[0] as Json | undefined) : undefined;
  const reason = first?.reason ?? error.status;
  return typeof reason === 'string' && /^\w{1,60}$/.test(reason) ? ` (${reason})` : '';
}

const isTemporary = ({ status, body }: GoogleAnswer): boolean =>
  status === 429 || status >= 500 || (status === 403 && /ratelimit/i.test(reasonOf(body)));

/**
 * `invalid_grant` también sale con el reloj corrido: solo cuenta como clave rechazada
 * cuando Google dice que la firma no sirve o que la cuenta ya no existe.
 */
function isRejectedKey({ error, error_description }: Json): boolean {
  if (error === 'disabled_client' || error === 'deleted_client') return true;
  return (
    error === 'invalid_grant' &&
    typeof error_description === 'string' &&
    /invalid jwt signature|account not found|account.*(disabled|deleted)/i.test(error_description)
  );
}
