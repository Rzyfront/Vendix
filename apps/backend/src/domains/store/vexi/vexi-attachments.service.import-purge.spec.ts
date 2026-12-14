import { RequestContextService } from '@common/context/request-context.service';
import { VexController } from '../vex/vex.controller';
import { buildWorld, TENANT_A, TENANT_B, type Tenant } from '../imports/cleanup/testing/import-cleanup-world';

/**
 * u2-06 (D5, SP22, §10.2, §11.3): el adjunto del chat de Vex del que nace una
 * importación se borra al salir de `applying` solo si no está ligado a un
 * registro, con cliente global y predicados explícitos (sin contexto de
 * petición), y su chip responde 404 controlado una vez borrado. Doble en
 * memoria de la base y de un bucket con versionado; dos tiendas.
 */
const NOW = new Date('2026-12-07T12:00:00.000Z');

const ctx = (t: Tenant) => ({
  store_id: t.store_id,
  organization_id: t.organization_id,
  user_id: t.user_id,
  is_super_admin: false,
  is_owner: true,
  permissions: ['store:expenses:read', 'store:orders:purchase_orders:read'],
});

function urlEndpoint(service: unknown) {
  const controller = Object.create(VexController.prototype) as VexController;
  Object.assign(controller, {
    attachments: service,
    responseService: { success: (data: unknown) => ({ data }) },
  });
  return controller;
}

