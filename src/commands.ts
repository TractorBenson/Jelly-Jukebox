import {
  ChannelType, escapeMarkdown, MessageFlags, SlashCommandBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import type { AutocompleteInteraction, ChatInputCommandInteraction, Client, VoiceChannel } from 'discord.js';
import type { discordConfig } from './config.js';
import type { CollectionKind, Jellyfin, MusicCollection, Track } from './jellyfin.js';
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

const collectionNames = { album: '专辑', playlist: '歌单' };
const orders = { original: '原顺序', shuffle: '随机顺序', reverse: '倒序' };

function collectionCommand(kind: CollectionKind) {
  const name = collectionNames[kind];
  return new SlashCommandBuilder().setName(kind).setDescription(`搜索并播放 Jellyfin ${name}`)
    .addSubcommand((command) => command.setName('play').setDescription(`将整份${name}加入队列`)
      .addStringOption((option) => option.setName('query').setDescription(`输入${name}名，从候选中选择`)
        .setRequired(true).setMaxLength(150).setAutocomplete(true))
      .addStringOption((option) => option.setName('order').setDescription('本批曲目的顺序，默认原顺序')
        .addChoices(...Object.entries(orders).map(([value, label]) => ({ name: label, value })))))
    .addSubcommand((command) => command.setName('help').setDescription(`查看${name}播放用法`));
}

export const commands = [
  play.toJSON(),
  random.toJSON(),
  collectionCommand('album').toJSON(),
  collectionCommand('playlist').toJSON(),
  new SlashCommandBuilder().setName('help').setDescription('查看音乐 Bot 的命令和用法').toJSON(),
  ...Object.entries(controls).map(([name, description]) =>
    new SlashCommandBuilder().setName(name).setDescription(description).toJSON()),
];

type MusicInteraction = ChatInputCommandInteraction | AutocompleteInteraction;
type SearchResult = Track | MusicCollection;
const isCollectionKind = (kind: string): kind is CollectionKind => kind === 'album' || kind === 'playlist';
const choiceValue = (item: SearchResult) => `${'kind' in item ? item.kind : 'track'}:${item.id}`;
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
const suggestionLabel = (item: SearchResult) => 'kind' in item
  ? label([item.title, item.artist, item.year].filter(Boolean).join(' · '), 100) || '未命名项目'
  : trackLabel(item) || '未命名歌曲';
const privateReply = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };

function orderTracks(tracks: Track[], order: keyof typeof orders) {
  if (order === 'original') return tracks;
  const ordered = [...tracks];
  if (order === 'reverse') return ordered.reverse();
  for (let index = ordered.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [ordered[index], ordered[other]] = [ordered[other], ordered[index]];
  }
  return ordered;
}

