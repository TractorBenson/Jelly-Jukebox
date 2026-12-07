import {
  ChannelType, escapeMarkdown, MessageFlags, SlashCommandBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import type { AutocompleteInteraction, ChatInputCommandInteraction, Client, VoiceChannel } from 'discord.js';
import type { discordConfig } from './config.js';
import type { Jellyfin, Track } from './jellyfin.js';
import { PlaybackSession } from './playback.js';

const play = new SlashCommandBuilder()
  .setName('play')
  .setDescription('搜索 Jellyfin 曲库并点歌')
  .addStringOption((option) => option.setName('query').setDescription('输入歌名，从候选中选歌')
    .setRequired(true).setMaxLength(150).setAutocomplete(true));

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

type MusicInteraction = ChatInputCommandInteraction | AutocompleteInteraction;
const choicePrefix = 'track:';
const suggestionLifetime = 120_000;
const suggestionTimeout = 1_100;
const truncate = (value: string, max: number) => value.length > max
  ? value.slice(0, max - 2).replace(/[\uD800-\uDBFF]$/u, '') + '…'
  : value;
const plain = (text: string) => text.replace(/\s+/gu, ' ').trim();
const label = (text: string, max: number) => truncate(plain(text), max);
const trackLabel = (track: Track) => label([track.title, track.artist, track.album]
  .filter(Boolean).join(' · '), 100);
const trackText = (track: Track) => escapeMarkdown(trackLabel(track));
const privateReply = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };

