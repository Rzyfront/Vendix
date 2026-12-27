import { RequestContextService } from '../../../../common/context/request-context.service';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
import { OrgDianConfigService } from './dian-config.service';

/**
 * QUI-1451 · Como dueño, quiero subir el certificado una sola vez y que sirva
 * para factura, documento soporte y nómina. NIT y archivos inventados.
 */
const NIT = '900123456';
const FUTURE = new Date('2099-01-01T00:00:00Z');
const PAST = new Date('2020-01-01T00:00:00Z');

const config = (over: Record<string, unknown> = {}) => ({
  id: 1,
  organization_id: 10,
  store_id: null,
  accounting_entity_id: 77,
  configuration_type: 'invoicing',
  nit: NIT,
  nit_dv: null,
  certificate_s3_key: 'cert/1.p12',
  certificate_expiry: FUTURE,
  certificate_fingerprint: 'vieja',
  certificate_kms_key_id: null,
  ...over,
});

describe('OrgDianConfigService · un certificado para los tres documentos', () => {
  const upload = async (target: any, siblings: any[]) => {
    const update = jest.fn(({ where, data }: any) => ({ ...target, id: where.id, ...data }));
    const findMany = jest.fn().mockResolvedValue(siblings);
    const client = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(target),
        findMany,
        update,
      },
      $transaction: jest.fn(async (operations: any[]) => Promise.all(operations)),
    };
    const service = new OrgDianConfigService(
      { withoutScope: () => client } as any,
      { encrypt: () => 'nueva-cifrada' } as any,
      {} as any,
    );
    await RequestContextService.run({ organization_id: 10 } as any, () =>
      service.updateCertificate(target.id, 'cert/1.p12', 'clave', FUTURE, {
        tax_id: NIT,
        fingerprint: 'nueva',
      } as any),
    );
    return { update, findMany, client };
  };

  it('lo pone en la que no tiene, en la vencida y en la que usaba el anterior', async () => {
    const { update, findMany, client } = await upload(config(), [
      config({ id: 2, certificate_s3_key: null, certificate_fingerprint: null }),
      config({ id: 3, certificate_s3_key: 'cert/3.p12', certificate_fingerprint: 'otra', certificate_expiry: PAST }),
      config({ id: 4 }),
    ]);

    expect(update.mock.calls.map(([call]) => call.where.id)).toEqual([1, 2, 3, 4]);
    for (const [call] of update.mock.calls) {
      expect(call.data).toMatchObject({
        certificate_s3_key: 'cert/1.p12',
        certificate_password_encrypted: 'nueva-cifrada',
        certificate_fingerprint: 'nueva',
      });
    }
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      organization_id: 10,
      store_id: null,
      accounting_entity_id: 77,
    });
  });

  it('no pisa un certificado distinto y vigente ni el de otro NIT', async () => {
    const { update } = await upload(config(), [
      config({ id: 5, certificate_s3_key: 'cert/5.p12', certificate_fingerprint: 'propia' }),
      config({ id: 6, nit: '901999888', certificate_s3_key: null }),
    ]);
    expect(update.mock.calls.map(([call]) => call.where.id)).toEqual([1]);
  });

  it('la configuración de una tienda no reparte nada', async () => {
    const { update, findMany } = await upload(config({ store_id: 11 }), []);
    expect(findMany).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe('DianConfigService · el certificado que tramita Vendix también sirve para los tres', () => {
  const upload = async (target: any, siblings: any[]) => {
    const update = jest.fn(({ where, data }: any) => ({ ...target, id: where.id, ...data }));
    const client = {
      dian_configurations: {
        findUnique: jest.fn().mockResolvedValue(target),
        findMany: jest.fn().mockResolvedValue(siblings),
        update,
      },
      $transaction: jest.fn(async (operations: any[]) => Promise.all(operations)),
    };
    const service = new DianConfigService(
      { withoutScope: () => client } as any,
      { encrypt: () => 'nueva-cifrada' } as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
    await service.uploadIssuedCertificate({
      config_id: target.id,
      s3_key: 'cert/1.p12',
      password: 'clave',
      expiry: FUTURE,
      certificate_info: { tax_id: NIT, fingerprint: 'nueva' } as any,
    });
    return { update, client };
  };

  it('lo copia a los documentos que no tienen y respeta el que tiene otro vigente', async () => {
    const { update, client } = await upload(config({ certificate_s3_key: null }), [
      config({ id: 2, certificate_s3_key: null, certificate_fingerprint: null }),
      config({ id: 5, certificate_s3_key: 'cert/5.p12', certificate_fingerprint: 'propia' }),
    ]);

    expect(update.mock.calls.map(([call]) => call.where.id)).toEqual([1, 2]);
    expect(update.mock.calls[0][0].data.certificate_provisioning_status).toBe('issued');
    expect(update.mock.calls[1][0].data).toMatchObject({
      certificate_s3_key: 'cert/1.p12',
      certificate_password_encrypted: 'nueva-cifrada',
      inherited_from_dian_configuration_id: 1,
    });
    expect(update.mock.calls[1][0].data).not.toHaveProperty('certificate_provisioning_status');
    expect(client.$transaction).toHaveBeenCalledTimes(1);
  });

  it('en una configuración de tienda solo cambia esa', async () => {
    const { update, client } = await upload(config({ store_id: 11 }), []);
    expect(client.dian_configurations.findMany).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
