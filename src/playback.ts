import {
  AudioPlayerStatus, NoSubscriberBehavior, StreamType, VoiceConnectionStatus,
  createAudioPlayer, createAudioResource, entersState, joinVoiceChannel,
} from '@discordjs/voice';
import type { AudioPlayer, VoiceConnection } from '@discordjs/voice';
import type { VoiceChannel } from 'discord.js';
import type { Readable } from 'node:stream';
import { encodeOpus } from './audio.js';
import type { Jellyfin, Track } from './jellyfin.js';

interface QueueEntry {
  track: Track;
  notify: (message: string, track?: Track) => void;
}

interface RandomPlayback {
  controller: AbortController;
  notify: QueueEntry['notify'];
  failures: number;
}

function playOgg(player: AudioPlayer, output: Readable, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();

    const startupTimer = setTimeout(() => {
      reject(new Error('Timed out while buffering audio.'));
    }, 15_000);
    const onPlaying = () => clearTimeout(startupTimer);
    const onIdle = () => resolve();
    const onError = (error: Error) => reject(error);
    const onAbort = () => reject(signal.reason);
    player.once(AudioPlayerStatus.Playing, onPlaying);
    player.once(AudioPlayerStatus.Idle, onIdle);
    player.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    signal.addEventListener('abort', () => {
      clearTimeout(startupTimer);
      player.off(AudioPlayerStatus.Playing, onPlaying);
      player.off(AudioPlayerStatus.Idle, onIdle);
      player.off('error', onError);
    }, { once: true });

    player.play(createAudioResource(output, { inputType: StreamType.OggOpus, silencePaddingFrames: 0 }));
  });
}

