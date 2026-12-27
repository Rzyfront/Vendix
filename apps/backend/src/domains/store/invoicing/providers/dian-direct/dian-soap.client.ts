import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { Injectable, Logger } from '@nestjs/common';
import { ExclusiveCanonicalization } from 'xml-crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { DIAN_ENDPOINTS, DIAN_SOAP_ACTIONS } from './constants/dian-endpoints';
import { DianSendBillResponse } from './interfaces/dian-response.interface';

/**
 * Resultado de una llamada SOAP: el veredicto más `timed_out`, que separa "la DIAN
 * no contestó a tiempo" (el documento pudo haberse procesado) de cualquier otro
 * fallo. `contingency_eligible` se conserva por compatibilidad, pero un timeout
 * NO prueba indisponibilidad: quien decide contingencia debe consultar antes.
 */
export type DianSoapResult = DianSendBillResponse & { timed_out: boolean };
import { XadesSigner } from './xades/xades-signer';

export interface WsSecurityCredentials {
  /**
   * Produces the RSA-SHA256 signature over the canonical `ds:SignedInfo` of the
   * WS-Security header.
   *
   * An `XadesSigner` rather than a PEM because DIAN's WCF binding signs the SOAP
   * envelope with the SAME certificate that signs the document. Keeping a PEM here
   * would force the private key to exist in this process even under HSM custody,
   * which is precisely the exposure the HSM removes — the document signature would
   * be hardened and the transport would not.
   */
  signer: XadesSigner;
  certificate_der_base64: string;
}

/** Namespace URIs used in the SOAP envelope */
const NS = {
  soap: 'http://www.w3.org/2003/05/soap-envelope',
  wcf: 'http://wcf.dian.colombia',
  wsa: 'http://www.w3.org/2005/08/addressing',
  wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
  wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
  ec: 'http://www.w3.org/2001/10/xml-exc-c14n#',
} as const;

/**
 * Lightweight SOAP client for DIAN web services.
 * Uses native fetch (Node 18+) — no heavy SOAP libraries needed.
 *
 * Implements retry with exponential backoff for network timeouts only.
 * Validation rejections are NOT retried.
 *
 * Supports optional WS-Security (X.509 signed) when credentials are provided.
 * Uses xml-crypto's ExclusiveCanonicalization for proper C14N digest computation.
 */
/**
 * Why the transmission failed, in the two classes Anexo Técnico 1.9 §12.2/§12.4
 * distinguishes — because each carries a DIFFERENT reglamented retry cadence and
 * the old single 1s/2s/4s backoff matched neither.
 *
 * - `dian_error`: the DIAN answered an error or refused the connection.
 *   Anexo: retransmit at 5 s, then 2 more every 5 s (3 attempts, ~15 s). Cheap
 *   enough to run inline, so this client owns it.
 * - `timeout`: no answer within a minute. Anexo: retry at 2 min, then 4 more
 *   every 2 min (5 attempts, ~10 min). Running that inline would freeze a POS
 *   sale for ten minutes, so this client returns immediately and the async
 *   `invoice_retry_queue` owns the cadence.
 *
 * Either class, once exhausted, is what authorizes contingency Type 04.
 */
export type DianFailureClass = 'dian_error' | 'timeout' | 'non_retriable';

/** Anexo §12.2: DIAN error → 3 attempts, 5 s apart. */
const DIAN_ERROR_RETRIES = 3;
const DIAN_ERROR_DELAY_MS = 5_000;

/**
 * Anexo §12.4 treats a response slower than one minute as a "demora".
 * The previous 30 s abort declared a timeout the Anexo would still call healthy.
 */
const DIAN_TIMEOUT_MS = 60_000;

@Injectable()
export class DianSoapClient {
  private readonly logger = new Logger(DianSoapClient.name);
  private readonly max_retries = DIAN_ERROR_RETRIES;
  private readonly base_timeout_ms = DIAN_TIMEOUT_MS;

