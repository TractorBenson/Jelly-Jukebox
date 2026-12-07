import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || !error) return;
  if ('code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(error.code)) {
    return error.code;
  }
  if ('cause' in error && typeof error.cause === 'object' && error.cause && 'code' in error.cause
    && typeof error.cause.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(error.cause.code)) {
    return error.cause.code;
  }
}

export class AudioInputError extends Error {}

export function encodeOpus(input: Readable, signal: AbortSignal) {
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'pipe', '-i', 'pipe:0',
    '-map', '0:a:0', '-map_metadata', '-1', '-vn', '-sn', '-dn',
    '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-b:a', '96k',
    '-application', 'audio', '-page_duration', '20000', '-flush_packets', '1',
    '-f', 'ogg', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'], signal, killSignal: 'SIGKILL' });

  let stderr = '';
  ffmpeg.stderr.setEncoding('utf8');
  ffmpeg.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_048); });

  const exited = new Promise<void>((resolve, reject) => {
    ffmpeg.once('error', reject);
    ffmpeg.once('close', (code, closeSignal) => {
      if (code === 0) {
        resolve();
        return;
      }
      let detail = 'audio encoding failed';
      if (/moov atom not found|partial file|invalid data found/i.test(stderr)) detail = 'invalid, incomplete, or non-seekable audio data';
      else if (/matches no streams|does not contain any stream/i.test(stderr)) detail = 'no audio stream found';
      else if (/decoder.*not found|unknown decoder/i.test(stderr)) detail = 'audio decoder unavailable';
      // Keep upstream text and media paths out of logs.
      reject(new Error(`FFmpeg ${detail} (exit ${code ?? closeSignal ?? 'unknown'}).`));
    });
  });
  const feeding = pipeline(input, ffmpeg.stdin, { signal }).catch(async (error: unknown) => {
    if (signal.aborted) throw error;
    if (error instanceof AudioInputError) throw error;
    const code = errorCode(error);
    // Prefer FFmpeg's exit status when it closed stdin itself.
    if (code === 'EPIPE' || (code === 'ERR_STREAM_PREMATURE_CLOSE' && input.readableEnded)) {
      await exited;
      return;
    }
    throw new AudioInputError(`Audio input was interrupted${code ? ` (${code})` : ''}.`);
  });
  const done = Promise.all([feeding, exited]);
  return { output: ffmpeg.stdout, done };
}
