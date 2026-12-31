import { IsBoolean, IsOptional } from 'class-validator';
import { JSONSchema } from 'class-validator-jsonschema';

export class BufferDto {
  @IsOptional()
  @IsBoolean()
  @JSONSchema({
    description:
      'Labels the TikTok video as AI generated. On unless set to false.',
  })
  made_with_ai?: boolean;
}
