import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function encodeOpus(input: Readable, signal: AbortSignal) {
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
    '-map', '0:a:0', '-map_metadata', '-1', '-vn', '-sn', '-dn',
    '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k',
    '-application', 'audio', '-page_duration', '20000', '-flush_packets', '1',
    '-f', 'ogg', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL' });

  const exited = new Promise<void>((resolve, reject) => {
    ffmpeg.once('error', reject);
    ffmpeg.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('FFmpeg could not encode the Jellyfin audio.'));
    });
  });
  const done = Promise.all([pipeline(input, ffmpeg.stdin, { signal }), exited]);
  return { output: ffmpeg.stdout, done };
}
