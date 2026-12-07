import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AudioInputError, encodeOpus } from '../dist/audio.js';
import { Jellyfin } from '../dist/jellyfin.js';

const userId = '1'.repeat(32);
const libraryId = '2'.repeat(32);
const trackId = '3'.repeat(32);
const run = promisify(execFile);

test('Jellyfin scopes search and preserves the base path, including for authenticated streaming', async (t) => {
  const requests = [];
  const responses = [
    Response.json({ Id: userId, Policy: { IsAdministrator: false } }),
    Response.json({ Items: [{ Id: libraryId, Name: 'Music', CollectionType: 'music' }] }),
    Response.json({ Items: [
      { Id: trackId, Name: 'Same Title', Type: 'Audio', Artists: ['Artist'], Album: 'Album' },
      { Id: '4'.repeat(32), Name: 'Same Title', Type: 'MusicVideo' },
    ] }),
    new Response('test audio'),
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return responses.shift();
  });

  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/jellyfin/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await jellyfin.connect();
  const tracks = await jellyfin.search('歌 & Song');
  assert.deepEqual(tracks, [{ id: trackId, title: 'Same Title', artist: 'Artist', album: 'Album' }]);
  const stream = await jellyfin.openAudio(tracks[0], new AbortController().signal);
  assert.equal((await stream.toArray()).map(String).join(''), 'test audio');

  assert.deepEqual(requests.map(({ url }) => url.pathname), [
    '/jellyfin/Users/Me', '/jellyfin/UserViews', '/jellyfin/Items', `/jellyfin/Audio/${trackId}/stream`,
  ]);
  assert.equal(requests[2].url.searchParams.get('userId'), userId);
  assert.equal(requests[2].url.searchParams.get('parentId'), libraryId);
  assert.equal(requests[2].url.searchParams.get('includeItemTypes'), 'Audio');
  assert.equal(requests[2].url.searchParams.get('searchTerm'), '歌 & Song');
  assert.equal(requests[3].url.search, '?static=true');
  for (const { url, options } of requests) {
    assert.match(options.headers.Authorization, /Token="testtoken"/);
    assert.equal(options.redirect, 'error');
    assert.doesNotMatch(url.href, /testtoken/);
  }
});

test('Jellyfin rejects an invalid user credential before making library requests', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('Private response', { status: 401 }));
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await assert.rejects(jellyfin.connect(), { message: 'Jellyfin returned HTTP 401.' });
  assert.equal(request.mock.callCount(), 1);
});

