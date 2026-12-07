import {
  ChannelType, escapeMarkdown, MessageFlags, SlashCommandBuilder,
  ActionRowBuilder, PermissionFlagsBits, StringSelectMenuBuilder,
} from 'discord.js';
import type { ChatInputCommandInteraction, Client, StringSelectMenuInteraction, VoiceChannel } from 'discord.js';
import type { discordConfig } from './config.js';
import type { Jellyfin, Track } from './jellyfin.js';
import { PlaybackSession } from './playback.js';

const play = new SlashCommandBuilder()
  .setName('play')
  .setDescription('搜索 Jellyfin 曲库并点歌')
  .addStringOption((option) => option.setName('query').setDescription('歌曲名称').setRequired(true).setMaxLength(150));

const controls = {
  queue: '查看播放队列',
  nowplaying: '查看当前播放',
  pause: '暂停播放',
  resume: '继续播放',
  skip: '跳到下一首',
  stop: '清空队列并离开语音频道',
};

const randomActions = {
  add: '随机选一首加入队尾',
  next: '跳过当前歌曲，下一首播放随机歌曲',
  on: '开启连续随机，队列播完后自动补歌',
  off: '关闭连续随机，继续播完当前歌曲和队列',
};

const random = new SlashCommandBuilder().setName('random').setDescription('从 Jellyfin 音乐库随机选歌');
for (const [name, description] of Object.entries(randomActions)) {
  random.addSubcommand((subcommand) => subcommand.setName(name).setDescription(description));
}
random.addSubcommand((subcommand) => subcommand.setName('help').setDescription('查看随机播放用法'));

export const commands = [
  play.toJSON(),
  random.toJSON(),
  new SlashCommandBuilder().setName('help').setDescription('查看音乐 Bot 的命令和用法').toJSON(),
  ...Object.entries(controls).map(([name, description]) =>
    new SlashCommandBuilder().setName(name).setDescription(description).toJSON()),
];

type MusicInteraction = ChatInputCommandInteraction | StringSelectMenuInteraction;
const selectionPrefix = 'music:';
const truncate = (value: string, max: number) => value.length > max
  ? value.slice(0, max - 2).replace(/[\uD800-\uDBFF]$/u, '') + '…'
  : value;
const plain = (text: string) => text.replace(/\s+/gu, ' ').trim();
const label = (text: string, max: number) => truncate(plain(text), max);
const trackText = (track: Track) => escapeMarkdown(label([track.title, track.artist, track.album]
  .filter(Boolean).join(' · '), 100));
const privateReply = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };

