import { Readable } from 'node:stream';
import type { jellyfinConfig } from './config.js';

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
}

export type CollectionKind = 'album' | 'playlist';

export interface MusicCollection {
  kind: CollectionKind;
  id: string;
  title: string;
  artist?: string;
  year?: number;
}

interface Item {
  Id: string;
  Name: string;
  Type?: string;
  CollectionType?: string;
  Artists?: string[];
  AlbumArtist?: string;
  Album?: string;
  ProductionYear?: number;
}

interface ItemPage {
  Items: Item[];
  TotalRecordCount?: number;
}

const apiTimeout = 10_000;
const collectionTimeout = 30_000;
const pageSize = 100;
const itemIdPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const normalizeId = (id: string) => id.toLowerCase().replaceAll('-', '');

function audioTracks(items: Item[]): Track[] {
  return items.filter((item) => item.Type === 'Audio' && itemIdPattern.test(item.Id))
    .map((item) => ({
      id: item.Id,
      title: item.Name,
      artist: item.Artists?.join(', ') || item.AlbumArtist || '',
      album: item.Album || '',
    }));
}

function uniqueTitle<T extends { title: string }>(items: T[], query: string, incomplete: boolean) {
  const normalize = (title: string) => title.trim().normalize('NFC').toLowerCase();
  const title = normalize(query);
  const exact = items.filter((item) => normalize(item.title) === title);
  // Truncated results can hide another exact match.
  if (exact.length > 1 || incomplete) return 'ambiguous' as const;
  return exact[0] as T | undefined;
}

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
    const { Items, TotalRecordCount } = await this.json<ItemPage>('Items', {
      ...this.library,
      recursive: 'true',
      includeItemTypes: 'Audio',
      enableTotalRecordCount: 'false',
      ...params,
    }, signal);
    return { tracks: audioTracks(Items), total: TotalRecordCount, returned: Items.length };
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
    return uniqueTitle(result.tracks, query, (result.total ?? result.returned) > result.returned
      || (result.total === undefined && result.returned >= limit));
  }

  private async getCollections(kind: CollectionKind, query: string, limit: number, signal?: AbortSignal) {
    if (!this.library) throw new Error('Jellyfin music library is not connected.');
    const type = kind === 'album' ? 'MusicAlbum' : 'Playlist';
    const { Items, TotalRecordCount } = await this.json<ItemPage>('Items', {
      userId: this.library.userId,
      ...(kind === 'album' ? { parentId: this.library.parentId } : {}),
      includeItemTypes: type,
      recursive: 'true',
      searchTerm: query,
      limit: String(limit),
      enableTotalRecordCount: String(limit > 10),
      enableImages: 'false',
    }, signal);
    const collections = Items.filter((item) => item.Type === type && itemIdPattern.test(item.Id))
      .map((item): MusicCollection => ({
        kind,
        id: item.Id,
        title: item.Name,
        artist: item.AlbumArtist || item.Artists?.join(', '),
        year: item.ProductionYear,
      }));
    return { collections, total: TotalRecordCount, returned: Items.length };
  }

  async searchCollections(kind: CollectionKind, query: string, signal?: AbortSignal) {
    return (await this.getCollections(kind, query, 10, signal)).collections.slice(0, 10);
  }

  async exactCollection(kind: CollectionKind, query: string) {
    const limit = 100;
    const result = await this.getCollections(kind, query, limit);
    return uniqueTitle(result.collections, query, (result.total ?? result.returned) > result.returned
      || (result.total === undefined && result.returned >= limit));
  }

  private async allPages(path: string, params: Record<string, string>, signal: AbortSignal) {
    const items: Item[] = [];
    for (;;) {
      const { Items, TotalRecordCount } = await this.json<ItemPage>(path, {
        ...params, startIndex: String(items.length), limit: String(pageSize),
        enableImages: 'false', enableUserData: 'false',
      }, signal);
      if (!Items.length && TotalRecordCount !== undefined && items.length < TotalRecordCount) {
        throw new Error('Jellyfin did not return every collection item.');
      }
      items.push(...Items);
      if (TotalRecordCount !== undefined ? items.length >= TotalRecordCount : Items.length < pageSize) return items;
    }
  }

  async collectionTracks(collection: MusicCollection) {
    if (!this.library) throw new Error('Jellyfin music library is not connected.');
    if (!itemIdPattern.test(collection.id)) throw new Error('Invalid Jellyfin collection ID.');
    const signal = AbortSignal.timeout(collectionTimeout);
    if (collection.kind === 'album') {
      const items = await this.allPages('Items', {
        ...this.library,
        albumIds: collection.id,
        recursive: 'true',
        includeItemTypes: 'Audio',
        sortBy: 'ParentIndexNumber,IndexNumber,SortName',
        sortOrder: 'Ascending',
        enableTotalRecordCount: 'true',
      }, signal);
      const tracks = audioTracks(items);
      return { tracks, skipped: items.length - tracks.length };
    }

    const items = await this.allPages(`Playlists/${collection.id}/Items`, { userId: this.library.userId }, signal);
    const candidates = audioTracks(items);
    const uniqueIds = [...new Set(candidates.map((track) => normalizeId(track.id)))];
    const allowed = new Set<string>();
    // Batch membership checks under the configured library, then retain playlist order and duplicate entries.
    for (let index = 0; index < uniqueIds.length; index += pageSize) {
      const ids = uniqueIds.slice(index, index + pageSize);
      const { tracks } = await this.getTracks({ ids: ids.join(','), limit: String(ids.length) }, signal);
      for (const track of tracks) allowed.add(normalizeId(track.id));
    }
    const tracks = candidates.filter((track) => allowed.has(normalizeId(track.id)));
    return { tracks, skipped: items.length - tracks.length };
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
