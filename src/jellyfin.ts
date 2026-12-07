import { Readable } from 'node:stream';
import type { jellyfinConfig } from './config.js';

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
}

interface Item {
  Id: string;
  Name: string;
  Type?: string;
  CollectionType?: string;
  Artists?: string[];
  AlbumArtist?: string;
  Album?: string;
}

const apiTimeout = 10_000;
const itemIdPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export class Jellyfin {
  private readonly headers: Record<string, string>;
  private library?: { userId: string; parentId: string };

  constructor(private readonly config: ReturnType<typeof jellyfinConfig>) {
    this.headers = {
      Authorization: 'MediaBrowser Client="Discord Music Bot", Device="Discord Bot", '
        + `DeviceId="${config.deviceId}", Version="1.0.0", Token="${config.token}"`,
    };
  }

  private async request(path: string, params: Record<string, string>, signal: AbortSignal) {
    const url = new URL(path, this.config.address);
    url.search = new URLSearchParams(params).toString();
    let result: Response;
    try {
      result = await fetch(url, { headers: this.headers, signal, redirect: 'error' });
    } catch {
      signal.throwIfAborted();
      throw new Error('Cannot reach Jellyfin. Check the base URL and service network.');
    }
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      throw new Error(`Jellyfin returned HTTP ${result.status}.`);
    }
    return result;
  }

  private async json<T>(
    path: string, params: Record<string, string> = {}, signal?: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(apiTimeout);
    const result = await this.request(path, params, signal ? AbortSignal.any([signal, deadline]) : deadline);
    return await result.json() as T;
  }

  async connect() {
    const user = await this.json<{ Id: string; Policy?: { IsAdministrator?: boolean } }>('Users/Me');
    if (!itemIdPattern.test(user.Id) || user.Policy?.IsAdministrator) {
      throw new Error('Use an access token for a dedicated non-admin Jellyfin user.');
    }
    const { Items } = await this.json<{ Items: Item[] }>('UserViews', { userId: user.Id });
    const libraries = Items.filter((item) => item.CollectionType?.toLowerCase() === 'music');
    const matches = libraries.filter((item) => item.Name === this.config.library
      || item.Id.toLowerCase().replaceAll('-', '') === this.config.library.toLowerCase().replaceAll('-', ''));
    if (matches.length !== 1 || !itemIdPattern.test(matches[0].Id)) {
      throw new Error('JELLYFIN_LIBRARY must identify one accessible music library by exact name or ID.');
    }
    this.library = { userId: user.Id, parentId: matches[0].Id };
  }

  private async getTracks(params: Record<string, string>, signal?: AbortSignal) {
    if (!this.library) throw new Error('Jellyfin music library is not connected.');
    const { Items, TotalRecordCount } = await this.json<{ Items: Item[]; TotalRecordCount?: number }>('Items', {
      ...this.library,
      recursive: 'true',
      includeItemTypes: 'Audio',
      enableTotalRecordCount: 'false',
      ...params,
    }, signal);
    const tracks = Items.filter((item) => item.Type === 'Audio' && itemIdPattern.test(item.Id))
      .map((item) => ({
        id: item.Id,
        title: item.Name,
        artist: item.Artists?.join(', ') || item.AlbumArtist || '',
        album: item.Album || '',
      }));
    return { tracks, total: TotalRecordCount, returned: Items.length };
  }

  async search(query: string, signal?: AbortSignal): Promise<Track[]> {
    return (await this.getTracks({ searchTerm: query, limit: '10' }, signal)).tracks.slice(0, 10);
  }

  async exactTrack(query: string): Promise<Track | 'ambiguous' | undefined> {
    const limit = 100;
    const result = await this.getTracks({
      searchTerm: query,
      limit: String(limit),
      enableTotalRecordCount: 'true',
    });
    const normalize = (title: string) => title.trim().normalize('NFC').toLowerCase();
    const title = normalize(query);
    const exact = result.tracks.filter((track) => normalize(track.title) === title);
    // Don't pick for the user if the result was truncated and may hide another exact match.
    if (exact.length > 1 || (result.total ?? result.returned) > result.returned
      || (result.total === undefined && result.returned >= limit)) return 'ambiguous';
    return exact[0];
  }

  async randomTrack(previousId?: string, signal?: AbortSignal): Promise<Track | undefined> {
    const { tracks: candidates } = await this.getTracks({ sortBy: 'Random', limit: '2' }, signal);
    return candidates.find((track) => track.id !== previousId) ?? candidates[0];
  }

  async openAudio(track: Track, signal: AbortSignal): Promise<Readable> {
    if (!itemIdPattern.test(track.id)) throw new Error('Invalid Jellyfin track ID.');
    const headerDeadline = new AbortController();
    const timer = setTimeout(() => headerDeadline.abort(new Error('Jellyfin audio request timed out.')), apiTimeout);
    try {
      const result = await this.request(
        `Audio/${track.id}/stream`,
        { static: 'true' },
        AbortSignal.any([signal, headerDeadline.signal]),
      );
      if (!result.body) throw new Error('Jellyfin returned an empty audio stream.');
      return Readable.fromWeb(result.body, { signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
