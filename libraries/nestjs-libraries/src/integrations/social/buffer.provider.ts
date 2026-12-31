import {
  AuthTokenDetails,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import {
  BadBody,
  Disconnect,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { BufferDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buffer.dto';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import { timer } from '@gitroom/helpers/utils/timer';

type Details = { apiKey: string; handle: string };
type BufferChannel = {
  id: string;
  name: string;
  displayName: string | null;
  externalLink: string | null;
  avatar: string;
  service: string;
  isDisconnected: boolean;
};

const API = 'https://api.buffer.com';
const UPLOADS = 'https://uploads.buffer.com/uploads/url';

const handleOf = (value: string) =>
  (value || '').trim().replace(/^@/, '').toLowerCase();

// One channel is one TikTok account connected in Buffer. Postiz keeps the
// schedule and hands the video over at the publish time; Buffer publishes it
// to TikTok with its own approved app, without a draft in the TikTok inbox.
@Rules(
  'Buffer publishes to a TikTok account connected in Buffer. A post must have exactly one MP4 video, and TikTok allows at most 5 hashtags in the caption. made_with_ai labels the video as AI generated and is on unless set to false.'
)
export class BufferProvider extends SocialAbstract implements SocialProvider {
  identifier = 'buffer';
  name = 'TikTok (Buffer)';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  dto = BufferDto;

  maxLength() {
    return 2200;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (status === 401 || body.includes('"UNAUTHORIZED"')) {
      return {
        type: 'refresh-token',
        value: 'Buffer refused the API key, please reconnect the channel',
      };
    }

    if (status >= 500) {
      return { type: 'retry', value: 'Buffer had an error' };
    }

    return undefined;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if (firstItems?.length !== 1 || !hasExtension(firstItems[0]?.path, 'mp4')) {
      return 'You need exactly one MP4 video';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'Buffer API key',
        validation: `/^\\S{10,4096}$/`,
        type: 'password' as const,
      },
      {
        key: 'handle',
        label: 'TikTok handle connected in Buffer',
        validation: `/^@?[A-Za-z0-9._]{2,24}$/`,
        type: 'text' as const,
      },
    ];
  }

  async refreshToken(): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    return { url: state, codeVerifier: makeSecureId(10), state };
  }

  private details(integration: Integration): Details {
    return JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
  }

  // Buffer answers most errors with status 200 and an `errors` array.
  private async query<T>(
    apiKey: string,
    query: string,
    variables: object = {},
    once = false
  ): Promise<T> {
    const body = JSON.stringify({ query, variables });
    const options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body,
    };
    const { data, errors } = await (
      once ? await this.fetchOnce(options) : await this.fetch(API, options)
    ).json();

    if (errors?.length || !data) {
      const json = JSON.stringify({ errors });
      const handleError = this.handleErrors(json, 200);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken('buffer', json, body, handleError.value);
      }
      throw new BadBody(
        'buffer',
        json,
        body,
        errors?.[0]?.message || 'Buffer sent an empty answer'
      );
    }

    return data;
  }

  // this.fetch retries a 429 and a 5xx, but a createPost that failed may still
  // have gone through and must never run twice.
  private async fetchOnce(options: RequestInit): Promise<Response> {
    setHeartbeatDetails(`fetch ${API}`);
    const response = await fetch(API, {
      ...options,
      dispatcher: getSsrfSafeDispatcher(),
    } as any);
    if (response.ok) {
      return response;
    }

    const json = await response.text().catch(() => '{}');
    const handleError = this.handleErrors(json, response.status);
    if (handleError?.type === 'refresh-token') {
      throw new RefreshToken('buffer', json, options.body!, handleError.value);
    }
    throw new BadBody(
      'buffer',
      json,
      options.body!,
      response.status === 429
        ? 'Buffer rate limit reached, the post was not published'
        : 'Buffer had an error, check Buffer before posting again to avoid a duplicate'
    );
  }

  private async tiktokChannels(apiKey: string): Promise<BufferChannel[]> {
    const { account } = await this.query<{
      account: { organizations: { id: string }[] };
    }>(apiKey, `query { account { organizations { id } } }`);

    const channels: BufferChannel[] = [];
    for (const { id } of account.organizations) {
      const data = await this.query<{ channels: BufferChannel[] }>(
        apiKey,
        `query Channels($input: ChannelsInput!) {
          channels(input: $input) { id name displayName externalLink avatar service isDisconnected }
        }`,
        { input: { organizationId: id } }
      );
      channels.push(...data.channels);
    }

    return channels.filter((p) => p.service === 'tiktok');
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    let details: Details;
    try {
      details = JSON.parse(Buffer.from(params.code, 'base64').toString());
    } catch {
      return 'Invalid details';
    }

    let channels: BufferChannel[];
    try {
      channels = await this.tiktokChannels(details.apiKey);
    } catch (err) {
      return err instanceof RefreshToken
        ? 'Buffer refused this API key'
        : 'Could not read the channels from Buffer';
    }

    const channel = channels.find(
      (p) =>
        handleOf(p.name) === handleOf(details.handle) ||
        handleOf(p.externalLink?.split('/@')[1] || '') ===
          handleOf(details.handle)
    );
    if (!channel) {
      return channels.length
        ? `Buffer has no TikTok account with this handle, it has: ${channels
            .map((p) => p.name)
            .join(', ')}`
        : 'No TikTok account is connected in Buffer';
    }
    if (channel.isDisconnected) {
      return 'Buffer lost its connection to this TikTok account, reconnect it in Buffer first';
    }

    return {
      // Stored but unused: the API key is read from customInstanceDetails.
      refreshToken: '',
      accessToken: 'buffer',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      id: channel.id,
      name: channel.displayName || channel.name,
      picture: channel.avatar || '',
      username: handleOf(details.handle),
    };
  }

  // Buffer downloads the video from its public URL and gives back an asset id.
  private async uploadVideo(
    apiKey: string,
    organizationId: string,
    url: string
  ): Promise<string> {
    // not this.fetch: a video that is still downloading answers 202
    const asset = await this.runStreamedUpload(async () => {
      setHeartbeatDetails(`fetch ${UPLOADS}`);
      const response = await fetch(UPLOADS, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          Prefer: 'wait=60',
        },
        body: JSON.stringify({
          url,
          metadata: {
            filename: new URL(url).pathname.split('/').pop(),
            organizationId,
          },
        }),
        dispatcher: getSsrfSafeDispatcher(),
      } as any);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (
          !this.handleErrors(JSON.stringify(data), response.status) &&
          response.status !== 429
        ) {
          throw new BadBody(
            'buffer',
            JSON.stringify(data),
            '{}',
            data?.error || 'Buffer could not read the video'
          );
        }
        throw { response: { status: response.status, data } };
      }
      return data as { id: string; status: string };
    }, 'buffer');

    let status = asset.status;
    // ~5 minutes on top of the minute the upload call already waited
    for (let check = 0; status === 'processing' && check < 30; check++) {
      await timer(10000);
      const { assets } = await this.query<{
        assets: { edges: { node: { id: string; status: string } }[] };
      }>(
        apiKey,
        `query Assets($input: AssetsInput!) {
          assets(input: $input) { edges { node { id status } } }
        }`,
        { input: { organizationId, ids: [asset.id] } }
      );
      status =
        assets.edges.find((p) => p.node.id === asset.id)?.node.status || status;
    }

    if (status !== 'ready') {
      throw new BadBody(
        'buffer',
        JSON.stringify({ id: asset.id, status }),
        '{}',
        'Buffer could not process the video, so it was not published'
      );
    }

    return asset.id;
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<BufferDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { apiKey } = this.details(integration);
    const [firstPost] = postDetails;
    const video = firstPost.media?.[0];
    if (!video || !hasExtension(video.path, 'mp4')) {
      throw new BadBody('buffer', '{}', '{}', 'You need exactly one MP4 video');
    }

    const { channel } = await this.query<{
      channel: { organizationId: string };
    }>(
      apiKey,
      `query Channel($input: ChannelInput!) {
        channel(input: $input) { organizationId }
      }`,
      { input: { id } }
    );

    const assetId = await this.uploadVideo(
      apiKey,
      channel.organizationId,
      video.path
    );

    let created: { post?: { id: string }; message?: string };
    try {
      ({ createPost: created } = await this.query<{
        createPost: { post?: { id: string }; message?: string };
      }>(
        apiKey,
        `mutation CreatePost($input: CreatePostInput!) {
          createPost(input: $input) {
            ... on PostActionSuccess { post { id } }
            ... on MutationError { message }
          }
        }`,
        {
          input: {
            channelId: id,
            text: firstPost.message || '',
            schedulingType: 'automatic',
            mode: 'shareNow',
            needsApproval: false,
            assets: [
              {
                video: {
                  id: assetId,
                  ...(video.thumbnailTimestamp != null
                    ? { metadata: { thumbnailOffset: video.thumbnailTimestamp } }
                    : {}),
                },
              },
            ],
            metadata: {
              tiktok: { isAiGenerated: this.madeWithAi(firstPost.settings) },
            },
          },
        },
        true
      ));
    } catch (err) {
      if (
        err instanceof BadBody ||
        err instanceof RefreshToken ||
        err instanceof Disconnect
      ) {
        throw err;
      }
      // The connection dropped: Buffer may have the post, so don't let the
      // workflow run the publish again.
      throw new BadBody(
        'buffer',
        JSON.stringify({ error: String(err) }),
        '{}',
        'Lost the connection to Buffer, check Buffer before posting again to avoid a duplicate'
      );
    }

    if (!created?.post?.id) {
      throw new BadBody(
        'buffer',
        JSON.stringify(created || {}),
        '{}',
        created?.message || 'Buffer did not accept the post'
      );
    }

    return [
      {
        id: firstPost.id,
        postId: '',
        releaseURL: '',
        status: 'pending',
        pendingData: { bufferPostId: created.post.id },
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: { bufferPostId: string; linkChecks?: number },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const { apiKey } = this.details(integration);

    let post: {
      status: string;
      externalLink: string | null;
      error: { message: string } | null;
    };
    try {
      ({ post } = await this.query<{ post: typeof post }>(
        apiKey,
        `query Post($input: PostInput!) {
          post(input: $input) { status externalLink error { message } }
        }`,
        { input: { id: pendingData.bufferPostId } }
      ));
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }

      // The post may already be live, so a failed check keeps polling.
      return { status: 'pending', pendingData };
    }

    if (post?.status === 'sent') {
      // The TikTok link can follow a little later; give it ~2 minutes.
      const linkChecks = (pendingData.linkChecks || 0) + 1;
      if (!post.externalLink && linkChecks <= 6) {
        return { status: 'pending', pendingData: { ...pendingData, linkChecks } };
      }
      const [, videoId] = post.externalLink?.match(/\/video\/(\d+)/) || [];
      return {
        status: 'completed',
        releaseURL:
          post.externalLink || `https://www.tiktok.com/@${integration.profile}`,
        postId: videoId || pendingData.bufferPostId,
      };
    }

    if (post?.status === 'error') {
      throw new BadBody(
        'buffer',
        JSON.stringify(post),
        '{}',
        post.error?.message || 'Buffer could not publish the post to TikTok'
      );
    }

    return { status: 'pending', pendingData };
  }

  // Only the workflows older than postPending call this.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<BufferDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    const started = Date.now();
    // stay below the 10-minute activity timeout, a retried activity would
    // publish the post again
    while (Date.now() - started < 3 * 60 * 1000) {
      const check = await this.checkPostStatus(
        accessToken,
        response.pendingData,
        integration
      );
      if (check.status === 'completed') {
        return [
          {
            id: response.id,
            releaseURL: check.releaseURL,
            postId: check.postId,
            status: 'success',
          },
        ];
      }
      await timer(20000);
    }

    throw new BadBody(
      'buffer',
      JSON.stringify(response.pendingData),
      '{}',
      'Buffer did not confirm the post, check Buffer before posting again to avoid a duplicate'
    );
  }
}