export function installMusicHandlers(
  client: Client,
  config: ReturnType<typeof discordConfig>,
  jellyfin: Jellyfin,
) {
  let session: PlaybackSession | undefined;
  let shuttingDown = false;
  const pending = new Map<string, {
    customId: string;
    channelId: string;
    tracks: Track[];
    expiry: ReturnType<typeof setTimeout>;
  }>();

  function forgetSelection(userId: string) {
    clearTimeout(pending.get(userId)?.expiry);
    pending.delete(userId);
  }

  function getVoiceChannel(interaction: MusicInteraction): VoiceChannel | string {
    if (!interaction.inCachedGuild() || interaction.guildId !== config.guildId
      || !interaction.member.roles.cache.has(config.roleId)) return '你没有使用音乐 Bot 的权限。';

    const channel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
    if (channel?.type !== ChannelType.GuildVoice) return '请先加入一个普通语音频道。';
    const startsPlayback = interaction.isStringSelectMenu() || (interaction.isChatInputCommand()
      && (interaction.commandName === 'play'
        || (interaction.commandName === 'random' && interaction.options.getSubcommand() !== 'off')));
    if (session && session.channelId !== channel.id && (session.busy || !startsPlayback)) {
      return '请在 Bot 当前所在的语音频道内操作。';
    }
    return channel;
  }

  function notifier(interaction: MusicInteraction) {
    const textChannel = interaction.channel;
    return (message: string, track?: Track) => {
      if (textChannel?.isSendable()) {
        const content = track ? `${message} · ${trackText(track)}` : message;
        void textChannel.send({ content, allowedMentions: { parse: [] } })
          .catch(() => console.warn('Could not send playback status to the Discord text channel.'));
      }
    };
  }

  function sessionFor(channel: VoiceChannel, notify: ReturnType<typeof notifier>) {
    if (!channel.speakable || (session?.channelId !== channel.id && !channel.joinable)) {
      const bot = channel.guild.members.me;
      const permissions = bot?.permissionsIn(channel);
      const required = [
        [PermissionFlagsBits.ViewChannel, '查看频道'],
        [PermissionFlagsBits.Connect, '连接'],
        [PermissionFlagsBits.Speak, '发言'],
      ] as const;
      const missing = permissions
        ? required.filter(([flag]) => !permissions.has(flag)).map(([, name]) => name)
        : [];
      if (missing.length) return `Bot 在当前语音频道缺少权限：${missing.join('、')}。`;
      if (bot?.isCommunicationDisabled()) return 'Bot 在服务器中受到发言限制。';
      if (channel.full && !channel.joinable) return '当前语音频道人数已满，请腾出一个位置给 Bot。';
      return '目前无法确认 Bot 在该语音频道的权限。';
    }
    if (session?.channelId !== channel.id) {
      session?.close();
      session = new PlaybackSession(channel, jellyfin, notify, () => { session = undefined; });
    }
    return session;
  }

  async function handleRandom(interaction: ChatInputCommandInteraction, channel: VoiceChannel) {
    const action = interaction.options.getSubcommand();
    if (action === 'off') {
      const content = session?.disableRandom() ? '已关闭连续随机，当前歌曲和队列会继续播放。' : '连续随机未开启。';
      await interaction.reply({ ...privateReply, content });
      return;
    }

    const notify = notifier(interaction);
    if (action === 'on') {
      const target = sessionFor(channel, notify);
      const content = typeof target === 'string' ? target : target.enableRandom(notify)
        ? '已开启连续随机，队列播完后自动补歌。'
        : '连续随机已开启。';
      await interaction.reply({ ...privateReply, content });
      return;
    }

    const previous = session?.channelId === channel.id ? session : undefined;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const track = await jellyfin.randomTrack(previous?.snapshot.lastTrackId);
    if (shuttingDown) return;
    const currentChannel = getVoiceChannel(interaction);
    if (typeof currentChannel === 'string') {
      await interaction.editReply(currentChannel);
      return;
    }
    if (currentChannel.id !== channel.id || (previous && previous !== session)) {
      await interaction.editReply('语音频道或播放会话已变更，请重新执行指令。');
      return;
    }
    if (!track) {
      await interaction.editReply('音乐库里没有可随机播放的歌曲。');
      return;
    }
    const target = sessionFor(currentChannel, notify);
    if (typeof target === 'string') {
      await interaction.editReply(target);
      return;
    }
    target.enqueue({ track, notify }, action === 'next');
    const result = action === 'next' ? '下一首随机歌曲' : '已加入随机歌曲';
    await interaction.editReply({ content: `${result} · ${trackText(track)}`, allowedMentions: { parse: [] } });
  }

  async function handle(interaction: MusicInteraction) {
    if (interaction.isChatInputCommand() && interaction.commandName === 'help' && interaction.guildId === config.guildId) {
      await interaction.reply({
        ...privateReply,
        content: [
          '**Jelly Jukebox 用法**',
          `拥有 <@&${config.roleId}> 的成员可以加入普通语音频道，然后用 \`/play\` 搜歌并从结果中选一首加入队列。`,
          '播放期间，请在 Bot 所在的语音频道内点歌和操作。',
          '',
          `\`/play query:歌名\` · ${play.description}`,
          ...Object.entries(controls).map(([name, description]) => `\`/${name}\` · ${description}`),
          '',
          '随机播放用法请查看 `/random help`。',
        ].join('\n'),
      });
      return;
    }
    if (interaction.isChatInputCommand() && interaction.commandName === 'random'
      && interaction.options.getSubcommand() === 'help' && interaction.guildId === config.guildId) {
      await interaction.reply({
        ...privateReply,
        content: [
          '**随机播放用法**',
          ...Object.entries(randomActions).map(([name, description]) => `\`/random ${name}\` · ${description}`),
          '',
          '随机播放和点歌使用相同的角色与语音频道权限。',
          '`/stop` 会清空队列、关闭连续随机并离开语音频道。',
        ].join('\n'),
      });
      return;
    }
    const channel = getVoiceChannel(interaction);
    if (typeof channel === 'string') {
      await interaction.reply({ ...privateReply, content: channel });
      return;
    }
    if (interaction.isStringSelectMenu()) {
      const selection = pending.get(interaction.user.id);
      const rawIndex = interaction.values[0];
      const track = /^\d$/.test(rawIndex ?? '') ? selection?.tracks[Number(rawIndex)] : undefined;

      if (selection?.customId !== interaction.customId || selection.channelId !== channel.id || !track) {
        await interaction.reply({ ...privateReply, content: '这组结果已失效，请重新使用 /play。' });
        return;
      }
      const notify = notifier(interaction);
      const target = sessionFor(channel, notify);
      if (typeof target === 'string') {
        await interaction.reply({ ...privateReply, content: target });
        return;
      }
      forgetSelection(interaction.user.id);
      target.enqueue({ track, notify });
      await interaction.update({ content: `已加入队列 · ${trackText(track)}`, components: [], allowedMentions: { parse: [] } });
      return;
    }

    if (interaction.commandName === 'random') {
      await handleRandom(interaction, channel);
      return;
    }

    if (interaction.commandName === 'play') {
      const query = interaction.options.getString('query', true).trim();
      if (!query) {
        await interaction.reply({ ...privateReply, content: '请输入歌曲名称。' });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const tracks = await jellyfin.search(query);
      if (shuttingDown) return;
      if (!tracks.length) {
        await interaction.editReply('没找到匹配的歌曲。');
        return;
      }
      const customId = selectionPrefix + interaction.id;
      const menu = new StringSelectMenuBuilder()
        .setCustomId(customId)
        .setPlaceholder('选择要播放的歌曲')
        .addOptions(tracks.map((track, index) => ({
          label: label(`${index + 1}. ${track.title}`, 100),
          description: label([track.artist, track.album].filter(Boolean).join(' · '), 100) || '艺人和专辑未知',
          value: String(index),
        })));
      forgetSelection(interaction.user.id);
      const expiry = setTimeout(() => forgetSelection(interaction.user.id), 120_000);
      pending.set(interaction.user.id, { customId, channelId: channel.id, tracks, expiry });
      await interaction.editReply({
        content: '选择一首歌曲加入队列。',
        components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
      });
      return;
    }

    const snapshot = session?.snapshot;
    let content: string;
    switch (interaction.commandName) {
      case 'queue': {
        const lines = snapshot?.queued.slice(0, 8).map((track, index) => `${index + 1}. ${trackText(track)}`) ?? [];
        if (snapshot && snapshot.queued.length > lines.length) lines.push(`另有 ${snapshot.queued.length - lines.length} 首待播。`);
        if (snapshot?.current) lines.unshift(`当前 · ${trackText(snapshot.current)}`);
        if (snapshot?.random) lines.push('连续随机已开启，队列播完后自动补歌。');
        content = lines.join('\n') || '队列是空的。';
        break;
      }
      case 'nowplaying':
        content = snapshot?.current
          ? `${snapshot.status === 'paused' ? '已暂停' : snapshot.status === 'playing' ? '正在播放' : '正在缓冲'} · ${trackText(snapshot.current)}`
          : '当前没有正在播放的歌曲。';
        break;
      case 'pause':
        content = session?.pause() ? '已暂停。' : '当前没有可暂停的播放。';
        break;
      case 'resume':
        content = session?.resume() ? '已继续播放。' : '当前没有可恢复的播放。';
        break;
      case 'skip':
        content = session?.skip() ? '已跳过当前歌曲。' : '当前没有可跳过的歌曲。';
        break;
      case 'stop':
        content = session ? '已清空队列并离开语音频道。' : '当前没有播放会话。';
        session?.close();
        break;
      default:
        return;
    }
    await interaction.reply({ ...privateReply, content });
  }

  client.on('interactionCreate', (interaction) => {
    if (shuttingDown) return;
    if (!(interaction.isChatInputCommand() && commands.some(({ name }) => name === interaction.commandName))
      && !(interaction.isStringSelectMenu() && interaction.customId.startsWith(selectionPrefix))) return;

    void handle(interaction).catch(async () => {
      console.warn('Could not process a Discord music interaction.');
      try {
        const content = '处理请求失败，请重试。若问题持续，请管理员查看 Bot 日志。';
        if (interaction.deferred) await interaction.editReply({ content, components: [] });
        else if (!interaction.replied) await interaction.reply({ ...privateReply, content });
      } catch {
        console.warn('Could not acknowledge a Discord music interaction.');
      }
    });
  });

  client.on('voiceStateUpdate', (_oldState, state) => {
    if (state.id === client.user?.id && state.guild.id === config.guildId && state.channelId
      && session && state.channelId !== session.channelId) session.connectionLost();
  });

  return () => {
    shuttingDown = true;
    session?.close();
    for (const userId of pending.keys()) forgetSelection(userId);
  };
}
