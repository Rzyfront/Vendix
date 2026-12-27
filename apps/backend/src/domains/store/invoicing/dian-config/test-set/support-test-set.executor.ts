import { Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { resolveInvoiceControl } from '../../../../../common/helpers/invoice-control.helper';
import {
  localDateString,
  localTimeString,
} from '../../../../../common/utils/store-timezone.util';
import type { WsSecurityCredentials } from '../../providers/dian-direct/dian-soap.client';
import {
  buildDianXmlFileName,
  buildDianZipFileName,
  softwareCodeForOperationMode,
} from '../../utils/dian-file-naming.util';
import type { TestSetPollAttempt } from '../dian-test.service';
import {
  buildNotePhaseView,
  canWriteEnablementStatus,
  isTestSetClosedByDian,
} from '../note-phase-gate.util';
import { analyzeTestSetWait } from '../test-set-wait.util';
import {
  indexDocumentsByZipKey,
  type TestSetZipVerdict,
} from '../test-set-zip-aggregate.util';
import type {
  DianTestSetExecutor,
  DianTestSetRun,
  DianTestSetTools,
} from './dian-test-set-executor.interface';
import {
  resolveSupportTestSetComposition,
  supportTestSetSize,
  type SupportTestSetComposition,
} from './support-test-set.composition';
import {
  buildSupportTestSetDocuments,
  type SupportTestSetDocument,
} from './support-test-set.documents';
import {
  aggregateSupportTestSet,
  buildSupportTestSetView,
  canSendHeldNotes,
  findTestSetClosure,
  hasAcceptedInTestSet,
  isSendingHeldNotes,
  mayHaveReachedTestSet,
  readApproval,
  readUsedNumbers,
  sendableHeldNotes,
} from './support-test-set.verdict';
import { assertOwnTestSetId } from './test-set-id.guard';
import { resolveTestSetIssuer } from './test-set-issuer';

interface SignedFile {
  kind: SupportTestSetDocument['kind'];
  number: string;
  cuds: string;
  name: string;
  consecutive: number;
  content: string;
  references?: string;
}

interface Submission {
  file_name: string;
  zip_file_name: string;
  zip_key: string | null;
  success: boolean;
  phase: 1 | 2;
  status_code?: string;
  status_message?: string;
  raw_response?: string;
  error_messages?: string[];
  rejection_rules?: TestSetZipVerdict['rejection_rules'];
  error?: string;
}

const logger = new Logger('SupportTestSet');

/** Set de documento soporte: documentos soporte y sus notas de ajuste. */
export const supportTestSetExecutor: DianTestSetExecutor = {
  configuration_type: 'support_document',
  numbering_document_type: 'support_document',
  // El anexo del documento soporte no fija un rango de pruebas: cada empresa
  // recibe el suyo en el portal y queda marcado al registrarlo como tal.
  // Sin la marca seguiría sirviendo para documentos reales.
  isTestNumbering: (resolution) => resolution.is_test_numbering === true,
  assertOptions(options) {
    if (options.smoke || options.validate_only || options.validate_kind) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_SUPPORT_SET_002,
        'El set de documento soporte se envía completo: la prueba de un solo documento es solo para facturas. No se envió nada ni se gastó numeración.',
      );
    }
    resolveSupportTestSetComposition(options.support_composition);
  },
  assertConfig: assertOwnTestSetId,
  aggregate: aggregateSupportTestSet,
  assertHeldNotesReady(config) {
    const result = (config.last_test_result ?? {}) as Record<string, any>;
    if (!buildNotePhaseView(result.note_phase)?.deferred_count) return;
    if (isSendingHeldNotes(result)) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_TEST_SET_002,
        'Las notas de ajuste ya se están enviando. Espera a que terminen y consulta el resultado.',
        { dian_configuration_id: config.id },
      );
    }
    if (canSendHeldNotes(result)) return;
    throw new VendixHttpException(
      ErrorCodes.DIAN_SUPPORT_SET_003,
      'Las notas de ajuste guardadas esperan a que la DIAN acepte sus documentos soporte. Consulta el resultado y vuelve a intentarlo.',
      { dian_configuration_id: config.id },
    );
  },
  // Aprobado sin que la DIAN lo confirme, el portal puede decir otra cosa: se reabre.
  // Lo que confirmó la DIAN, lo heredado y producción quedan cerrados.
  assertCanDiscard(config) {
    if (!isTestSetClosedByDian(config.enablement_status)) return;
    if (
      config.enablement_status === 'test_set_passed' &&
      config.environment === 'test' &&
      !config.enablement_inherited_from_id &&
      ['minimum', 'unconfirmed'].includes(
        readApproval((config.last_test_result ?? {}) as Record<string, any>) ??
          '',
      )
    ) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.DIAN_TEST_SET_006,
      'El set de pruebas de documento soporte ya está aprobado y no se puede volver a abrir.',
      { dian_configuration_id: config.id },
    );
  },
  sendableHeldNotes,
  keepsBatchOnFailure: true,
  run: runSupportTestSet,
};