  /**
   * Sends a signed ZIP file to DIAN via SendBillSync.
   */
  async sendBillSync(
    zip_base64: string,
    file_name: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.SendBillSync;

    const soap_body = await this.buildSendBillSyncEnvelope(
      zip_base64,
      file_name,
      endpoint,
      soap_action,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Sends one signed payroll document (or its adjustment note) via
   * SendNominaSync. Payroll annex V1.0, numeral 9.7: `contentFile` is the only
   * parameter, there is no `fileName`.
   */
  async sendNominaSync(
    zip_base64: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.SendNominaSync;

    const soap_body = await this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:SendNominaSync>
      <wcf:contentFile>${zip_base64}</wcf:contentFile>
    </wcf:SendNominaSync>`,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Sends a test set to DIAN via SendTestSetAsync.
   */
  async sendTestSetAsync(
    zip_base64: string,
    file_name: string,
    test_set_id: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.SendTestSetAsync;

    const soap_body = await this.buildSendTestSetEnvelope(
      zip_base64,
      file_name,
      test_set_id,
      endpoint,
      soap_action,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Transmits a RADIAN / document event (`ApplicationResponse`) via
   * `SendEventUpdateStatus`.
   *
   * Same transport contract as `SendBillSync`: the signed `ApplicationResponse`
   * XML goes ZIP -> Base64 in `contentFile`. Events are only transmissible while
   * the DIAN service is normal — Anexo §12.4 gives `ApplicationResponse` no
   * contingency scheme — which is why a failure here surfaces as a plain error
   * rather than something the caller can expedite.
   */
  async sendEventUpdateStatus(
    zip_base64: string,
    file_name: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.SendEventUpdateStatus;

    const soap_body = await this.buildSendEventEnvelope(
      zip_base64,
      file_name,
      endpoint,
      soap_action,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Checks the status of a previously sent document.
   */
  async getStatus(
    tracking_id: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.GetStatus;

    const soap_body = await this.buildGetStatusEnvelope(
      tracking_id,
      endpoint,
      soap_action,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /** Reads the raw DIAN status of an ApplicationResponse event by its CUFE. */
  async getStatusEvent(
    invoice_cufe: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    if (!invoice_cufe.trim()) {
      throw new Error('CUFE is required to query a DIAN event status');
    }
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.GetStatusEvent;
    const soap_body = await this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:GetStatusEvent><wcf:trackId>${this.escapeXmlText(invoice_cufe)}</wcf:trackId></wcf:GetStatusEvent>`,
      credentials,
    );
    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Polls the validation status of an async submission (SendTestSetAsync).
   * The ZipKey returned by the async submit is used as the trackId here.
   * Returns the DIAN verdict once processing completes (StatusCode 00 / IsValid,
   * or an ErrorMessageList on rejection).
   */
  async getStatusZip(
    zip_key: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ): Promise<DianSoapResult> {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.GetStatusZip;

    const soap_body = await this.buildGetStatusZipEnvelope(
      zip_key,
      endpoint,
      soap_action,
      credentials,
    );

    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  /**
   * Executes a SOAP request with retry for network timeouts.
   */
  private async executeWithRetry(
    endpoint: string,
    soap_action: string,
    soap_body: string,
  ): Promise<DianSoapResult> {
    let last_error: Error | null = null;

    // Debug: optionally persist the SOAP envelope header for offline analysis.
    // Off by default; enable per-request with DIAN_DEBUG_XML=true. Written to the
    // OS temp dir instead of a hardcoded /tmp path so it stays portable.
    if (process.env.DIAN_DEBUG_XML === 'true') {
      try {
        const header_end = soap_body.indexOf('<soap:Body>');
        if (header_end > 0) {
          const debug_path = `${os.tmpdir()}/dian_soap_request.xml`;
          fs.writeFileSync(
            debug_path,
            soap_body.substring(0, header_end + 100),
          );
          this.logger.debug(`DIAN SOAP request written to ${debug_path}`);
        }
      } catch {
        /* ignore debug write failures */
      }
    }

    for (let attempt = 1; attempt <= this.max_retries; attempt++) {
      const start_time = Date.now();

      try {
        const controller = new AbortController();
        const timeout_id = setTimeout(
          () => controller.abort(),
          this.base_timeout_ms,
        );

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': `application/soap+xml; charset=utf-8; action="${soap_action}"`,
          },
          body: soap_body,
          signal: controller.signal,
        });

        clearTimeout(timeout_id);

        const response_text = await response.text();
        const duration_ms = Date.now() - start_time;

        this.logger.log(
          `DIAN SOAP response: status=${response.status}, duration=${duration_ms}ms`,
        );

        // Log raw response for debugging (truncated)
        if (response.status !== 200) {
          this.logger.debug(
            `DIAN raw response: ${response_text.substring(0, 1500)}`,
          );
        }

        // Parse the SOAP response
        return {
          ...this.parseSoapResponse(
            response_text,
            response.status,
            duration_ms,
          ),
          timed_out: false,
        };
      } catch (error) {
        const duration_ms = Date.now() - start_time;
        last_error = error as Error;
        const failure_class = DianSoapClient.classifyFailure(error);

        // A timeout is NOT retried here. Anexo §12.4 prescribes 2 min × 5 for a
        // "demora", which is ten minutes — unacceptable inline in a POS sale.
        // The async retry queue owns that cadence, so we return immediately and
        // let it schedule. Retrying inline on the fast cadence would also burn
        // the DIAN's own reglamented window before the queue ever sees it.
        if (failure_class === 'timeout') {
          return {
            success: false,
            status_code: 'TIMEOUT',
            status_message: `Sin respuesta de la DIAN en ${Math.round(this.base_timeout_ms / 1000)}s: ${error.message}`,
            raw_response: '',
            duration_ms,
            failure_class,
            contingency_eligible: true,
            timed_out: true,
          };
        }

        // Anexo §12.2: DIAN error → fixed 5 s cadence, 3 attempts. Fixed, not
        // exponential: the Anexo states an interval, not a doubling.
        if (failure_class === 'dian_error') {
          if (attempt < this.max_retries) {
            this.logger.warn(
              `DIAN request attempt ${attempt}/${this.max_retries} failed (${error.message}). Retrying in ${DIAN_ERROR_DELAY_MS}ms...`,
            );
            await new Promise((resolve) =>
              setTimeout(resolve, DIAN_ERROR_DELAY_MS),
            );
            continue;
          }
          break;
        }

        // Non-retriable error — no contingency either, because the fault is ours
        // (malformed request, bad credentials), not the DIAN's availability.
        return {
          success: false,
          status_code: 'NETWORK_ERROR',
          status_message: error.message,
          raw_response: '',
          duration_ms,
          failure_class,
          contingency_eligible: false,
          timed_out: false,
        };
      }
    }

    // Reglamented DIAN-error retries exhausted → the service is unavailable, which
    // is exactly the condition that authorizes contingency Type 04.
    return {
      success: false,
      status_code: 'DIAN_UNAVAILABLE',
      status_message: `La DIAN no respondió tras ${this.max_retries} intentos separados por ${DIAN_ERROR_DELAY_MS / 1000}s: ${last_error?.message}`,
      raw_response: '',
      duration_ms: 0,
      failure_class: 'dian_error',
      contingency_eligible: true,
      timed_out: false,
    };
  }

