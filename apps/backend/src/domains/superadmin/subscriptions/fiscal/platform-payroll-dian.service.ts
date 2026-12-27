import { Injectable } from '@nestjs/common';

import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { S3Service } from '@common/services/s3.service';

import { OrgDianConfigService } from '../../../organization/invoicing/dian-config/dian-config.service';
import { buildDianCertificateS3Key } from '../../../store/invoicing/dian-config/certificates/certificate-s3-key.util';
import { ManualCertificateIssuerAdapter } from '../../../store/invoicing/dian-config/certificates/manual-certificate-issuer.adapter';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
import { PayrollTestSetService } from '../../../store/payroll/dian-test-set/payroll-test-set.service';
import type { PayrollTestSetSettings } from '../../../store/payroll/dian-test-set/payroll-test-set.types';
import { PlatformPayrollDianDto } from './dto/platform-payroll-dian.dto';

/**
 * Electronic payroll of Vendix itself, with its own NIT. It runs the same
 * services as an organization inside the platform's context, and never touches
 * the platform's invoicing configuration nor its settings.
 */
@Injectable()
export class PlatformPayrollDianService {
  constructor(
    private readonly platform_org: PlatformOrgService,
    private readonly org_config: OrgDianConfigService,
    private readonly dian_config: DianConfigService,
    private readonly test_set: PayrollTestSetService,
    private readonly certificates: ManualCertificateIssuerAdapter,
    private readonly s3: S3Service,
  ) {}

  /** The platform's payroll configurations (none or one). */
  list() {
    return this.asPlatform(async () => {
      const configs = await this.org_config.getConfigs();
      return configs.filter(
        (config: any) =>
          config.configuration_type === 'payroll' && config.store_id === null,
      );
    });
  }

  get(id: number) {
    return this.onConfig(id, (config) => Promise.resolve(config));
  }

  create(dto: PlatformPayrollDianDto) {
    return this.asPlatform(async (organization_id) => {
      const nit = await this.platformNit(organization_id);
      return this.org_config.create({
        ...dto,
        nit,
        name: 'Nómina electrónica',
        configuration_type: 'payroll',
        environment: 'test',
      });
    });
  }

  update(id: number, dto: PlatformPayrollDianDto) {
    return this.onConfig(id, () =>
      this.org_config.update(id, {
        software_id: dto.software_id,
        software_pin: dto.software_pin,
        test_set_id: dto.test_set_id,
      }),
    );
  }

  uploadCertificate(id: number, file: Express.Multer.File, password: string) {
    if (!file) throw new VendixHttpException(ErrorCodes.DIAN_CERT_001);
    if (!password) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CERT_002,
        'La contraseña del certificado es obligatoria',
      );
    }
    return this.onConfig(id, async (config) => {
      const validation = await this.certificates.validateCertificate({
        p12_buffer: file.buffer,
        password,
        expected_tax_id: config.nit,
        expected_dv: config.nit_dv,
      });
      if (!validation.valid) {
        const reason = validation.error ?? '';
        if (reason.includes('tax identifier')) {
          throw new VendixHttpException(ErrorCodes.DIAN_CERT_004);
        }
        if (reason.includes('expired')) {
          throw new VendixHttpException(ErrorCodes.DIAN_CERT_003);
        }
        if (reason.includes('password')) {
          throw new VendixHttpException(ErrorCodes.DIAN_CERT_002);
        }
        throw new VendixHttpException(ErrorCodes.DIAN_CERT_001, validation.error);
      }
      const s3_key = buildDianCertificateS3Key({
        organization_id: config.organization_id,
        store_id: null,
        dian_configuration_id: id,
      });
      await this.s3.uploadFile(file.buffer, s3_key, 'application/x-pkcs12');
      return this.org_config.updateCertificate(
        id,
        s3_key,
        password,
        validation.expires || null,
        validation,
      );
    });
  }

  promote(id: number) {
    return this.onConfig(id, () => this.dian_config.promoteToProduction(id));
  }

  getTestSet(id: number) {
    return this.onConfig(id, () => this.test_set.getView(id));
  }

  sendTestSet(id: number, settings: PayrollTestSetSettings) {
    return this.onConfig(id, () => this.test_set.requestSend(id, settings));
  }

  checkTestSet(id: number) {
    return this.onConfig(id, () => this.test_set.requestCheck(id));
  }

  confirmTestSet(id: number) {
    return this.onConfig(id, () => this.test_set.confirmPortalApproval(id));
  }

  reopenTestSet(id: number) {
    return this.onConfig(id, () => this.test_set.reopen(id));
  }

  /** Only a payroll row of the platform: any other id is a 404. */
  private onConfig<T>(id: number, fn: (config: any) => Promise<T>): Promise<T> {
    return this.asPlatform(async () => {
      await this.org_config.assertOrgOwnedConfig(id);
      const config: any = await this.org_config.getConfigById(id);
      if (config.configuration_type !== 'payroll') {
        throw new VendixHttpException(
          ErrorCodes.DIAN_CONFIG_001,
          'No existe esa configuración de nómina electrónica.',
        );
      }
      return fn(config);
    });
  }

  /** NIT the platform already invoices with; the identity check still rules. */
  private async platformNit(organization_id: number): Promise<string> {
    const configs: any[] = await this.org_config.getConfigs();
    const invoicing = configs.find(
      (config) =>
        config.organization_id === organization_id &&
        config.store_id === null &&
        config.configuration_type === 'invoicing',
    );
    return invoicing?.nit ?? '';
  }

  private async asPlatform<T>(
    fn: (organization_id: number) => Promise<T>,
  ): Promise<T> {
    const organization_id = await this.platform_org.getPlatformOrganizationId();
    if (!organization_id) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CONFIG_001,
        'La organización de la plataforma todavía no está configurada.',
      );
    }
    return RequestContextService.runIsolated(
      {
        organization_id,
        store_id: undefined,
        user_id: RequestContextService.getUserId(),
        is_super_admin: true,
        is_owner: false,
        roles: ['super_admin'],
        permissions: [],
        app_type: 'VENDIX_ADMIN',
      },
      () => fn(organization_id),
    );
  }
}