test('Jellyfin requires a unique exact title and declines incomplete search results', async (t) => {
  const exact = { Id: trackId, Name: '夜曲', Type: 'Audio' };
  const partial = { Id: '4'.repeat(32), Name: '夜曲现场', Type: 'Audio' };
  const sameName = { Id: '5'.repeat(32), Name: '夜曲', Type: 'Audio' };
  const responses = [
    Response.json({ Id: userId }),
    Response.json({ Items: [{ Id: libraryId, Name: 'Music', CollectionType: 'music' }] }),
    Response.json({ Items: [exact, partial], TotalRecordCount: 2 }),
    Response.json({ Items: [exact, sameName], TotalRecordCount: 2 }),
    Response.json({ Items: [exact], TotalRecordCount: 101 }),
    Response.json({ Items: [partial], TotalRecordCount: 1 }),
    Response.json({ Items: [exact, partial] }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await jellyfin.connect();
  assert.equal((await jellyfin.exactTrack('夜曲')).id, trackId);
  assert.equal(await jellyfin.exactTrack('夜曲'), 'ambiguous');
  assert.equal(await jellyfin.exactTrack('夜曲'), 'ambiguous');
  assert.equal(await jellyfin.exactTrack('夜曲'), undefined);

  const controller = new AbortController();
  assert.equal((await jellyfin.search('夜', controller.signal)).length, 2);
  const [autocompleteUrl, options] = fetch.mock.calls.at(-1).arguments;
  assert.equal(autocompleteUrl.searchParams.get('searchTerm'), '夜');
  assert.equal(autocompleteUrl.searchParams.get('limit'), '10');
  assert.equal(autocompleteUrl.searchParams.get('parentId'), libraryId);
  controller.abort();
  assert.equal(options.signal.aborted, true);
});

test('Jellyfin random selection stays in the music library and avoids back-to-back repeats when possible', async (t) => {
  const repeat = { Id: trackId, Name: 'Previous', Type: 'Audio' };
  const other = { Id: '4'.repeat(32), Name: 'Another', Type: 'Audio' };
  const responses = [
    Response.json({ Id: userId }),
    Response.json({ Items: [{ Id: libraryId, Name: 'Music', CollectionType: 'music' }] }),
    Response.json({ Items: [repeat, other] }),
    Response.json({ Items: [repeat] }),
    Response.json({ Items: [] }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await jellyfin.connect();
  assert.equal((await jellyfin.randomTrack(trackId)).id, other.Id);
  assert.equal((await jellyfin.randomTrack(trackId)).id, trackId);
  assert.equal(await jellyfin.randomTrack(), undefined);

  const [url] = fetch.mock.calls[2].arguments;
  assert.equal(url.pathname, '/Items');
  assert.equal(url.searchParams.get('sortBy'), 'Random');
  assert.equal(url.searchParams.get('parentId'), libraryId);
  assert.equal(url.searchParams.get('userId'), userId);
  assert.equal(url.searchParams.get('includeItemTypes'), 'Audio');
  assert.equal(url.searchParams.has('searchTerm'), false);
});

test('Jellyfin searches for albums in the music library and reads every disc in order', async (t) => {
  const albumId = '4'.repeat(32);
  const first = { Id: trackId, Name: 'Disc one', Type: 'Audio' };
  const second = { Id: '5'.repeat(32), Name: 'Disc two', Type: 'Audio' };
  const responses = [
    Response.json({ Id: userId }),
    Response.json({ Items: [{ Id: libraryId, Name: 'Music', CollectionType: 'music' }] }),
    Response.json({ Items: [{
      Id: albumId, Name: 'Double album', Type: 'MusicAlbum', AlbumArtist: 'Artist', ProductionYear: 2020,
    }] }),
    Response.json({ Items: [first], TotalRecordCount: 2 }),
    Response.json({ Items: [second], TotalRecordCount: 2 }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await jellyfin.connect();
  const [album] = await jellyfin.searchCollections('album', 'Double');
  assert.deepEqual(album, { kind: 'album', id: albumId, title: 'Double album', artist: 'Artist', year: 2020 });
  const { tracks, skipped } = await jellyfin.collectionTracks(album);
  assert.deepEqual(tracks.map((track) => track.title), ['Disc one', 'Disc two']);
  assert.equal(skipped, 0);

  const [search, firstPage, secondPage] = fetch.mock.calls.slice(2).map(({ arguments: [url] }) => url.searchParams);
  assert.equal(search.get('includeItemTypes'), 'MusicAlbum');
  assert.equal(search.get('parentId'), libraryId);
  assert.equal(firstPage.get('parentId'), libraryId);
  assert.equal(firstPage.get('albumIds'), albumId);
  assert.equal(firstPage.get('sortBy'), 'ParentIndexNumber,IndexNumber,SortName');
  assert.equal(secondPage.get('startIndex'), '1');
});

test('Jellyfin reads playlist pages in order, checks music library membership, and keeps duplicate tracks', async (t) => {
  const playlistId = '4'.repeat(32);
  const outside = { Id: '5'.repeat(32), Name: 'Outside the music library', Type: 'Audio' };
  const video = { Id: '6'.repeat(32), Name: 'Video', Type: 'MusicVideo' };
  const first = { Id: trackId, Name: 'First', Type: 'Audio' };
  const second = { Id: '7'.repeat(32), Name: 'Second', Type: 'Audio' };
  const responses = [
    Response.json({ Id: userId }),
    Response.json({ Items: [{ Id: libraryId, Name: 'Music', CollectionType: 'music' }] }),
    Response.json({ Items: [{ Id: playlistId, Name: 'Evening playlist', Type: 'Playlist' }] }),
    Response.json({ Items: [first, outside], TotalRecordCount: 5 }),
    Response.json({ Items: [video, second, first], TotalRecordCount: 5 }),
    Response.json({ Items: [second, first] }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  await jellyfin.connect();
  const [playlist] = await jellyfin.searchCollections('playlist', 'Evening');
  const { tracks, skipped } = await jellyfin.collectionTracks(playlist);
  assert.deepEqual(tracks.map((track) => track.id), [first.Id, second.Id, first.Id]);
  assert.equal(skipped, 2);

  const [search, firstPage, secondPage, membership] = fetch.mock.calls.slice(2).map(({ arguments: [url] }) => url);
  assert.equal(search.searchParams.get('includeItemTypes'), 'Playlist');
  assert.equal(search.searchParams.has('parentId'), false);
  assert.equal(firstPage.pathname, `/Playlists/${playlistId}/Items`);
  assert.equal(firstPage.searchParams.get('userId'), userId);
  assert.equal(secondPage.searchParams.get('startIndex'), '2');
  assert.equal(membership.searchParams.get('parentId'), libraryId);
  assert.equal(membership.searchParams.get('recursive'), 'true');
  assert.equal(membership.searchParams.get('ids'), [first.Id, outside.Id, second.Id].join(','));
});

for (const format of ['mp3', 'flac']) {
  test(`FFmpeg streams ${format} audio as Ogg Opus`, async () => {
    const { stdout: source } = await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.2',
      '-f', format, 'pipe:1',
    ], { encoding: 'buffer', timeout: 5000 });
    const encoder = encodeOpus(Readable.from([source]), AbortSignal.timeout(5000));
    const [chunks] = await Promise.all([encoder.output.toArray(), encoder.done]);
    const result = Buffer.concat(chunks);
    assert.equal(result.subarray(0, 4).toString(), 'OggS');
    assert.ok(result.includes(Buffer.from('OpusHead')));
  });
}

test('FFmpeg rejects corrupt audio', async () => {
  const encoder = encodeOpus(Readable.from([Buffer.from('invalid audio')]), AbortSignal.timeout(5000));
  await assert.rejects(Promise.all([encoder.output.toArray(), encoder.done]), /FFmpeg .*exit/);
});

function interruptedResponse(payload, headers, status = 200) {
  let sent = false;
  const body = new ReadableStream({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(payload);
        return;
      }
      await new Promise(setImmediate);
      controller.error(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }));
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status, headers });
}

test('Jellyfin audio accepts a late socket close only after all advertised bytes arrive', async (t) => {
  const track = { id: trackId, title: 'Fixture', artist: '', album: '' };
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  const payload = Buffer.from('test audio');
  const response = (length) => interruptedResponse(payload, { 'Content-Length': String(length) });
  const responses = [response(payload.length), response(payload.length + 1)];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());

  const complete = await jellyfin.openAudio(track, new AbortController().signal);
  assert.deepEqual(Buffer.concat(await complete.toArray()), payload);
  const truncated = await jellyfin.openAudio(track, new AbortController().signal);
  await assert.rejects(truncated.toArray(), (error) => {
    assert.ok(error instanceof AudioInputError);
    assert.equal(error.message, `Jellyfin audio was interrupted after ${payload.length}/${payload.length + 1} bytes (UND_ERR_SOCKET).`);
    return true;
  });
});

test('Jellyfin resumes a socket reset from the exact offset without replaying earlier bytes', async (t) => {
  const track = { id: trackId, title: 'Fixture', artist: '', album: '' };
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/jellyfin/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  const modified = 'Wed, 21 Oct 2015 07:28:00 GMT';
  const responses = [
    interruptedResponse(Buffer.from('ab'), { 'Content-Length': '6', 'Last-Modified': modified }),
    interruptedResponse(Buffer.from('c'), { 'Content-Range': 'bytes 2-5/6', 'Last-Modified': modified }, 206),
    new Response('def', { status: 206, headers: { 'Content-Range': 'bytes 3-5/6', 'Last-Modified': modified } }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const stream = await jellyfin.openAudio(track, new AbortController().signal);
  assert.equal(Buffer.concat(await stream.toArray()).toString(), 'abcdef');
  const retryCalls = fetch.mock.calls.slice(1);
  assert.deepEqual(retryCalls.map(({ arguments: [, request] }) => request.headers.Range), ['bytes=2-', 'bytes=3-']);
  for (const { arguments: [url, request] } of retryCalls) {
    assert.equal(url.pathname, `/jellyfin/Audio/${trackId}/stream`);
    assert.equal(url.search, '?static=true');
    assert.equal(request.headers['If-Range'], modified);
    assert.equal(request.headers['Accept-Encoding'], 'identity');
  }
});

test('Jellyfin refuses a full or changed response to an audio resume request', async (t) => {
  const track = { id: trackId, title: 'Fixture', artist: '', album: '' };
  const jellyfin = new Jellyfin({
    address: new URL('https://example.test/'),
    token: 'testtoken',
    library: 'Music',
    deviceId: 'test-device',
  });
  const responses = [
    interruptedResponse(Buffer.from('ab'), { 'Content-Length': '6', ETag: '"original"' }),
    new Response('abcdef', { status: 200 }),
    interruptedResponse(Buffer.from('ab'), { 'Content-Length': '6', ETag: '"original"' }),
    new Response('cdef', { status: 206, headers: { 'Content-Range': 'bytes 2-5/6', ETag: '"changed"' } }),
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift());
  for (let request = 0; request < 2; request++) {
    const stream = await jellyfin.openAudio(track, new AbortController().signal);
    await assert.rejects(stream.toArray(), /after 2\/6 bytes .*Resume failed.*matching audio byte range/);
  }
  assert.equal(fetch.mock.callCount(), 4);
  assert.equal(fetch.mock.calls[1].arguments[1].headers['If-Range'], '"original"');
});

test('FFmpeg reports an interrupted input separately from an encoding failure', async () => {
  const input = new Readable({
    read() { this.destroy(Object.assign(new Error('upstream disconnected'), { code: 'ECONNRESET' })); },
  });
  const controller = new AbortController();
  try {
    const encoder = encodeOpus(input, controller.signal);
    await assert.rejects(encoder.done, /Audio input was interrupted \(ECONNRESET\)/);
  } finally {
    controller.abort();
  }
});

test('Aborting a track tears down a stalled input stream', async () => {
  const controller = new AbortController();
  const input = new Readable({ read() {} });
  const encoder = encodeOpus(input, controller.signal);
  const result = assert.rejects(encoder.done, { name: 'AbortError' });
  controller.abort();
  await result;
  assert.equal(input.destroyed, true);
});
