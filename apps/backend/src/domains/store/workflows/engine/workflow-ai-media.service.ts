import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import {
  WORKFLOW_AI_MEDIA_TASKS,
  WorkflowAiTask,
  WorkflowDefinitionV1,
  WorkflowStageDef,
} from '@common/workflows/contract';
import { DossiersService } from '../../documents/dossiers.service';
import { StoredFilesService } from '../../documents/stored-files.service';
import { VOICE_STT_APP_KEY, VOICE_TTS_APP_KEY } from '../../vexi/vexi-speech.constants';
import {
  EMPTY_AUDIO_CODE,
  EMPTY_TRANSCRIPTION_CODE,
  WorkflowAiService,
  WorkflowAiTokens,
} from '../ai/workflow-ai.service';
import {
  AiStepAnswer,
  AiStepFailure,
  MAX_TEXT,
  MAX_TEXTAREA,
  aiStepFailure,
  failureOfRun,
} from './workflow-ai-step.logic';
import { WorkflowInstanceRow, WorkflowTx } from './workflow-engine.types';

/**
 * Applications the audio nodes run through. They are the platform voice
 * applications (STT / TTS), so the provider, voice and language are the ones
 * the super-admin already configured; the spend goes to the Flows ledger.
 */
export const WORKFLOW_TRANSCRIBE_APP_KEY = VOICE_STT_APP_KEY;
export const WORKFLOW_SPEAK_APP_KEY = VOICE_TTS_APP_KEY;

/** Largest audio a transcription node sends to the provider. */
export const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;
/** Longest text a voice node reads aloud. */
export const MAX_SPEAK_CHARS = 4000;

const AI_ACTOR = { type: 'ai' as const, id: null };

export function isMediaTask(task: WorkflowAiTask | undefined): boolean {
  return !!task && WORKFLOW_AI_MEDIA_TASKS.includes(task);
}

/** Provider format of an audio MIME type (`audio/mpeg` → `mp3`). */
export function audioFormatOf(mime: string | null | undefined, name?: string | null): string {
  const m = (mime ?? '').toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('flac')) return 'flac';
  const ext = (name ?? '').split('.').pop()?.toLowerCase();
  return ext && ext.length <= 4 ? ext : 'mp3';
}

function extensionOf(contentType: string): string {
  const format = audioFormatOf(contentType);
  return format === 'm4a' ? 'm4a' : format;
}

export type AiMediaOutcome =
  | {
      answer: AiStepAnswer;
      model: string | null;
      tokens: WorkflowAiTokens;
      /** `speak`: the generated file joins the request dossier. */
      attach?: { fieldKey: string; fileId: number };
    }
  | { failure: AiStepFailure };

/**
 * QUI-1094: the audio AI nodes. `transcribe` reads the audio of its `file`
 * input and writes the text; `speak` reads its text input and writes the
 * generated audio as a new file of the request. Both call the metered Flows
 * gateway outside any transaction; a retryable provider failure throws so the
 * outbox retries it.
 */
@Injectable()
export class WorkflowAiMediaService {
  private readonly logger = new Logger(WorkflowAiMediaService.name);

  constructor(
    private readonly ai: WorkflowAiService,
    private readonly files: StoredFilesService,
    private readonly s3: S3Service,
    private readonly dossiers: DossiersService,
  ) {}

