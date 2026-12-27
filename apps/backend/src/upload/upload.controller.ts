import {
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
  Body,
  Get,
  Query,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { S3Service } from '@common/services/s3.service';
import { RemoteImageService } from '@common/services/remote-image.service';
import { RequestContextService } from '@common/context/request-context.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { ImageContext } from '@common/config/image-presets';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import {
  ApiTags,
  ApiOperation,
  ApiConsumes,
  ApiBody,
  ApiBearerAuth,
} from '@nestjs/swagger';
import {
  UploadFileDto,
  UploadEntityType,
  GetPresignedUrlDto,
  RemoteImagePreviewDto,
} from './dto';

@ApiTags('Upload')
@ApiBearerAuth()
@Controller('upload')
export class UploadController {
  private readonly logger = new Logger(UploadController.name);

  private readonly ENTITY_TO_CONTEXT: Record<UploadEntityType, ImageContext> = {
    products: ImageContext.PRODUCT,
    avatars: ImageContext.AVATAR,
    brands: ImageContext.LOGO,
    categories: ImageContext.CATEGORY,
    logos: ImageContext.LOGO,
    store_logos: ImageContext.STORE_LOGO,
    store_favicons: ImageContext.LOGO,
    marketing_ads: ImageContext.MARKETING_AD,
    receipts: ImageContext.RECEIPT,
    bank_account_logos: ImageContext.LOGO,
    lodging: ImageContext.PRODUCT,
    email_templates: ImageContext.MARKETING_AD,
  };

  constructor(
    private readonly s3Service: S3Service,
    private readonly remoteImageService: RemoteImageService,
    private readonly s3PathHelper: S3PathHelper,
    private readonly prisma: GlobalPrismaService,
  ) {}

  @Post('remote-image-preview')
  @ApiOperation({
    summary: 'Download a public image URL for client-side preview and cropping',
  })
  async getRemoteImagePreview(@Body() body: RemoteImagePreviewDto) {
    return this.remoteImageService.fetchPreview(body.url);
  }

