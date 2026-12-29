import { WORKFLOW_SCHEMA_V1, WorkflowDefinitionV1, WorkflowStageDef } from '@common/workflows/contract';
import {
  buildWorkflowKit,
  seedDefinition,
  seedPeople,
} from '../../../../testing/workflows/workflow-test-kit';
import { AiStepRow } from './workflow-ai-step.service';
import { WorkflowAiMediaService, audioFormatOf } from './workflow-ai-media.service';

const FIELDS: WorkflowDefinitionV1['fields'] = [
  { key: 'nota', type: 'file', label: 'Nota de voz' },
  { key: 'texto', type: 'textarea', label: 'Texto' },
  { key: 'audio', type: 'file', label: 'Audio' },
];

const flow = (ai: Record<string, unknown>, form: string[]): WorkflowDefinitionV1 =>
  ({
    schema: WORKFLOW_SCHEMA_V1,
    key: 'voz',
    name: 'Voz',
    fields: FIELDS,
    stages: [
      {
        key: 'inicio',
        name: 'Inicio',
        type: 'form',
        start: true,
        assignee: { kind: 'user', user_id: 1 },
        form: { fields: form },
        transitions: [{ to: 'ia', on: 'submit' }],
      },
      {
        key: 'ia',
        name: 'Audio IA',
        type: 'ai',
        ai: { instructions: '', ...ai },
        transitions: [{ to: 'fin', on: 'auto' }],
      } as WorkflowStageDef,
      { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
    ],
  }) as WorkflowDefinitionV1;

describe('QUI-1094 · nodos de IA de audio (transcripción y voz)', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  let gateway: { transcribe: jest.Mock; speak: jest.Mock };
  let files: { findOne: jest.Mock; upload: jest.Mock };
  let s3: { downloadFile: jest.Mock };
  const instance = (id: number) => kit.db.table('workflow_instances').find((i) => i.id === id)!;
  const events = (id: number) => kit.db.table('workflow_instance_events').filter((e) => e.instance_id === id);

  beforeEach(() => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    gateway = { transcribe: jest.fn(), speak: jest.fn() };
    files = { findOne: jest.fn(), upload: jest.fn() };
    s3 = { downloadFile: jest.fn() };
    (kit.aiStep as any).media = new WorkflowAiMediaService(
      gateway as any,
      files as any,
      s3 as any,
      kit.dossiers as any,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  async function toAiStage(def: WorkflowDefinitionV1, values: Record<string, unknown>) {
    seedDefinition(kit.db, def);
    kit.as({ user_id: 1 });
    const started = await kit.engine.start({ definitionKey: def.key });
    const task = kit.db.table('workflow_tasks').find((t) => t.instance_id === started.instance.id)!;
    await kit.engine.completeTask({
      taskId: task.id,
      outcome: 'submit',
      values,
      expectedRowVersion: started.instance.row_version,
    });
    const r = kit.db.table('workflow_outbox').find((o) => o.kind === 'ai_step')!;
    const row: AiStepRow = { id: r.id, store_id: r.store_id, instance_id: r.instance_id, payload: r.payload };
    return { id: started.instance.id as number, row };
  }

  it('transcripción: lee el audio del campo archivo y escribe el texto', async () => {
    const { id, row } = await toAiStage(
      flow({ task: 'transcribe', inputs: ['nota'], outputs: ['texto'] }, ['nota']),
      { nota: 7 },
    );
    files.findOne.mockResolvedValue({ id: 7, s3_key: 'k/7', mime_type: 'audio/ogg', size_bytes: 3, original_name: 'n.ogg' });
    s3.downloadFile.mockResolvedValue(Buffer.from('abc'));
    gateway.transcribe.mockResolvedValue({
      status: 'success',
      value: { text: 'Hola, necesito una cita.' },
      model: 'stt-1',
      tokens: { prompt: 0, completion: 0, total: 0 },
    });
    await kit.aiStep.execute(row);
    expect(gateway.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ appKey: 'vexi_voice_stt', purpose: 'ai_step', instanceId: id, stageKey: 'ia' }),
      { data: Buffer.from('abc').toString('base64'), format: 'ogg' },
      expect.stringContaining(`workflow-ai:${id}:ia:`),
    );
    expect(kit.aiGateway.run).not.toHaveBeenCalled();
    expect(instance(id).data).toMatchObject({ texto: 'Hola, necesito una cita.' });
    expect(events(id).find((e) => e.type === 'ai_step_completed')?.payload).toMatchObject({
      task: 'transcribe',
      output_keys: ['texto'],
    });
  });

  it('transcripción sin audio: no llama a la IA y deja el paso fallido con su razón', async () => {
    const { id, row } = await toAiStage(
      flow({ task: 'transcribe', inputs: ['nota'], outputs: ['texto'] }, ['texto']),
      { texto: 'x' },
    );
    await kit.aiStep.execute(row);
    expect(gateway.transcribe).not.toHaveBeenCalled();
    expect(events(id).find((e) => e.type === 'ai_step_failed')?.payload).toMatchObject({ reason_code: 'no_input' });
  });

  it('transcripción vacía: no se reintenta y el paso queda fallido como sin entrada', async () => {
    const { id, row } = await toAiStage(
      flow({ task: 'transcribe', inputs: ['nota'], outputs: ['texto'] }, ['nota']),
      { nota: 7 },
    );
    files.findOne.mockResolvedValue({ id: 7, s3_key: 'k/7', mime_type: 'audio/ogg', size_bytes: 3, original_name: 'n.ogg' });
    s3.downloadFile.mockResolvedValue(Buffer.from('abc'));
    gateway.transcribe.mockResolvedValue({
      status: 'failed',
      error: 'Empty transcription',
      code: 'EMPTY_TRANSCRIPTION',
      retryable: false,
    });
    await expect(kit.aiStep.execute(row)).resolves.toBeUndefined();
    expect(gateway.transcribe).toHaveBeenCalledTimes(1);
    expect(events(id).find((e) => e.type === 'ai_step_failed')?.payload).toMatchObject({ reason_code: 'no_input' });
  });

  it('voz: genera el audio, lo guarda como archivo de la solicitud y lo une al expediente', async () => {
    const { id, row } = await toAiStage(
      flow({ task: 'speak', inputs: ['texto'], outputs: ['audio'] }, ['texto']),
      { texto: 'Tu pedido está listo.' },
    );
    const audio = { audioBase64: Buffer.from('ID3').toString('base64'), contentType: 'audio/mpeg' };
    gateway.speak.mockImplementation(async (_ref, _text, { deliver }) => {
      await deliver(audio);
      return { status: 'success', value: audio, model: 'tts-1', tokens: { prompt: 0, completion: 0, total: 0 } };
    });
    files.upload.mockImplementation(async () =>
      kit.db.insert('stored_files', { store_id: 1, organization_id: 1, s3_key: 'k/a', mime_type: 'audio/mpeg', deleted_at: null }),
    );
    await kit.aiStep.execute(row);
    expect(gateway.speak).toHaveBeenCalledWith(
      expect.objectContaining({ appKey: 'vexi_voice_tts', instanceId: id }),
      'Tu pedido está listo.',
      expect.objectContaining({ chargeId: expect.stringContaining(`workflow-ai:${id}:ia:`) }),
    );
    expect(files.upload).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: 'audio/mpeg', source: 'generated', folder: `workflows/${id}` }),
    );
    const fileId = kit.db.table('stored_files')[0].id;
    expect(instance(id).data).toMatchObject({ audio: fileId });
    expect(
      kit.db.table('dossier_items').find((i) => i.field_key === 'audio' && i.file_id === fileId),
    ).toMatchObject({ stage_key: 'ia', added_by_type: 'ai', status: 'received' });
  });

  it('voz vacía: no se reintenta, no se cobra de nuevo y el paso queda fallido como salida inválida', async () => {
    const { id, row } = await toAiStage(
      flow({ task: 'speak', inputs: ['texto'], outputs: ['audio'] }, ['texto']),
      { texto: 'Hola' },
    );
    gateway.speak.mockResolvedValue({ status: 'failed', error: 'Empty audio', code: 'EMPTY_AUDIO', retryable: false });
    await expect(kit.aiStep.execute(row)).resolves.toBeUndefined();
    expect(gateway.speak).toHaveBeenCalledTimes(1);
    expect(files.upload).not.toHaveBeenCalled();
    expect(events(id).find((e) => e.type === 'ai_step_failed')?.payload).toMatchObject({ reason_code: 'invalid_output' });
  });

  it('QUI-1477: los reintentos de un audio que no se pudo guardar llevan el mismo cobro', async () => {
    const { row } = await toAiStage(
      flow({ task: 'speak', inputs: ['texto'], outputs: ['audio'] }, ['texto']),
      { texto: 'Hola' },
    );
    files.upload.mockRejectedValue(new Error('S3'));
    gateway.speak.mockImplementation(async (_ref, _text, { deliver }) =>
      deliver({ audioBase64: 'SUQz', contentType: 'audio/mpeg' }).catch((e: Error) => ({
        status: 'failed',
        error: e.message,
        code: null,
        retryable: true,
      })),
    );
    await expect(kit.aiStep.execute(row)).rejects.toThrow('S3');
    await expect(kit.aiStep.execute(row)).rejects.toThrow('S3');
    const ids = gateway.speak.mock.calls.map((call) => call[2].chargeId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('un fallo reintentable del proveedor lanza para que el outbox reintente', async () => {
    const { row } = await toAiStage(
      flow({ task: 'speak', inputs: ['texto'], outputs: ['audio'] }, ['texto']),
      { texto: 'Hola' },
    );
    gateway.speak.mockResolvedValue({ status: 'failed', error: 'timeout', code: null, retryable: true });
    await expect(kit.aiStep.execute(row)).rejects.toThrow('timeout');
    expect(files.upload).not.toHaveBeenCalled();
  });

  it('formato del proveedor según el MIME del audio', () => {
    expect(audioFormatOf('audio/mpeg')).toBe('mp3');
    expect(audioFormatOf('audio/webm;codecs=opus')).toBe('webm');
    expect(audioFormatOf('audio/x-wav')).toBe('wav');
    expect(audioFormatOf('', 'nota.m4a')).toBe('m4a');
  });
});
