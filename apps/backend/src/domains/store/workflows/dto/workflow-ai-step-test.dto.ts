import {
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Body of `POST store/workflows/definitions/:id/ai-step-test`. */
export class WorkflowAiStepTestDto {
  @IsString() @MinLength(1) @MaxLength(80)
  stage_key!: string;

  /**
   * Sample values of the step's inputs. Required for an `ai` stage (checked
   * by the service); a «Responder con IA» stage uses `message` instead.
   */
  @IsOptional() @IsObject()
  data?: Record<string, unknown>;

  /** QUI-1215: sample customer message for a «Responder con IA» stage. */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(2000)
  message?: string;

  /**
   * QUI-1215: `true` = one real (metered) call of the AI; otherwise only the
   * preview of what the AI would receive, without spending tokens.
   */
  @IsOptional() @IsBoolean()
  run_model?: boolean;
}