  /**
   * Maps a transport error onto the Anexo's two failure classes.
   *
   * `AbortError` is our own timeout firing, so it is the "demora" case. Refused
   * or reset connections and DNS failures mean the DIAN endpoint is unreachable —
   * the "error DIAN" case. Anything else (a serialization bug, a bad certificate)
   * is ours to fix and must not masquerade as DIAN unavailability, because that
   * would let a Vendix defect expedite documents under contingency.
   */
  private static classifyFailure(error: any): DianFailureClass {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return 'timeout';
    }
    const network_codes = new Set([
      'ECONNRESET',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ETIMEDOUT',
      'EPIPE',
      'UND_ERR_SOCKET',
      'UND_ERR_CONNECT_TIMEOUT',
    ]);
    if (
      network_codes.has(error?.code) ||
      network_codes.has(error?.cause?.code)
    ) {
      return 'dian_error';
    }
    return 'non_retriable';
  }

  /**
   * Parses a SOAP response XML into a structured response.
   */
  private parseSoapResponse(
    response_xml: string,
    http_status: number,
    duration_ms: number,
  ): DianSendBillResponse {
    const is_soap_response = response_xml.includes('Envelope');

    // SOAP Fault (e.g., HTTP 500 with InvalidSecurity) — still a valid SOAP response
    if (is_soap_response && response_xml.includes('Fault')) {
      const fault_reason_match = response_xml.match(
        /<s:Text[^>]*>(.*?)<\/s:Text>/,
      );
      const fault_code_match = response_xml.match(/<s:Value>(.*?)<\/s:Value>/);
      return {
        success: false,
        status_code: fault_code_match?.[1] || String(http_status),
        status_message:
          fault_reason_match?.[1] || `SOAP Fault (HTTP ${http_status})`,
        raw_response: response_xml,
        duration_ms,
        is_soap_fault: true,
      };
    }

    // Non-SOAP HTTP error (e.g., 415 with HTML error page)
    if (http_status !== 200) {
      return {
        success: false,
        status_code: String(http_status),
        status_message: `DIAN returned HTTP ${http_status}`,
        raw_response: response_xml,
        duration_ms,
      };
    }

    // Extract status fields. Synchronous operations (SendBillSync / GetStatus /
    // GetStatusZip) carry StatusCode/StatusMessage/IsValid; the asynchronous
    // SendTestSetAsync only returns a ZipKey acknowledgement that must then be
    // polled via GetStatusZip to obtain the real validation verdict.
    // Tolerate attributes on the element: a batch still being validated comes
    // back as `<b:StatusCode i:nil="true"/>` or `<b:StatusCode></b:StatusCode>`.
    const status_code_match = response_xml.match(
      /<b:StatusCode\b[^>]*>([\s\S]*?)<\/b:StatusCode>/,
    );
    // `[\s\S]` y no `.`, porque la DIAN devuelve descripciones MULTILÍNEA.
    //
    // EL DEFECTO QUE CIERRA: `.` no cruza saltos de línea sin el flag `s`, así
    // que un `<b:StatusDescription>` de varias líneas —la forma en que la DIAN
    // enumera las reglas violadas de un rechazo— no matcheaba, `status_message`
    // caía al literal `'No status message in response'` y el motivo del rechazo
    // desaparecía del veredicto. El regex de `StatusCode` de arriba ya se había
    // corregido por esta misma razón; este quedó atrás.
    //
    // `StatusMessage` lleva el mismo tratamiento: es el mismo campo en las
    // operaciones que lo usan y tiene el mismo modo de fallo.
    const status_message_match =
      response_xml.match(/<b:StatusMessage>([\s\S]*?)<\/b:StatusMessage>/) ||
      response_xml.match(
        /<b:StatusDescription>([\s\S]*?)<\/b:StatusDescription>/,
      );
    const is_valid_match = response_xml.match(/<b:IsValid>(.*?)<\/b:IsValid>/);
    const zip_key_match = response_xml.match(/<b:ZipKey>(.*?)<\/b:ZipKey>/);

    // DIAN serializes validation errors as an array of strings. The container is
    // <b:ErrorMessage> in GetStatusZip/GetStatus responses (children are
    // <c:string> from the MS Serialization/Arrays namespace) and
    // <b:ErrorMessageList> in some other operations. The string items may carry
    // any namespace prefix (c:, b:, or none). A nil/empty container is
    // self-closing (i:nil="true") and has no closing tag, so it won't match.
    const error_block =
      response_xml.match(
        /<b:ErrorMessage\b[^>]*>([\s\S]*?)<\/b:ErrorMessage>/,
      )?.[1] ??
      response_xml.match(
        /<b:ErrorMessageList\b[^>]*>([\s\S]*?)<\/b:ErrorMessageList>/,
      )?.[1] ??
      '';
    const error_messages = Array.from(
      error_block.matchAll(/<(?:\w+:)?string>([\s\S]*?)<\/(?:\w+:)?string>/g),
    )
      .map((m) => m[1].trim())
      .filter(Boolean);

    const zip_key = zip_key_match?.[1];
    // An EMPTY StatusCode means DIAN has not judged the batch yet. Collapsing it
    // to the HTTP status (always 200 at this point) leaked a transport value into
    // a domain field and made "queued" read as "code 200 / OK" in the UI.
    const dian_status_code = (status_code_match?.[1] ?? '').trim();
    const has_dian_verdict = dian_status_code !== '';
    const status_code = has_dian_verdict
      ? dian_status_code
      : zip_key
        ? 'ZIP_ACCEPTED'
        : 'NO_VERDICT';
    // `.trim()` porque un bloque multilínea llega con el sangrado del XML
    // pegado, y ese texto se persiste y se muestra tal cual.
    const status_message =
      status_message_match?.[1]?.trim() ||
      (zip_key
        ? 'Set de pruebas recibido por la DIAN; pendiente de consultar estado (GetStatusZip).'
        : 'No status message in response');
    const is_valid = is_valid_match?.[1]?.toLowerCase() === 'true';

    return {
      // A bare ZipKey acknowledgement is NOT a final success — the verdict is
      // resolved later via GetStatusZip. Only StatusCode 00 / IsValid is success.
      success: is_valid || dian_status_code === '00',
      status_code,
      status_message,
      raw_response: response_xml,
      duration_ms,
      zip_key,
      has_dian_verdict,
      error_messages: error_messages.length ? error_messages : undefined,
    };
  }

  /**
   * Wraps a SOAP body with the full envelope including WS-Addressing headers.
   * DIAN uses WSHttpBinding which requires WS-Addressing (wsa:To, wsa:Action).
   *
   * When credentials are provided, includes WS-Security with X.509 signature.
   */
  private async wrapEnvelope(
    endpoint: string,
    soap_action: string,
    body_content: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    if (credentials) {
      return this.buildSignedEnvelope(
        endpoint,
        soap_action,
        body_content,
        credentials,
      );
    }

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<soap:Envelope xmlns:soap="${NS.soap}" xmlns:wcf="${NS.wcf}" xmlns:wsa="${NS.wsa}">`,
      '<soap:Header>',
      `<wsa:Action>${soap_action}</wsa:Action>`,
      `<wsa:To>${endpoint}</wsa:To>`,
      '</soap:Header>',
      `<soap:Body>${body_content}</soap:Body>`,
      '</soap:Envelope>',
    ].join('');
  }

  /** Escapes untrusted text inserted into XML element content. */
  private escapeXmlText(value: string): string {
    return value.replace(/[&<>"']/g, (character) => {
      const entities: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      };
      return entities[character];
    });
  }

  /**
   * Builds a complete SOAP envelope with WS-Security signature.
   *
   * Uses xml-crypto's ExclusiveCanonicalization to produce correct C14N output
   * that matches what DIAN's WCF server computes during signature verification.
   *
   * Flow:
   * 1. Build envelope with Timestamp + BinarySecurityToken (no Signature yet)
   * 2. Parse with DOMParser to get a real DOM tree
   * 3. Use Exclusive C14N to canonicalize <wsa:To> with PrefixList="soap wcf"
   * 4. Compute SHA-256 digest of the canonical <wsa:To>
   * 5. Build <ds:SignedInfo>, canonicalize it with PrefixList="wsa soap wcf"
   * 6. RSA-SHA256 sign the canonical SignedInfo
   * 7. Insert <ds:Signature> into the Security header and serialize
   */
  private async buildSignedEnvelope(
    endpoint: string,
    soap_action: string,
    body_content: string,
    credentials: WsSecurityCredentials,
  ): Promise<string> {
    const hash = crypto.randomBytes(8).toString('hex');
    const to_id = `id-${hash}`;
    const ts_id = `TS-${hash}`;
    const cert_id = `SOENAC-${hash}`;
    const sig_id = `SIG-${hash}`;
    const ki_id = `KI-${hash}`;
    const str_id = `STR-${hash}`;

    // a) Timestamp (no milliseconds — DIAN format: Y-m-dTH:i:sZ)
    const now = new Date();
    const expires = new Date(now.getTime() + 60000);
    const fmt = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const created = fmt(now);
    const expires_str = fmt(expires);

    // b) Build the complete envelope WITHOUT Signature (placeholder for insertion)
    const message_id = `urn:uuid:${crypto.randomUUID()}`;
    const envelope_xml =
      `<soap:Envelope xmlns:soap="${NS.soap}" xmlns:wcf="${NS.wcf}" xmlns:wsa="${NS.wsa}" xmlns:wsse="${NS.wsse}" xmlns:wsu="${NS.wsu}">` +
      `<soap:Header>` +
      `<wsa:Action soap:mustUnderstand="1">${soap_action}</wsa:Action>` +
      `<wsa:To wsu:Id="${to_id}">${endpoint}</wsa:To>` +
      `<wsse:Security soap:mustUnderstand="1">` +
      `<wsu:Timestamp wsu:Id="${ts_id}">` +
      `<wsu:Created>${created}</wsu:Created>` +
      `<wsu:Expires>${expires_str}</wsu:Expires>` +
      `</wsu:Timestamp>` +
      `<wsse:BinarySecurityToken ` +
      `ValueType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-x509-token-profile-1.0#X509v3" ` +
      `EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary" ` +
      `wsu:Id="${cert_id}">${credentials.certificate_der_base64}</wsse:BinarySecurityToken>` +
      `</wsse:Security>` +
      `</soap:Header>` +
      `<soap:Body>${body_content}</soap:Body>` +
      `</soap:Envelope>`;

    // c) Replicating the DIAN PHP reference pattern (Stenfrank/soap-dian):
    //    - Extract the <wsa:To> from the DOM as a string
    //    - Inject namespace declarations via string replacement
    //    - Parse into a fresh DOMDocument
    //    - Call C14N (inclusive) on the document element
    const parser = new DOMParser();
    const serializer = new XMLSerializer();
    const doc = parser.parseFromString(envelope_xml, 'text/xml');

    // d) DigestValue: serialize <wsa:To>, inject missing namespaces, C14N, SHA-256
    //    Replicates PHP pattern: str_replace to add xmlns:soap and xmlns:wcf
    //    (xmlns:wsa and xmlns:wsu are already present from serialization)
    const to_element = doc.getElementsByTagNameNS(NS.wsa, 'To')[0];
    const to_serialized = serializer.serializeToString(to_element);
    // Only inject namespaces that aren't already present
    const ns_to_inject: string[] = [];
    if (!to_serialized.includes(`xmlns:soap="`))
      ns_to_inject.push(`xmlns:soap="${NS.soap}"`);
    if (!to_serialized.includes(`xmlns:wcf="`))
      ns_to_inject.push(`xmlns:wcf="${NS.wcf}"`);
    if (!to_serialized.includes(`xmlns:wsa="`))
      ns_to_inject.push(`xmlns:wsa="${NS.wsa}"`);
    const to_with_ns =
      ns_to_inject.length > 0
        ? to_serialized.replace(
            '<wsa:To ',
            `<wsa:To ${ns_to_inject.join(' ')} `,
          )
        : to_serialized;
    const to_doc = parser.parseFromString(to_with_ns, 'text/xml');
    const c14n = new ExclusiveCanonicalization();
    const canonical_to_str = c14n
      .process(to_doc.documentElement, {
        inclusiveNamespacesPrefixList: ['wsa', 'soap', 'wcf', 'wsu'],
      })
      .toString();

    this.logger.debug(`Canonical <wsa:To>: ${canonical_to_str}`);

    const to_digest = crypto
      .createHash('sha256')
      .update(canonical_to_str)
      .digest('base64');

    // e) Build <ds:SignedInfo> structure (without digest first, then with)
    const signed_info_xml =
      `<ds:SignedInfo xmlns:ds="${NS.ds}">` +
      `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">` +
      `<ec:InclusiveNamespaces xmlns:ec="${NS.ec}" PrefixList="wsa soap wcf"/>` +
      `</ds:CanonicalizationMethod>` +
      `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>` +
      `<ds:Reference URI="#${to_id}">` +
      `<ds:Transforms>` +
      `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">` +
      `<ec:InclusiveNamespaces xmlns:ec="${NS.ec}" PrefixList="soap wcf"/>` +
      `</ds:Transform>` +
      `</ds:Transforms>` +
      `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>` +
      `<ds:DigestValue>${to_digest}</ds:DigestValue>` +
      `</ds:Reference>` +
      `</ds:SignedInfo>`;

    // f) Signature: inject extra namespaces into SignedInfo, parse, C14N, sign
    //    SignedInfo already has xmlns:ds, add xmlns:wsa, xmlns:soap, xmlns:wcf
    const si_with_ns = signed_info_xml.replace(
      `<ds:SignedInfo xmlns:ds="${NS.ds}">`,
      `<ds:SignedInfo xmlns:ds="${NS.ds}" xmlns:wsa="${NS.wsa}" xmlns:soap="${NS.soap}" xmlns:wcf="${NS.wcf}">`,
    );
    const si_doc = parser.parseFromString(si_with_ns, 'text/xml');
    const canonical_si_str = c14n
      .process(si_doc.documentElement, {
        inclusiveNamespacesPrefixList: ['ds', 'wsa', 'soap', 'wcf'],
      })
      .toString();

    this.logger.debug(`Canonical SignedInfo: ${canonical_si_str}`);

    // g) RSA-SHA256 sign the canonical SignedInfo. Delegated so the same bytes
    //    can be signed by an in-process PEM or by a non-exportable HSM key.
    const signature_value = await credentials.signer.sign(
      Buffer.from(canonical_si_str, 'utf8'),
    );

    // h) Build the complete signed envelope as a string (avoid DOM serialization
    //    which adds redundant namespace declarations to child elements)
    const signature_block =
      `<ds:Signature xmlns:ds="${NS.ds}" Id="${sig_id}">` +
      signed_info_xml +
      `<ds:SignatureValue>${signature_value}</ds:SignatureValue>` +
      `<ds:KeyInfo Id="${ki_id}">` +
      `<wsse:SecurityTokenReference wsu:Id="${str_id}">` +
      `<wsse:Reference URI="#${cert_id}" ValueType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-x509-token-profile-1.0#X509v3"/>` +
      `</wsse:SecurityTokenReference>` +
      `</ds:KeyInfo>` +
      `</ds:Signature>`;

    // Insert signature into the envelope string (before </wsse:Security>)
    return (
      '<?xml version="1.0" encoding="UTF-8"?>' +
      envelope_xml.replace(
        '</wsse:Security>',
        signature_block + '</wsse:Security>',
      )
    );
  }

  /**
   * Builds the SOAP envelope for SendBillSync.
   */
  private async buildSendBillSyncEnvelope(
    zip_base64: string,
    file_name: string,
    endpoint: string,
    soap_action: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    return this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:SendBillSync>
      <wcf:fileName>${file_name}</wcf:fileName>
      <wcf:contentFile>${zip_base64}</wcf:contentFile>
    </wcf:SendBillSync>`,
      credentials,
    );
  }

  /**
   * Builds the SOAP envelope for SendEventUpdateStatus.
   */
  private async buildSendEventEnvelope(
    zip_base64: string,
    file_name: string,
    endpoint: string,
    soap_action: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    return this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:SendEventUpdateStatus>
      <wcf:fileName>${file_name}</wcf:fileName>
      <wcf:contentFile>${zip_base64}</wcf:contentFile>
    </wcf:SendEventUpdateStatus>`,
      credentials,
    );
  }

  /**
   * Builds the SOAP envelope for SendTestSetAsync.
   */
  private async buildSendTestSetEnvelope(
    zip_base64: string,
    file_name: string,
    test_set_id: string,
    endpoint: string,
    soap_action: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    return this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:SendTestSetAsync>
      <wcf:fileName>${file_name}</wcf:fileName>
      <wcf:contentFile>${zip_base64}</wcf:contentFile>
      <wcf:testSetId>${test_set_id}</wcf:testSetId>
    </wcf:SendTestSetAsync>`,
      credentials,
    );
  }

  /**
   * Builds the SOAP envelope for GetStatus.
   */
  /**
   * Consulta los rangos de numeración autorizados para un OFE.
   *
   * `accountCode` es el NIT del obligado; `accountCodeT` el del proveedor
   * tecnológico, que en software propio es el MISMO NIT; `softwareCode` el GUID
   * del software registrado.
   *
   * Devuelve la respuesta cruda a propósito: los nombres de campo del
   * `NumberRangeResponse` se leen de lo que la DIAN conteste, no se adivinan. Ese
   * es el punto — dejar de transcribir.
   */
  async getNumberingRange(
    account_code: string,
    account_code_t: string,
    software_code: string,
    environment: 'test' | 'production',
    credentials?: WsSecurityCredentials,
  ) {
    const endpoint = DIAN_ENDPOINTS[environment].url;
    const soap_action = DIAN_SOAP_ACTIONS.GetNumberingRange;
    const soap_body = await this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:GetNumberingRange>
      <wcf:accountCode>${account_code}</wcf:accountCode>
      <wcf:accountCodeT>${account_code_t}</wcf:accountCodeT>
      <wcf:softwareCode>${software_code}</wcf:softwareCode>
    </wcf:GetNumberingRange>`,
      credentials,
    );
    return this.executeWithRetry(endpoint, soap_action, soap_body);
  }

  private async buildGetStatusEnvelope(
    tracking_id: string,
    endpoint: string,
    soap_action: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    return this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:GetStatus>
      <wcf:trackId>${tracking_id}</wcf:trackId>
    </wcf:GetStatus>`,
      credentials,
    );
  }

  /**
   * Builds the SOAP envelope for GetStatusZip (async test-set polling).
   * DIAN expects the ZipKey acknowledgement as the trackId.
   */
  private async buildGetStatusZipEnvelope(
    zip_key: string,
    endpoint: string,
    soap_action: string,
    credentials?: WsSecurityCredentials,
  ): Promise<string> {
    return this.wrapEnvelope(
      endpoint,
      soap_action,
      `<wcf:GetStatusZip>
      <wcf:trackId>${zip_key}</wcf:trackId>
    </wcf:GetStatusZip>`,
      credentials,
    );
  }
}
