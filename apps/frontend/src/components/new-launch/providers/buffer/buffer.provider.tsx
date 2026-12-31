'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { BufferDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buffer.dto';
import { Checkbox } from '@gitroom/react/form/checkbox';

const SettingsComponent = () => {
  const t = useT();
  const { register } = useSettings();

  return (
    <Checkbox
      label={t('label_made_with_ai', 'Made with AI')}
      {...register('made_with_ai', {
        value: true,
      })}
    />
  );
};

export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: SettingsComponent,
  CustomPreviewComponent: undefined,
  dto: BufferDto,
  maximumCharacters: 2200,
});