export function installMusicHandlers(
  client: Client,
  config: ReturnType<typeof discordConfig>,
  jellyfin: Jellyfin,
) {
  let session: PlaybackSession | undefined;
  let shuttingDown = false;
  const searches = new Map<string, AbortController>();
  const suggestions = new Map<string, {
    batches: { channelId: string; tracks: Track[]; expiresAt: number }[];
    timer: ReturnType<typeof setTimeout>;
  }>();

  function rememberSuggestions(userId: string, channelId: string, tracks: Track[]) {
    const now = Date.now();
    const previous = suggestions.get(userId);
    clearTimeout(previous?.timer);
    const batches = previous?.batches.filter((batch) => batch.expiresAt > now).slice(0, 2) ?? [];
    batches.unshift({ channelId, tracks, expiresAt: now + suggestionLifetime });
    const timer = setTimeout(() => suggestions.delete(userId), suggestionLifetime);
    suggestions.set(userId, { batches, timer });
  }

  function suggestedTrack(userId: string, channelId: string, id: string) {
    const now = Date.now();
    for (const batch of suggestions.get(userId)?.batches ?? []) {
      if (batch.channelId !== channelId || batch.expiresAt <= now) continue;
      const match = batch.tracks.find((track) => track.id === id);
      if (match) return match;
    }
  }

  function getVoiceChannel(interaction: MusicInteraction): VoiceChannel | string {
    if (!interaction.inCachedGuild() || interaction.guildId !== config.guildId
      || !interaction.member.roles.cache.has(config.roleId)) return '你没有使用音乐 Bot 的权限。';

    const channel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
    if (channel?.type !== ChannelType.GuildVoice) return '请先加入一个普通语音频道。';
    const startsPlayback = interaction.commandName === 'play'
      || (interaction.isChatInputCommand() && interaction.commandName === 'random'
        && interaction.options.getSubcommand() !== 'off');
    if (session && session.channelId !== channel.id && (session.busy || !startsPlayback)) {
      return '请在 Bot 当前所在的语音频道内操作。';
    }
    return channel;
  }

  function notifier(interaction: ChatInputCommandInteraction) {
    const textChannel = interaction.channel;
    return (message: string, track?: Track) => {
      if (textChannel?.isSendable()) {
        const content = track ? `${message} · ${trackText(track)}` : message;
        void textChannel.send({ content, allowedMentions: { parse: [] } })
          .catch(() => console.warn('Could not send playback status to the Discord text channel.'));
      }
    };
  }

  async function autocomplete(interaction: AutocompleteInteraction) {
    const userId = interaction.user.id;
    searches.get(userId)?.abort();
    const focused = interaction.options.getFocused(true);
    const query = focused.value.trim();
    const channel = getVoiceChannel(interaction);
    if (focused.name !== 'query' || !query || query.length > 150 || query.startsWith(choicePrefix)
      || typeof channel === 'string') {
      await interaction.respond([]);
      return;
    }

    const controller = new AbortController();
    searches.set(userId, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(suggestionTimeout)]);
    try {
      const tracks = await jellyfin.search(query, signal).catch(() => []);
      const currentChannel = getVoiceChannel(interaction);
      if (signal.aborted || typeof currentChannel === 'string' || currentChannel.id !== channel.id || !tracks.length) {
        await interaction.respond([]);
        return;
      }
      rememberSuggestions(userId, channel.id, tracks);
      await interaction.respond(tracks.map((track) => ({
        name: trackLabel(track) || '未命名歌曲',
        value: choicePrefix + track.id,
      })));
    } finally {
      if (searches.get(userId) === controller) searches.delete(userId);
    }
  }

  async function handlePlay(interaction: ChatInputCommandInteraction, channel: VoiceChannel) {
    const query = interaction.options.getString('query', true).trim();
    if (!query) {
      await interaction.reply({ ...privateReply, content: '请输入歌曲名称。' });
      return;
    }

    const previous = session?.channelId === channel.id ? session : undefined;
    const selected = query.startsWith(choicePrefix);
    const choice = selected
      ? suggestedTrack(interaction.user.id, channel.id, query.slice(choicePrefix.length))
      : undefined;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const track = selected ? choice : await jellyfin.exactTrack(query);
    if (shuttingDown) return;
    const currentChannel = getVoiceChannel(interaction);
    if (typeof currentChannel === 'string') {
      await interaction.editReply(currentChannel);
      return;
    }
    if (currentChannel.id !== channel.id || (previous && previous !== session)) {
      await interaction.editReply('语音频道或播放会话已变更，请重新执行 /play。');
      return;
    }
    if (!track || track === 'ambiguous') {
      let content = '没找到完全匹配的歌曲，请输入部分歌名并从输入框候选中选择。';
      if (selected) content = '这首候选已失效，请重新输入歌名并选择。';
      else if (track === 'ambiguous') content = '无法确定唯一曲目，请从输入框候选中选择。';
      await interaction.editReply(content);
      return;
    }

    const notify = notifier(interaction);
    const target = sessionFor(currentChannel, notify);
    if (typeof target === 'string') {
      await interaction.editReply(target);
      return;
    }
    target.enqueue({ track, notify });
    await interaction.editReply({
      content: `已加入队列 · ${trackText(track)}`,
      allowedMentions: { parse: [] },
    });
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
    target.enqueue({ track, notify });
    await interaction.editReply({ content: `已加入随机歌曲 · ${trackText(track)}`, allowedMentions: { parse: [] } });
  }

  async function handle(interaction: ChatInputCommandInteraction) {
    if (interaction.commandName === 'help' && interaction.guildId === config.guildId) {
      await interaction.reply({
        ...privateReply,
        content: [
          '**Jelly Jukebox 用法**',
          `拥有 <@&${config.roleId}> 的成员可以加入普通语音频道，用 \`/play\` 输入歌名，从输入框候选中选歌后发送。`,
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
    if (interaction.commandName === 'random'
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
    if (interaction.commandName === 'random') {
      await handleRandom(interaction, channel);
      return;
    }

    if (interaction.commandName === 'play') {
      await handlePlay(interaction, channel);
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
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === 'play') {
        void autocomplete(interaction).catch(() => console.warn('Could not acknowledge Discord autocomplete.'));
      }
      return;
    }
    if (!interaction.isChatInputCommand() || !commands.some(({ name }) => name === interaction.commandName)) return;

    void handle(interaction).catch(async () => {
      console.warn('Could not process a Discord music interaction.');
      try {
        const content = '处理请求失败，请重试。若问题持续，请管理员查看 Bot 日志。';
        if (interaction.deferred) await interaction.editReply({ content });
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
    for (const controller of searches.values()) controller.abort();
    searches.clear();
    for (const { timer } of suggestions.values()) clearTimeout(timer);
    suggestions.clear();
  };
}