  @Post('image-preview')
  @ApiOperation({
    summary:
      'Convertir una foto que el navegador no puede leer, para recortarla antes de subirla',
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }),
  )
  async getImagePreview(@UploadedFile() file?: Express.Multer.File) {
    if (!file?.buffer) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FILE_001);
    }
    const image = await this.s3Service.convertForPreview(file.buffer);
    return {
      dataUrl: `data:image/webp;base64,${image.toString('base64')}`,
      fileName: `${file.originalname.replace(/\.[^.]+$/, '')}.webp`,
      contentType: 'image/webp',
      byteLength: image.length,
    };
  }

  @Post()
  @ApiOperation({ summary: 'Upload a file to S3 with structured path' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
        entityType: {
          type: 'string',
          enum: Object.values(UploadEntityType),
          description: 'Entity type for path organization',
        },
        entityId: {
          type: 'string',
          description: 'Optional entity ID for the path',
        },
        isMainImage: {
          type: 'boolean',
          description: 'If true, generates a 200px thumbnail',
          default: false,
        },
      },
    },
  })
  @UseInterceptors(FileInterceptor('file'))
  async uploadFile(@UploadedFile() file: any, @Body() body: UploadFileDto) {
    const { entityType, entityId, isMainImage } = body;
    const context = RequestContextService.getContext();
    const orgId = context?.organization_id;

    if (!file?.buffer) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FILE_001);
    }

    if (!orgId) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_CONTEXT_001);
    }

    // Obtener organización con slug
    const org = await this.prisma.organizations.findUnique({
      where: { id: orgId },
      select: { id: true, slug: true },
    });

    if (!org) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_ORG_001);
    }

    // Resolve the target store for store-scoped uploads. When the client sends
    // an explicit `storeId` (e.g. org-admin editing another store), use it as
    // the destination INSTEAD of the session store. Otherwise fall back to the
    // RequestContext store.
    const storeId = body.storeId ?? context?.store_id;
    // Ownership of an explicit `storeId` is validated lazily (only when used by
    // a store-scoped case) to avoid an extra query for org-scoped uploads.
    const isExplicitStore = body.storeId !== undefined;

    // Construir path según el tipo de entidad
    let path: string;

    switch (entityType) {
      case UploadEntityType.PRODUCTS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildProductPath(org, store);
        break;
      }
      case UploadEntityType.CATEGORIES: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildCategoryPath(org, store);
        break;
      }
      case UploadEntityType.STORE_LOGOS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildStoreLogoPath(org, store);
        break;
      }
      case UploadEntityType.STORE_FAVICONS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildFaviconPath(org, store);
        break;
      }
      case UploadEntityType.MARKETING_ADS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildMarketingAnunciosPath(org, store);
        break;
      }
      case UploadEntityType.AVATARS: {
        const userId = context?.user_id;
        if (!userId) throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
        path = this.s3PathHelper.buildAvatarPath(org, userId);
        break;
      }
      case UploadEntityType.RECEIPTS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildReceiptPath(org, store);
        break;
      }
      case UploadEntityType.BANK_ACCOUNT_LOGOS: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildBankAccountLogoPath(org, store);
        break;
      }
      case UploadEntityType.LODGING: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildLodgingPath(org, store);
        break;
      }
      case UploadEntityType.EMAIL_TEMPLATES: {
        if (!storeId)
          throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_CONTEXT_001);
        const store = await this.resolveStore(storeId, org.id, isExplicitStore);
        path = this.s3PathHelper.buildEmailTemplatesPath(org, store);
        break;
      }
      case UploadEntityType.BRANDS:
      case UploadEntityType.LOGOS:
        path = this.s3PathHelper.buildOrgEntityPath(org, entityType);
        break;
      default:
        throw new VendixHttpException(ErrorCodes.UPLOAD_TYPE_001, undefined, {
          entityType,
        });
    }

    if (entityId) {
      path += `/${entityId}`;
    }

    const fileName = `${Date.now()}-${file.originalname.replace(/\s+/g, '_')}`;
    const key = `${path}/${fileName}`;

    // Always generate thumbnails for listings-heavy entities, or if explicitly requested
    const isMain =
      isMainImage === 'true' ||
      [
        UploadEntityType.AVATARS,
        UploadEntityType.BRANDS,
        UploadEntityType.CATEGORIES,
        UploadEntityType.STORE_LOGOS,
        UploadEntityType.STORE_FAVICONS,
        UploadEntityType.BANK_ACCOUNT_LOGOS,
      ].includes(entityType);

    try {
      // QUI-1131: email images keep a format Outlook shows (never WebP).
      if (
        file.mimetype.startsWith('image/') &&
        entityType === UploadEntityType.EMAIL_TEMPLATES
      ) {
        const { key: uploadedKey } = await this.s3Service.uploadEmailImage(
          file.buffer,
          key,
        );
        const url = await this.s3Service.signUrl(uploadedKey);
        return { key: uploadedKey, thumbKey: undefined, url, thumbUrl: url };
      }

      if (file.mimetype.startsWith('image/')) {
        const context =
          this.ENTITY_TO_CONTEXT[entityType] ?? ImageContext.DEFAULT;
        const { key: uploadedKey, thumbKey } = await this.s3Service.uploadImage(
          file.buffer,
          key,
          // Se sube antes de guardar el formulario: si nadie la guarda, se limpia.
          { generateThumbnail: isMain, context, unsaved: true },
        );

        return {
          key: uploadedKey,
          thumbKey,
          url: await this.s3Service.signUrl(uploadedKey),
          thumbUrl: await this.s3Service.signUrl(thumbKey, true),
        };
      }

      const uploadedKey = await this.s3Service.uploadFile(
        file.buffer,
        key,
        file.mimetype,
      );

      return {
        key: uploadedKey,
        url: await this.s3Service.signUrl(uploadedKey),
      };
    } catch (error) {
      this.logger.error(
        `Upload failed for entityType=${entityType}`,
        error instanceof Error ? error.stack : String(error),
      );
      if (error instanceof VendixHttpException) throw error;
      throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001, undefined, {
        entityType,
      });
    }
  }

  @Get('presigned-url')
  @ApiOperation({ summary: 'Get a temporary URL for a file' })
  async getUrl(@Query() query: GetPresignedUrlDto) {
    const key = query.key;

    const context = RequestContextService.getContext();
    const orgId = context?.organization_id;

    if (!orgId) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_CONTEXT_001);
    }

    const org = await this.prisma.organizations.findUnique({
      where: { id: orgId },
      select: { id: true, slug: true },
    });

    if (!org) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_ORG_001);
    }

    // Validate key does not contain path traversal sequences before normalization
    if (key.includes('..')) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FORBIDDEN_001);
    }

    const expectedOrgPrefix = this.s3PathHelper.buildOrgPath(org);

    // Normalize key to resolve path segments before checking prefix
    const normalizedKey = key
      .split('/')
      .filter((s) => s && s !== '.')
      .join('/');
    if (!normalizedKey.startsWith(expectedOrgPrefix)) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FORBIDDEN_001);
    }

    const url = await this.s3Service.getPresignedUrl(normalizedKey);
    return { url };
  }

  /**
   * Resolves the destination store for store-scoped uploads.
   *
   * Loads the store with its `organization_id`. When the store id was provided
   * explicitly by the client (`isExplicitStore`), it ENFORCES multi-tenant
   * ownership: the store must belong to the request's organization, otherwise
   * a `UPLOAD_FORBIDDEN_001` (403) is thrown. This prevents an org-admin from
   * uploading into the S3 path of a store belonging to another organization.
   *
   * When the store comes from the RequestContext (not explicit), ownership is
   * already guaranteed by the tenant context bridge, so the check is skipped.
   */
  private async resolveStore(
    storeId: number,
    organizationId: number,
    isExplicitStore: boolean,
  ): Promise<{ id: number; slug: string }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, slug: true, organization_id: true },
    });

    if (!store) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_STORE_001);
    }

    if (isExplicitStore && store.organization_id !== organizationId) {
      this.logger.warn(
        `Upload ownership violation: store ${storeId} (org ${store.organization_id}) requested by org ${organizationId}`,
      );
      throw new VendixHttpException(ErrorCodes.UPLOAD_FORBIDDEN_001);
    }

    return { id: store.id, slug: store.slug };
  }
}
