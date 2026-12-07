import { Readable } from 'node:stream';
import { AudioInputError, errorCode } from './audio.js';
import type { jellyfinConfig } from './config.js';

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs?: number;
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
  RunTimeTicks?: number;
}

interface ItemPage {
  Items: Item[];
  TotalRecordCount?: number;
}

const apiTimeout = 10_000;
const resumeTimeout = 2_000;
const maxAudioResumes = 2;
const transientAudioErrors = new Set(['UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'ECONNRESET', 'ETIMEDOUT']);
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
      ...(item.RunTimeTicks && item.RunTimeTicks > 0 ? { durationMs: item.RunTimeTicks / 10_000 } : {}),
    }));
}

const isIdentityAudio = (response: Response) => {
  const encoding = response.headers.get('content-encoding');
  return !encoding || encoding.toLowerCase() === 'identity';
};

async function* readAudioBody(
  input: Readable,
  expectedBytes: number,
  signal: AbortSignal,
  resume?: (offset: number) => Promise<Readable>,
) {
  let receivedBytes = 0;
  let resumes = 0;
  for (;;) {
    let interrupted = false;
    let code: string | undefined;
    try {
      for await (const chunk of input) {
        receivedBytes += chunk.length;
        if (receivedBytes > expectedBytes) throw new AudioInputError('Jellyfin returned more bytes than expected.');
        yield chunk;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AudioInputError) throw error;
      interrupted = true;
      code = errorCode(error);
    }
    // A transport error after every advertised byte can't truncate the audio.
    if (receivedBytes === expectedBytes) return;

    const detail = `Jellyfin audio ${interrupted ? 'was interrupted' : 'ended'} after ${receivedBytes}/${expectedBytes} bytes${code ? ` (${code})` : ''}.`;
    if (!resume || resumes >= maxAudioResumes || (interrupted && !transientAudioErrors.has(code ?? ''))) {
      throw new AudioInputError(detail);
    }
    resumes++;
    try {
      input = await resume(receivedBytes);
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : 'Could not request remaining audio.';
      throw new AudioInputError(`${detail} Resume failed. ${reason}`);
    }
  }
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

  private async request(
    path: string, params: Record<string, string>, signal: AbortSignal, headers = this.headers,
  ) {
    const url = new URL(path, this.config.address);
    url.search = new URLSearchParams(params).toString();
    let result: Response;
    try {
      result = await fetch(url, { headers, signal, redirect: 'error' });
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

  private async requestAudio(id: string, signal: AbortSignal, range?: { offset: number; validator: string }) {
    const headerDeadline = new AbortController();
    const timer = setTimeout(
      () => headerDeadline.abort(new Error('Jellyfin audio request timed out.')),
      range ? resumeTimeout : apiTimeout,
    );
    try {
      return await this.request(
        `Audio/${id}/stream`,
        { static: 'true' },
        AbortSignal.any([signal, headerDeadline.signal]),
        {
          ...this.headers,
          'Accept-Encoding': 'identity',
          ...(range ? { Range: `bytes=${range.offset}-`, 'If-Range': range.validator } : {}),
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async openAudio(track: Track, signal: AbortSignal): Promise<Readable> {
    if (!itemIdPattern.test(track.id)) throw new Error('Invalid Jellyfin track ID.');
    const result = await this.requestAudio(track.id, signal);
    if (!result.body) throw new Error('Jellyfin returned an empty audio stream.');
    const body = Readable.fromWeb(result.body, { signal });
    const length = result.headers.get('content-length');
    const expectedBytes = length && /^\d+$/.test(length) ? Number(length) : NaN;
    if (!isIdentityAudio(result) || !Number.isSafeInteger(expectedBytes)) return body;

    const etag = result.headers.get('etag');
    const validatorHeader = etag?.startsWith('"') ? 'etag' : 'last-modified';
    const validator = result.headers.get(validatorHeader);
    const resume = validator && result.status === 200 && expectedBytes > 0
      ? async (offset: number) => {
        const partial = await this.requestAudio(track.id, signal, { offset, validator });
        const verifiedRange = `bytes ${offset}-${expectedBytes - 1}/${expectedBytes}`;
        const currentValidator = partial.headers.get(validatorHeader);
        if (partial.status !== 206 || !partial.body || !isIdentityAudio(partial)
          || partial.headers.get('content-range') !== verifiedRange
          || (currentValidator !== null && currentValidator !== validator)) {
          await partial.body?.cancel().catch(() => {});
          throw new AudioInputError('Jellyfin did not return a matching audio byte range.');
        }
        console.info(`Jellyfin audio stream resumed (item ${track.id}, byte ${offset}/${expectedBytes}).`);
        return Readable.fromWeb(partial.body, { signal });
      } : undefined;
    return Readable.from(readAudioBody(body, expectedBytes, signal, resume), { objectMode: false, signal });
  }
}