async function runSupportTestSet(run: DianTestSetRun, tools: DianTestSetTools) {
  const { config, resolution, software_pin, cert_password, started_at } = run;
  const composition = resolveSupportTestSetComposition(
    run.options.support_composition,
  );
  const size = supportTestSetSize(composition);
  const previous = (config.last_test_result ?? {}) as Record<string, any>;

  // Todo lo que puede fallar, también armar y firmar, va ANTES de reservar.
  const software_code = softwareCodeForOperationMode(config.operation_mode);
  const first_number = Math.max(
    resolution.range_from,
    (resolution.current_number ?? 0) + 1,
  );
  const last_number = first_number + size - 1;
  if (last_number > resolution.range_to) {
    const available = Math.max(0, resolution.range_to - first_number + 1);
    throw new VendixHttpException(
      ErrorCodes.DIAN_TEST_SET_003,
      `A la numeración ${resolution.prefix} le quedan ${available} números y el set necesita ${size}.`,
      { resolution_id: resolution.id, available, required: size },
    );
  }
  const { issuer, timezone } = await resolveTestSetIssuer(tools.prisma, config);
  const issued_at = new Date();
  // La numeración de pruebas se guarda inactiva para que ningún documento real
  // la tome; aquí se usa a propósito.
  const control = resolveInvoiceControl(
    { ...resolution, is_active: true },
    timezone,
    issued_at,
    { resolution_id: resolution.id, document_type: resolution.document_type },
  );
  if (!config.certificate_s3_key || !cert_password) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_CERT_001,
      'Falta el certificado digital de la empresa para firmar los documentos de prueba.',
      { dian_configuration_id: config.id },
    );
  }
  const p12 = await tools.s3_service.downloadImage(config.certificate_s3_key);
  const ws_credentials: WsSecurityCredentials = tools.xml_signer.buildWsCredentials(
    p12,
    cert_password,
    config.certificate_kms_key_id,
  );

  const issue_date = localDateString(issued_at, timezone);
  const issue_time = localTimeString(issued_at, timezone);
  const files: SignedFile[] = [];
  for (const document of buildSupportTestSetDocuments({
    composition,
    prefix: resolution.prefix,
    first_number,
    issue_date,
    issue_time,
    buyer: issuer,
    control,
    software_id: config.software_id,
    software_pin,
  })) {
    tools.assertSendable(document.xml);
    files.push({
      kind: document.kind,
      number: document.number,
      cuds: document.cuds,
      consecutive: document.consecutive,
      references: document.references,
      name: buildDianXmlFileName(document.kind, {
        nit: config.nit,
        consecutive: document.consecutive,
        software_code,
        year: issue_date,
      }),
      // DSFC02b: la fecha de la firma es la de expedición del documento.
      content: await tools.xml_signer.sign(
        document.xml,
        p12,
        cert_password,
        config.certificate_kms_key_id,
        issued_at,
        timezone,
      ),
    });
    // Firmar es CPU pura: se cede un turno por documento.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  await reserveNumbering(run, tools, last_number);
  const may_write_status = canWriteEnablementStatus(config.enablement_status);
  if (may_write_status) {
    await tools.prisma.dian_configurations.update({
      where: { id: config.id },
      data: { enablement_status: 'testing' },
    });
  }

  const send = async (
    batch: SignedFile[],
    phase: 1 | 2,
    onSent: (sent: Submission[]) => Promise<void>,
  ): Promise<Submission[]> => {
    const sent: Submission[] = [];
    for (const file of batch) {
      sent.push(
        await submitFile(run, tools, file, phase, {
          ws_credentials,
          zip_file_name: buildDianZipFileName({
            nit: config.nit,
            consecutive: file.consecutive,
            software_code,
            year: issue_date,
          }),
        }),
      );
      // Sin este guardado solo se pierde el avance: los números ya están tomados
      // y el resultado completo se guarda al final.
      await onSent(sent).catch((error) =>
        logger.warn(`No se guardó el avance del set: ${error?.message}`),
      );
      // La DIAN ya cerró el set: lo que falta recibiría la misma respuesta.
      if (
        findTestSetClosure({
          test_set_id: config.test_set_id,
          submissions: sent,
        })
      ) {
        break;
      }
    }
    return sent;
  };

  const record = {
    executed_at: new Date().toISOString(),
    kind: 'support_document',
    total_documents: files.length,
    generated_documents: files.length,
    resolution_id: resolution.id,
    number_from: first_number,
    number_to: last_number,
    operation_mode: config.operation_mode,
    test_set_id: config.test_set_id,
    // Sin esto no se cree que el set «ya está aceptado».
    reached_before: mayHaveReachedTestSet(previous, config.test_set_id),
    // Y sin esto no se afirma que la DIAN aprobó el set de este documento.
    accepted_before: hasAcceptedInTestSet(previous, config.test_set_id),
    used_numbers: [
      ...readUsedNumbers(previous),
      { resolution_id: resolution.id, from: first_number, to: last_number },
    ],
    composition,
    timezone,
    issue_date,
    issue_time,
    // `cufe` es la clave con la que el resto del flujo pregunta por documento;
    // en estos documentos guarda el CUDS.
    documents: files.map((f) => ({
      number: f.number,
      cufe: f.cuds,
      kind: f.kind,
      file_name: f.name,
      ...(f.references ? { references: f.references } : {}),
      issue_date,
      issue_time,
    })),
    ...(Array.isArray(previous.abandoned_batches) &&
    previous.abandoned_batches.length
      ? { abandoned_batches: previous.abandoned_batches }
      : {}),
  };

  const notes = files.filter((f) => f.kind === 'support_adjustment_note');
  const held = {
    sent: false,
    reason: 'Las notas de ajuste esperan a que la DIAN acepte los documentos soporte.',
    polls: 0,
    deferred: notes.map(({ name, consecutive, content }) => ({
      name,
      consecutive,
      content,
    })),
  };
  // El worker no reintenta: si muere, lo enviado y las notas ya firmadas quedan
  // guardados y consultables. Se guarda antes del primer envío y tras cada uno.
  const saveProgress = (sent: Submission[], extra: Record<string, unknown>) =>
    saveResult(run, tools, {
      result: {
        ...record,
        ...batchFields(sent),
        ...(notes.length ? { note_phase: held } : {}),
        pending: true,
        rejected: false,
        ...extra,
      },
    });
  await saveProgress([], { sending: true });
  const submissions = await send(
    files.filter((f) => f.kind === 'support_document'),
    1,
    (sent) => saveProgress(sent, { sending: true }),
  );
  const poll_history: TestSetPollAttempt[] = [];
  let verdicts: Record<string, TestSetZipVerdict> = {};
  let note_phase: Record<string, unknown> | undefined;

  if (notes.length) {
    const document_keys = zipKeysOf(submissions);
    await saveProgress(submissions, {});
    const wait = await tools.waitForRegistered(
      document_keys,
      ws_credentials,
      poll_history,
      {
        dian_configuration_id: config.id,
        documents_by_zip_key: indexDocumentsByZipKey({
          submissions,
          documents: record.documents,
        }),
      },
    );
    verdicts = wait.verdicts;
    if (wait.ready) {
      const sendable = new Set(
        sendableHeldNotes({
          documents: record.documents,
          submissions,
          zip_verdicts: verdicts,
          note_phase: held,
        }).map((note) => note.name),
      );
      // Una nota sin acuse, o sin documento aceptado, conserva su XML firmado.
      const stillHeld = (sent: Submission[]) => {
        const received = new Set(
          sent.filter((s) => s.zip_key).map((s) => s.file_name),
        );
        return held.deferred.filter((note) => !received.has(note.name));
      };
      const sent_notes = await send(
        notes.filter((note) => sendable.has(note.name)),
        2,
        (sent) =>
          saveProgress([...submissions, ...sent], {
            sending: true,
            zip_verdicts: verdicts,
            note_phase: { ...held, deferred: stillHeld(sent) },
          }),
      );
      submissions.push(...sent_notes);
      const deferred = stillHeld(sent_notes);
      note_phase = {
        sent: deferred.length === 0,
        reason: wait.reason,
        polls: wait.polls,
        deferred,
      };
    } else {
      note_phase = { ...held, reason: wait.reason, polls: wait.polls };
    }
  }

  const result: Record<string, any> = {
    ...record,
    ...batchFields(submissions),
    poll_history,
    zip_verdicts: verdicts,
    ...(note_phase ? { note_phase } : {}),
  };
  const aggregate = aggregateSupportTestSet(result, result.zip_keys, verdicts);
  const primary = aggregate.primary_key ? verdicts[aggregate.primary_key] : null;
  const first = submissions[0];
  Object.assign(result, {
    zip_counts: aggregate.counts,
    pending: aggregate.pending,
    rejected: aggregate.rejected,
    tracking_id: result.zip_key,
    dian_response: aggregate.closure
      ? { success: true, error_messages: [], ...aggregate.closure }
      : {
          success: aggregate.success,
          status_code: primary?.status_code ?? first?.status_code,
          status_message: primary?.status_message ?? first?.status_message,
          error_messages: primary?.error_messages ?? first?.error_messages ?? [],
          raw_response: primary?.raw_response,
        },
  });
  await saveResult(run, tools, {
    result,
    success: aggregate.success,
    may_write_status,
  });
  if (aggregate.success && may_write_status) tools.recordTestSetPassed();
  const message = outcomeMessage(aggregate, composition, readApproval(result));
  await tools.createAuditLog(config.id, {
    action: 'run_test_set',
    status: aggregate.success ? 'success' : aggregate.pending ? 'pending' : 'error',
    error_message: aggregate.success ? null : message,
    duration_ms: Date.now() - started_at,
  });

  return {
    success: aggregate.success,
    pending: aggregate.pending,
    rejected: aggregate.rejected,
    message,
    environment: config.environment,
    executed_at: result.executed_at,
    total_documents: files.length,
    transmitted_documents: submissions.length,
    number_from: first_number,
    number_to: last_number,
    zip_key: result.zip_key,
    zip_counts: aggregate.counts,
    note_phase: buildNotePhaseView(note_phase),
    wait: analyzeTestSetWait(result),
    enablement_status: !may_write_status
      ? config.enablement_status
      : aggregate.success
        ? 'test_set_passed'
        : 'testing',
    support_set: buildSupportTestSetView(result),
    response_time_ms: Date.now() - started_at,
  };
}

