import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  LEARNING_EFFECTS,
  LEARNING_INDUSTRIES,
  LEARNING_LAYOUTS,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  type LearningAdvance,
  type LearningEffect,
  type LearningIndustry,
  type LearningLayout,
  type LearningRole,
  type LearningRouteStatus,
  type LearningSlideKind,
} from '../../../../common/learning-routes/learning-routes.contract';

const ROLES = LEARNING_ROLES.map((role) => role.key);
const LAYOUTS = LEARNING_LAYOUTS.map((layout) => layout.key);
const EFFECTS = LEARNING_EFFECTS.map((effect) => effect.key);

export class LearningRouteQueryDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['draft', 'published'])
  status?: LearningRouteStatus;

  @IsOptional()
  @IsIn(LEARNING_INDUSTRIES)
  industry?: LearningIndustry;

  @IsOptional()
  @IsIn(ROLES)
  role?: LearningRole;
}

export class CreateLearningRouteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(LEARNING_LIMITS.title)
  title: string;
}

/** `content` se revisa a fondo en el servicio con `readLearningContent`. */
export class LearningSlideDto {
  @IsUUID()
  key: string;

  @IsIn(['text', 'video'])
  kind: LearningSlideKind;

  @IsString()
  @MaxLength(LEARNING_LIMITS.slide_title)
  title: string;

  @IsObject()
  content: Record<string, unknown>;

  @IsIn(LAYOUTS)
  layout: LearningLayout;

  @IsIn(EFFECTS)
  effect: LearningEffect;

  @IsIn(['auto', 'manual'])
  advance: LearningAdvance;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  image_key: string | null;

  @IsString()
  @MaxLength(LEARNING_LIMITS.image_alt)
  image_alt: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  video_id: number | null;

  @IsString()
  @MaxLength(LEARNING_LIMITS.script)
  script: string;

  @IsOptional()
  @IsUUID()
  copy_audio_from?: string;
}

export class SaveLearningRouteDto {
  @IsInt()
  @Min(1)
  revision: number;

  @IsString()
  @MaxLength(LEARNING_LIMITS.title)
  title: string;

  @IsString()
  @MaxLength(LEARNING_LIMITS.summary)
  summary: string;

  @IsString()
  @MaxLength(LEARNING_LIMITS.description)
  description: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  thumbnail_key: string | null;

  @IsArray()
  @ArrayUnique()
  @IsIn(LEARNING_INDUSTRIES, { each: true })
  industries: LearningIndustry[];

  @IsArray()
  @ArrayUnique()
  @IsIn(ROLES, { each: true })
  roles: LearningRole[];

  @IsArray()
  @ArrayMaxSize(LEARNING_LIMITS.slides)
  @ArrayUnique((slide: LearningSlideDto) => slide?.key)
  @ValidateNested({ each: true })
  @Type(() => LearningSlideDto)
  slides: LearningSlideDto[];

  @IsObject()
  exam: Record<string, unknown>;
}

export class LearningRouteRevisionDto {
  /** Revisión que la persona está viendo. */
  @IsInt()
  @Min(1)
  revision: number;
}

export class PublishLearningRouteDto extends LearningRouteRevisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(LEARNING_LIMITS.note)
  note?: string;
}