  async run(
    instance: WorkflowInstanceRow,
    definition: WorkflowDefinitionV1,
    stage: WorkflowStageDef,
  ): Promise<AiMediaOutcome> {
    const ai = stage.ai!;
    const input = ai.inputs[0];
    const output = ai.outputs[0];
    const ref = {
      purpose: 'ai_step' as const,
      definitionId: instance.definition_id,
      instanceId: instance.id,
      stageKey: stage.key,
    };
    const data = instance.data ?? {};
    // QUI-1477: the retries of this stage entry charge a single audio.
    const chargeId = `workflow-ai:${instance.id}:${stage.key}:${instance.stage_entry_seq}`;

    if (ai.task === 'transcribe') {
      const audio = await this.readAudio(data[input]);
      if (!audio) return { failure: aiStepFailure('no_input') };
      const result = await this.ai.transcribe(
        { ...ref, appKey: WORKFLOW_TRANSCRIBE_APP_KEY },
        audio,
        chargeId,
      );
      if (result.status !== 'success') return this.failed(result);
      const field = (definition.fields ?? []).find((f) => f.key === output);
      const max = field?.type === 'text' ? MAX_TEXT : MAX_TEXTAREA;
      return {
        answer: { values: { [output]: result.value.text.slice(0, max) }, confidence: null, reason: null },
        model: result.model,
        tokens: result.tokens,
      };
    }

    const text = typeof data[input] === 'string' ? (data[input] as string).trim() : '';
    if (!text) return { failure: aiStepFailure('no_input') };
    let fileId = 0;
    const result = await this.ai.speak(
      { ...ref, appKey: WORKFLOW_SPEAK_APP_KEY },
      text.slice(0, MAX_SPEAK_CHARS),
      {
        chargeId,
        deliver: async ({ audioBase64, contentType }) => {
          const mimeType = contentType.split(';')[0].trim() || 'audio/mpeg';
          const file = await this.files.upload({
            buffer: Buffer.from(audioBase64, 'base64'),
            originalName: `${instance.reference}-${stage.key}.${extensionOf(mimeType)}`,
            mimeType,
            source: 'generated',
            folder: `workflows/${instance.id}`,
            actor: AI_ACTOR,
          });
          fileId = file.id;
        },
      },
    );
    if (result.status !== 'success') return this.failed(result);
    return {
      answer: { values: { [output]: fileId }, confidence: null, reason: null },
      model: result.model,
      tokens: result.tokens,
      attach: { fieldKey: output, fileId },
    };
  }

  /** Inside the settle transaction: the generated audio joins the dossier. */
  async attach(
    tx: WorkflowTx,
    instance: WorkflowInstanceRow,
    stage: WorkflowStageDef,
    attach: { fieldKey: string; fileId: number },
  ): Promise<void> {
    const dossier =
      (await this.dossiers.getByInstance(instance.id, tx)) ??
      (await this.dossiers.createForInstance(tx, instance));
    await this.dossiers.addFileItem(tx, {
      dossier_id: dossier.id,
      file_id: attach.fileId,
      stage_key: stage.key,
      field_key: attach.fieldKey,
      actor: AI_ACTOR,
    });
  }

  /** The audio of a `file` field value (one id or a list: the first). */
  private async readAudio(value: unknown): Promise<{ data: string; format: string } | null> {
    const id = Number(Array.isArray(value) ? value[0] : value);
    if (!Number.isInteger(id) || id <= 0) return null;
    try {
      const file = await this.files.findOne(id);
      const mime = String(file.mime_type ?? '');
      if (!mime.startsWith('audio/') && !mime.startsWith('video/')) return null;
      if (Number(file.size_bytes ?? 0) > MAX_TRANSCRIBE_BYTES) return null;
      const buffer = await this.s3.downloadFile(file.s3_key);
      if (buffer.length === 0 || buffer.length > MAX_TRANSCRIBE_BYTES) return null;
      return { data: buffer.toString('base64'), format: audioFormatOf(mime, file.original_name) };
    } catch (e) {
      this.logger.warn(`transcription input file ${id} unreadable: ${(e as Error)?.message}`);
      return null;
    }
  }

  private failed(
    result: Parameters<typeof failureOfRun>[0],
  ): { failure: AiStepFailure } {
    if (result.status === 'failed' && result.retryable) throw new Error(result.error);
    // An audio with no speech is a final "no input", never a provider error.
    if (result.status === 'failed' && result.code === EMPTY_TRANSCRIPTION_CODE) {
      return { failure: aiStepFailure('no_input') };
    }
    // A speech answer with no audio is a final "invalid output".
    if (result.status === 'failed' && result.code === EMPTY_AUDIO_CODE) {
      return { failure: aiStepFailure('invalid_output') };
    }
    return { failure: failureOfRun(result) };
  }
}