/** Reserva atómica: dos envíos a la vez no pueden tomar el mismo bloque. */
async function reserveNumbering(
  { config, resolution }: DianTestSetRun,
  tools: DianTestSetTools,
  last_number: number,
): Promise<void> {
  const reserved = await tools.prisma.invoice_resolutions.updateMany({
    where: { id: resolution.id, current_number: resolution.current_number },
    data: { current_number: last_number },
  });
  if (reserved.count > 0) return;
  throw new VendixHttpException(
    ErrorCodes.DIAN_TEST_SET_002,
    'Otro envío está usando esta numeración. Espera a que termine y vuelve a intentarlo.',
    { dian_configuration_id: config.id, resolution_id: resolution.id },
  );
}

/** Un documento por ZIP. Un fallo de red no aborta: el resto ya gastó número. */
async function submitFile(
  { config }: DianTestSetRun,
  tools: DianTestSetTools,
  file: SignedFile,
  phase: 1 | 2,
  target: {
    zip_file_name: string;
    ws_credentials: WsSecurityCredentials | undefined;
  },
): Promise<Submission> {
  const base = {
    file_name: file.name,
    zip_file_name: target.zip_file_name,
    phase,
  };
  let submission: Submission;
  let response_xml: string | null = null;
  try {
    const response = await tools.soap_client.sendTestSetAsync(
      tools.buildZip([{ name: file.name, content: file.content }]),
      target.zip_file_name,
      config.test_set_id!,
      'test',
      target.ws_credentials,
    );
    // Sin ZipKey no hubo acuse: la respuesta es el rechazo del envío.
    const decoded = response.zip_key
      ? {}
      : tools.decodeRejection(response.raw_response);
    response_xml = response.raw_response ?? null;
    submission = {
      ...base,
      zip_key: response.zip_key ?? null,
      success: response.success,
      status_code: response.status_code,
      status_message: response.status_message,
      raw_response: response.raw_response?.slice(0, 4000),
      ...(response.error_messages?.length
        ? { error_messages: response.error_messages }
        : {}),
      ...(decoded.rejection_rules?.length
        ? { rejection_rules: decoded.rejection_rules }
        : {}),
    };
  } catch (error) {
    submission = {
      ...base,
      zip_key: null,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!submission.zip_key) {
    logger.warn(`La DIAN no recibió ${file.number} del set de documento soporte`);
    await tools.createAuditLog(config.id, {
      action: 'test_set_document_rejected',
      status: 'error',
      document_type: file.kind,
      document_number: file.number,
      cufe: file.cuds,
      request_xml: file.content,
      response_xml,
      error_message:
        submission.error_messages?.join(' | ') ||
        submission.error ||
        submission.status_message,
    });
  }
  return submission;
}

function zipKeysOf(submissions: Submission[]): string[] {
  return submissions.map((s) => s.zip_key).filter((k): k is string => !!k);
}

function batchFields(submissions: Submission[]) {
  const zip_keys = zipKeysOf(submissions);
  return {
    submissions,
    transmitted_documents: submissions.length,
    zip_keys,
    // El primero representa al lote para la consulta y el cron de siempre.
    zip_key: zip_keys[0] ?? null,
  };
}

async function saveResult(
  { config }: DianTestSetRun,
  tools: DianTestSetTools,
  data: {
    result: Record<string, any>;
    success?: boolean;
    may_write_status?: boolean;
  },
): Promise<void> {
  await tools.prisma.dian_configurations.update({
    where: { id: config.id },
    data: {
      last_test_result: data.result as any,
      ...(data.success ? { enablement_evidence: data.result as any } : {}),
      ...(data.success && data.may_write_status
        ? { enablement_status: 'test_set_passed' as const }
        : {}),
    },
  });
}

function outcomeMessage(
  aggregate: ReturnType<typeof aggregateSupportTestSet>,
  composition: SupportTestSetComposition,
  approval: ReturnType<typeof readApproval>,
): string {
  if (approval === 'unconfirmed') {
    return (
      'La DIAN respondió que este set ya está aceptado, pero no ha aceptado ningún documento enviado desde Vendix. ' +
      'Confirma en su portal que el identificador sea el de documento soporte.'
    );
  }
  if (aggregate.closure) {
    return 'La DIAN confirmó que el set de documento soporte está aceptado.';
  }
  if (aggregate.success) {
    return (
      `La DIAN aceptó el mínimo indicado: ${composition.min_support_documents} documento(s) soporte ` +
      `y ${composition.min_adjustment_notes} nota(s) de ajuste. Confirma en su portal que el set esté aceptado.`
    );
  }
  if (aggregate.pending) {
    return 'La DIAN recibió el set de documento soporte y todavía lo está validando.';
  }
  return (
    `La DIAN no aceptó el mínimo del set: ${composition.min_support_documents} documento(s) soporte ` +
    `y ${composition.min_adjustment_notes} nota(s) de ajuste. Revisa el motivo de cada documento.`
  );
}