export function installMusicHandlers(
  client: Client,
  config: ReturnType<typeof discordConfig>,
  jellyfin: Jellyfin,
) {
  let session: PlaybackSession | undefined;
  let shuttingDown = false;
  const searches = new Map<string, AbortController>();
  const suggestions = new Map<string, {
    batches: { channelId: string; items: SearchResult[]; expiresAt: number }[];
    timer: ReturnType<typeof setTimeout>;
  }>();

  function rememberSuggestions(userId: string, channelId: string, items: SearchResult[]) {
    const now = Date.now();
    const previous = suggestions.get(userId);
    clearTimeout(previous?.timer);
    const batches = previous?.batches.filter((batch) => batch.expiresAt > now).slice(0, 2) ?? [];
    batches.unshift({ channelId, items, expiresAt: now + suggestionLifetime });
    const timer = setTimeout(() => suggestions.delete(userId), suggestionLifetime);
    suggestions.set(userId, { batches, timer });
  }

  function suggestedItem(userId: string, channelId: string, value: string) {
    const now = Date.now();
    for (const batch of suggestions.get(userId)?.batches ?? []) {
      if (batch.channelId !== channelId || batch.expiresAt <= now) continue;
      const match = batch.items.find((item) => choiceValue(item) === value);
      if (match) return match;
    }
  }

  function getVoiceChannel(interaction: MusicInteraction): VoiceChannel | string {
    if (!interaction.inCachedGuild() || interaction.guildId !== config.guildId
      || !interaction.member.roles.cache.has(config.roleId)) return '你没有使用音乐 Bot 的权限。';

    const channel = interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
    if (channel?.type !== ChannelType.GuildVoice) return '请先加入一个普通语音频道。';
    const startsPlayback = interaction.commandName === 'play' || isCollectionKind(interaction.commandName)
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
    const kind = isCollectionKind(interaction.commandName) ? interaction.commandName : 'track';
    const channel = getVoiceChannel(interaction);
    if (focused.name !== 'query' || !query || query.length > 150 || query.startsWith(`${kind}:`)
      || typeof channel === 'string') {
      await interaction.respond([]);
      return;
    }

    const controller = new AbortController();
    searches.set(userId, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(suggestionTimeout)]);
    try {
      const search = kind === 'track' ? jellyfin.search(query, signal) : jellyfin.searchCollections(kind, query, signal);
      const items = await search.catch(() => []);
      const currentChannel = getVoiceChannel(interaction);
      if (signal.aborted || typeof currentChannel === 'string' || currentChannel.id !== channel.id || !items.length) {
        await interaction.respond([]);
        return;
      }
      rememberSuggestions(userId, channel.id, items);
      await interaction.respond(items.map((item) => ({
        name: suggestionLabel(item),
        value: choiceValue(item),
      })));
    } finally {
      if (searches.get(userId) === controller) searches.delete(userId);
    }
  }

  async function handlePlay(interaction: ChatInputCommandInteraction, channel: VoiceChannel) {
    const kind = isCollectionKind(interaction.commandName) ? interaction.commandName : 'track';
    const name = kind === 'track' ? '歌曲' : collectionNames[kind];
    const query = interaction.options.getString('query', true).trim();
    if (!query) {
      await interaction.reply({ ...privateReply, content: `请输入${name}名称。` });
      return;
    }

    const previous = session?.channelId === channel.id ? session : undefined;
    const selected = query.startsWith(`${kind}:`);
    const choice = selected
      ? suggestedItem(interaction.user.id, channel.id, query)
      : undefined;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const item = selected ? choice : kind === 'track'
      ? await jellyfin.exactTrack(query)
      : await jellyfin.exactCollection(kind, query);
    const batch = item && item !== 'ambiguous' && 'kind' in item ? await jellyfin.collectionTracks(item) : undefined;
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
    if (!item || item === 'ambiguous') {
      let content = `没找到完全匹配的${name}，请从输入框候选中选择。`;
      if (selected) content = `这个候选已失效，请重新输入${name}名称并选择。`;
      else if (item === 'ambiguous') content = `无法确定唯一${name}，请从输入框候选中选择。`;
      await interaction.editReply(content);
      return;
    }

    const tracks = 'kind' in item ? batch?.tracks ?? [] : [item];
    if (!tracks.length) {
      await interaction.editReply(`这份${name}里没有当前音乐库内可播放的歌曲。`);
      return;
    }
    const notify = notifier(interaction);
    const target = sessionFor(currentChannel, notify);
    if (typeof target === 'string') {
      await interaction.editReply(target);
      return;
    }
    let content: string;
    if ('kind' in item) {
      const requestedOrder = interaction.options.getString('order');
      const order = requestedOrder === 'reverse' || requestedOrder === 'shuffle' ? requestedOrder : 'original';
      const ordered = orderTracks(tracks, order);
      target.enqueueBatch(ordered.map((track) => ({ track, notify })));
      const skipped = batch?.skipped ? `，另有 ${batch.skipped} 项不在播放范围内` : '';
      content = `已将《${escapeMarkdown(label(item.title, 100))}》按${orders[order]}加入队列，共 ${tracks.length} 首${skipped}。`;
    } else {
      target.enqueue({ track: item, notify });
      content = `已加入队列 · ${trackText(item)}`;
    }
    await interaction.editReply({ content, allowedMentions: { parse: [] } });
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
      const botsRoleId = config.botsRoleId;
      const hasListeners = () => channel.guild.voiceStates.cache.some((state) =>
        state.channelId === channel.id
        && state.id !== client.user?.id
        && !(botsRoleId && state.member?.roles.cache.has(botsRoleId)));
      session = new PlaybackSession(channel, jellyfin, notify, hasListeners, () => { session = undefined; });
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
          '整张专辑和整份歌单的用法请查看 `/album help` 和 `/playlist help`。',
        ].join('\n'),
      });
      return;
    }
    if (isCollectionKind(interaction.commandName) && interaction.options.getSubcommand() === 'help'
      && interaction.guildId === config.guildId) {
      const kind = interaction.commandName;
      const name = collectionNames[kind];
      await interaction.reply({
        ...privateReply,
        content: [
          `**${name}播放用法**`,
          `使用 \`/${kind} play\` 输入${name}名，从候选中选择后发送，曲目会整批加入队尾。`,
          '',
          '`order:original` · 默认，按原顺序加入',
          '`order:shuffle` · 将本批曲目打乱后加入',
          '`order:reverse` · 将本批曲目的原顺序反转后加入',
          '',
          kind === 'album'
            ? '专辑的原顺序按碟号、曲号排列。'
            : '可选择 Bot 的 Jellyfin 账号能访问的歌单，只播放配置音乐库内的歌曲。',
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

    if (interaction.commandName === 'play' || isCollectionKind(interaction.commandName)) {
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
      if (interaction.commandName === 'play' || isCollectionKind(interaction.commandName)) {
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

  client.on('voiceStateUpdate', (oldState, state) => {
    if (!session || state.guild.id !== config.guildId) return;
    if (state.id === client.user?.id && state.channelId && state.channelId !== session.channelId) {
      session.connectionLost();
      return;
    }
    if (oldState.channelId === session.channelId || state.channelId === session.channelId) {
      session.refreshAudience();
    }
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