describe('VexiAttachmentsService.deleteImportedAttachment (u2-06, SP22)', () => {
  afterEach(() => {
    (RequestContextService as unknown as { currentContext?: unknown }).currentContext = undefined;
  });

  function setup(linked: Record<string, unknown> = {}) {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A, linked);
    const run = w.run(TENANT_A, 'completed');
    const source = w.source(run, { origin_ref: `vex_attachment:${att.id}` });
    const input = {
      storeId: TENANT_A.store_id,
      organizationId: TENANT_A.organization_id,
      attachmentId: att.id as number,
      runPublicId: run.public_id as string,
      now: NOW,
    };
    return { w, att, run, source, input };
  }

  it('adjunto sin vínculo: borra la fila, todas las versiones del objeto y el derived_text_key', async () => {
    const { w, att, source, input } = setup();
    expect(w.s3.versions.filter((v) => v.key === att.s3_key)).toHaveLength(2);

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toEqual({
      outcome: 'deleted',
      linked_entity_type: null,
      linked_entity_id: null,
      objects_pending: false,
    });

    expect(w.attachmentRow(att.id)).toBeUndefined();
    expect(w.s3.versions.filter((v) => v.key === att.s3_key || v.key === att.derived_text_key)).toEqual([]);
    expect(w.sourceRow(source.id)).toMatchObject({
      chat_attachment_kept: 'deleted',
      chat_attachment_s3_keys: null,
    });
  });

  it("adjunto con linked_entity_type='expense': queda intacto y el evento registra chat_attachment_kept='linked'", async () => {
    const { w, att, run, source, input } = setup({ linked_entity_type: 'expense', linked_entity_id: 9 });

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
      outcome: 'kept_linked',
      linked_entity_type: 'expense',
      linked_entity_id: 9,
    });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
    expect(w.s3.keys(att.derived_text_key)).toEqual([att.derived_text_key]);

    // Por el job del importador: se borra solo la copia de imports/.
    await w.disposal.onRunFinished({
      run_id: run.id,
      store_id: run.store_id,
      status: 'completed',
      applied_rows: 1,
      vex_row_reservation: null,
    });
    expect(w.s3.keys(w.prefixOf(run))).toEqual([]);
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.sourceRow(source.id)).toMatchObject({ storage_status: 'deleted', chat_attachment_kept: 'linked' });
    expect(w.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'import.source_deleted',
        metadata: expect.objectContaining({
          chat_attachment_kept: 'linked',
          linked_entity_type: 'expense',
          chat_notice: 'El archivo se conserva porque está guardado en un gasto',
        }),
      }),
    );
    // El soporte del gasto sigue descargable.
    const out = (await RequestContextService.runIsolated(ctx(TENANT_A), () =>
      urlEndpoint(w.attachments).attachmentUrl(`att_${att.id}`),
    )) as { data: { url: string } };
    expect(out.data.url).toContain(att.s3_key);
  });

  it('adjunto guardado en una OC (stored_file_id): sobrevive a la importación y su recibo sigue descargable', async () => {
    const { w, att, input } = setup({ linked_entity_type: 'purchase_order', linked_entity_id: 3, stored_file_id: 44 });

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
      outcome: 'kept_linked',
      linked_entity_type: 'purchase_order',
    });
    const out = (await RequestContextService.runIsolated(ctx(TENANT_A), () =>
      urlEndpoint(w.attachments).attachmentUrl(`att_${att.id}`),
    )) as { data: { url: string } };
    expect(out.data.url).toContain(att.s3_key);
  });

  it('se liga entre la lectura y el borrado: deleteMany borra 0 filas y se trata como ligado', async () => {
    const { w, att, input } = setup();
    const client = w.mem.client();
    const findFirst = client.ai_attachments.findFirst;
    let reads = 0;
    // Primera lectura dentro de la transacción; luego `linkTo` gana la carrera.
    client.ai_attachments.findFirst = async (args: unknown) => {
      const row = await findFirst(args);
      if (reads++ === 0) w.attachmentRow(att.id).linked_entity_type = 'expense';
      return row;
    };
    (w.attachments as unknown as { prisma: unknown }).prisma = { withoutScope: () => client };

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
      outcome: 'kept_linked',
      linked_entity_type: 'expense',
    });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
  });

  it('adjunto de otra tienda: no borra nada aunque el id exista', async () => {
    const { w, input } = setup();
    const attB = w.attachment(TENANT_B);

    await expect(
      w.attachments.deleteImportedAttachment({ ...input, attachmentId: attB.id }),
    ).resolves.toMatchObject({ outcome: 'not_found' });
    // Ni con la tienda de B y el run de A.
    await expect(
      w.attachments.deleteImportedAttachment({
        ...input,
        storeId: TENANT_B.store_id,
        organizationId: TENANT_B.organization_id,
        attachmentId: attB.id,
      }),
    ).resolves.toMatchObject({ outcome: 'not_found' });

    expect(w.attachmentRow(attB.id)).toBeDefined();
    expect(w.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
  });

  it('un run de la misma tienda que no nació de ese adjunto no lo borra', async () => {
    const { w, att, input } = setup();
    const other = w.run(TENANT_A, 'completed');

    await expect(
      w.attachments.deleteImportedAttachment({ ...input, runPublicId: other.public_id }),
    ).resolves.toMatchObject({ outcome: 'not_found' });
    expect(w.attachmentRow(att.id)).toBeDefined();
  });

  it('no lee el contexto de petición: con el contexto estático de B colgado borra el de A y B queda intacta', async () => {
    const { w, att, input } = setup();
    const attB = w.attachment(TENANT_B);
    RequestContextService.run(ctx(TENANT_B), () => undefined);

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({ outcome: 'deleted' });

    expect(w.attachmentRow(att.id)).toBeUndefined();
    expect(w.attachmentRow(attB.id)).toBeDefined();
    expect(w.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
  });

  it('S3 caído: la fila ya no existe y las claves quedan en import_sources.chat_attachment_s3_keys', async () => {
    const { w, att, source, input } = setup();
    w.s3.down = true;

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
      outcome: 'deleted',
      objects_pending: true,
    });
    expect(w.attachmentRow(att.id)).toBeUndefined();
    // Own retry counter of the keys: the first failed purge is attempt 1,
    // with its own time; the source's clock (`updated_at`) does not move.
    expect(w.sourceRow(source.id).chat_attachment_s3_keys).toEqual({
      keys: [att.s3_key, att.derived_text_key],
      attempts: 1,
      failed_at: NOW.toISOString(),
    });
    expect(w.sourceRow(source.id).delete_attempts).toBe(0);
    expect(w.sourceRow(source.id).updated_at).toEqual(NOW);
  });

  it('adjunto ligado solo por stored_file_id (sin linked_entity_type): se conserva como «los documentos de un registro»', async () => {
    const { w, att, input } = setup({ stored_file_id: 45 });

    await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
      outcome: 'kept_linked',
      linked_entity_type: 'stored_file',
    });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
  });

  it.each(['applying', 'cancelled', 'expired', 'ready'])(
    'un run en %s (no salió de applying) no borra el adjunto aunque se llame directo: not_eligible, no not_found',
    async (status) => {
      const { w, att, run, input } = setup();
      w.runRow(run.id).status = status;

      await expect(w.attachments.deleteImportedAttachment(input)).resolves.toMatchObject({
        outcome: 'not_eligible',
      });
      expect(w.attachmentRow(att.id)).toBeDefined();
      expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
    },
  );

  it('purgeImportedAttachmentObjects solo borra claves de los adjuntos de la tienda indicada y no da por purgadas las ajenas', async () => {
    const { w, att } = setup();
    const attB = w.attachment(TENANT_B);

    await expect(
      w.attachments.purgeImportedAttachmentObjects(
        { storeId: TENANT_A.store_id, organizationId: TENANT_A.organization_id },
        [attB.s3_key, 'imports/2/4/otro.xlsx', att.s3_key],
      ),
    ).resolves.toEqual({ complete: false, skipped: [attB.s3_key, 'imports/2/4/otro.xlsx'] });

    expect(w.s3.keys(att.s3_key)).toEqual([]);
    expect(w.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
  });

  it('purgeImportedAttachmentObjects avisa de un listado incompleto en vez de cortar en silencio', async () => {
    const { w, att } = setup();
    w.s3.put(att.s3_key, 12);
    const tenant = { storeId: TENANT_A.store_id, organizationId: TENANT_A.organization_id };

    await expect(w.attachments.purgeImportedAttachmentObjects(tenant, [att.s3_key])).resolves.toEqual({
      complete: false,
      skipped: [],
    });
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
    await expect(w.attachments.purgeImportedAttachmentObjects(tenant, [att.s3_key])).resolves.toEqual({
      complete: true,
      skipped: [],
    });
    expect(w.s3.keys(att.s3_key)).toEqual([]);
  });

  describe('GET vex/attachments/:handle/url', () => {
    it('un adjunto borrado responde 404 controlado, no 500', async () => {
      const { w, att, input } = setup();
      await w.attachments.deleteImportedAttachment(input);

      const call = RequestContextService.runIsolated(ctx(TENANT_A), () =>
        urlEndpoint(w.attachments).attachmentUrl(`att_${att.id}`),
      );
      await expect(call).rejects.toMatchObject({ status: 404, errorCode: 'SYS_NOT_FOUND_001' });
      await expect(call).rejects.toThrow('El documento adjunto no existe o ya no está disponible.');
    });

    it('un adjunto de otra tienda responde 404 y no firma nada', async () => {
      const { w } = setup();
      const attB = w.attachment(TENANT_B);
      w.s3.calls.length = 0;

      await expect(
        RequestContextService.runIsolated(ctx(TENANT_A), () =>
          urlEndpoint(w.attachments).attachmentUrl(`att_${attB.id}`),
        ),
      ).rejects.toMatchObject({ status: 404 });
      expect(w.s3.calls.filter((c) => c.startsWith('sign:'))).toEqual([]);
    });

    it('borrado entre la consulta y la firma: 404, no 500', async () => {
      const { w, att } = setup();
      const signedUrl = w.attachments.signedUrl.bind(w.attachments);
      jest.spyOn(w.attachments, 'signedUrl').mockImplementation(async (handle, ttl) => {
        w.mem.tables.ai_attachments = w.mem.tables.ai_attachments.filter((a) => a.id !== att.id);
        return signedUrl(handle, ttl);
      });

      await expect(
        RequestContextService.runIsolated(ctx(TENANT_A), () =>
          urlEndpoint(w.attachments).attachmentUrl(`att_${att.id}`),
        ),
      ).rejects.toMatchObject({ status: 404 });
    });
  });
});