export class PlaybackSession {
  readonly channelId: string;
  private readonly player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause, maxMissedFrames: 250 },
  });
  private readonly connection: VoiceConnection;
  private readonly lifetime = new AbortController();
  private readonly queue: QueueEntry[] = [];
  private current?: QueueEntry;
  private randomPlayback?: RandomPlayback;
  private lastTrackId?: string;
  private trackController?: AbortController;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private connectionTimer?: ReturnType<typeof setTimeout>;
  private running = false;

  constructor(
    channel: VoiceChannel,
    private readonly jellyfin: Jellyfin,
    private readonly notify: QueueEntry['notify'],
    private readonly onClose: () => void,
  ) {
    this.channelId = channel.id;
    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.player.on('error', () => console.warn('Discord audio player reported an error.'));
    this.connection.on('error', () => console.warn('Discord voice connection reported an error.'));
    if (!this.connection.subscribe(this.player)) {
      this.connection.destroy();
      throw new Error('Could not attach player to Discord voice connection.');
    }
    this.connection.on('stateChange', (_old, state) => {
      if (state.status === VoiceConnectionStatus.Destroyed) {
        this.connectionLost();
      } else if (state.status === VoiceConnectionStatus.Ready) {
        clearTimeout(this.connectionTimer);
        this.connectionTimer = undefined;
      } else {
        this.startConnectionDeadline();
      }
    });
    if (this.connection.state.status !== VoiceConnectionStatus.Ready) this.startConnectionDeadline();
  }

  get busy() {
    return Boolean(this.current || this.queue.length || this.randomPlayback);
  }

  get snapshot() {
    return {
      current: this.current?.track,
      queued: this.queue.map(({ track }) => track),
      status: this.player.state.status,
      random: Boolean(this.randomPlayback),
      lastTrackId: this.lastTrackId,
    };
  }

  enqueue(entry: QueueEntry, playNext = false) {
    if (playNext) {
      this.queue.unshift(entry);
      this.skip();
    } else {
      this.queue.push(entry);
    }
    this.start();
  }

  enableRandom(notify: QueueEntry['notify']) {
    if (this.randomPlayback) return false;
    this.randomPlayback = { controller: new AbortController(), notify, failures: 0 };
    this.start();
    return true;
  }

  disableRandom() {
    const mode = this.randomPlayback;
    if (!mode) return false;
    this.randomPlayback = undefined;
    mode.controller.abort();
    return true;
  }

  private start() {
    clearTimeout(this.idleTimer);
    if (!this.running) {
      this.running = true;
      void this.run();
    }
  }

  pause() { return this.player.pause(); }
  resume() { return this.player.unpause(); }

  skip() {
    if (!this.trackController || this.trackController.signal.aborted) return false;
    this.trackController.abort();
    return true;
  }

  close() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.disableRandom();
    clearTimeout(this.idleTimer);
    clearTimeout(this.connectionTimer);
    this.queue.length = 0;
    this.player.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    this.onClose();
  }

  connectionLost() {
    if (this.lifetime.signal.aborted) return;
    console.warn('Discord voice session ended before the connection recovered.');
    (this.current?.notify ?? this.notify)('语音连接中断，播放会话已结束。');
    this.close();
  }

  private startConnectionDeadline() {
    if (this.connectionTimer) return;
    this.connectionTimer = setTimeout(() => this.connectionLost(), 20_000);
  }

  private async play(entry: QueueEntry, signal: AbortSignal) {
    // Closing the track also stops its HTTP input and FFmpeg on every exit path.
    const cleanup = new AbortController();
    const audioSignal = AbortSignal.any([signal, cleanup.signal]);
    try {
      const input = await this.jellyfin.openAudio(entry.track, audioSignal);
      const encoder = encodeOpus(input, audioSignal);
      const played = playOgg(this.player, encoder.output, audioSignal);
      await Promise.all([
        encoder.done,
        played.then(async () => {
          // Idle can also mean that the player ran out of frames while the input stalled.
          const deadline = AbortSignal.timeout(5_000);
          await new Promise<void>((resolve, reject) => {
            const timeout = () => reject(new Error('Jellyfin audio stopped producing frames.'));
            deadline.addEventListener('abort', timeout, { once: true });
            void encoder.done.then(
              () => { deadline.removeEventListener('abort', timeout); resolve(); },
              (error: unknown) => { deadline.removeEventListener('abort', timeout); reject(error); },
            );
          });
        }),
      ]);
    } finally {
      cleanup.abort();
      this.player.stop(true);
    }
  }

  private async run() {
    try {
      while (!this.lifetime.signal.aborted && (this.queue.length || this.randomPlayback)) {
        await entersState(this.connection, VoiceConnectionStatus.Ready, this.lifetime.signal);
        this.lifetime.signal.throwIfAborted();
        let entry = this.queue.shift();
        let automatic: RandomPlayback | undefined;
        const mode = this.randomPlayback;
        if (!entry && mode) {
          const track = await this.pickRandom(mode);
          this.lifetime.signal.throwIfAborted();
          // Manual requests that arrived while Jellyfin was choosing go first.
          entry = this.queue.shift();
          if (!entry && track && this.randomPlayback === mode) {
            entry = { track, notify: mode.notify };
            automatic = mode;
          }
        }
        if (!entry) continue;
        const controller = new AbortController();
        this.current = entry;
        this.lastTrackId = entry.track.id;
        this.trackController = controller;
        const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);

        try {
          await this.play(entry, signal);
          if (automatic) automatic.failures = 0;
        } catch {
          if (!signal.aborted) {
            console.warn(`Track playback failed (Jellyfin item ${entry.track.id}).`);
            entry.notify('歌曲无法播放，已跳过', entry.track);
            if (automatic && this.randomPlayback === automatic && ++automatic.failures >= 3) {
              this.disableRandom();
              automatic.notify('连续三首随机歌曲无法播放，已关闭连续随机。');
            }
          }
        } finally {
          this.current = undefined;
          this.trackController = undefined;
        }
      }
    } catch {
      this.connectionLost();
    } finally {
      this.running = false;
      if (!this.lifetime.signal.aborted) this.idleTimer = setTimeout(() => this.close(), 120_000);
    }
  }

  private async pickRandom(mode: RandomPlayback) {
    let reason = '音乐库里没有可随机播放的歌曲。';
    try {
      const track = await this.jellyfin.randomTrack(this.lastTrackId, mode.controller.signal);
      if (track) return track;
    } catch {
      reason = '无法从 Jellyfin 获取随机歌曲。';
    }
    if (this.randomPlayback === mode) {
      this.disableRandom();
      mode.notify(`${reason}已关闭连续随机。`);
    }
  }
}
