/**
 * ClipMedia — Pre-flight Video Compatibility Validator for Instagram Reels
 *
 * Inspects media metadata, R2 HTTPS URL reachability/expiration/Content-Type,
 * and MP4 ISO BMFF headers (ftyp, moov, stsd, tkhd, mdhd, stts) via lightweight
 * Range probing so incompatible videos or expired URLs fail fast with specific,
 * actionable Indonesian validation errors before creating an Instagram container.
 */

import { classifyR2SignedUrlHttpError, sanitizeSignedUrlForLogs } from './storage.ts';

export interface MediaAssetValidationInput {
  id: string;
  storage_provider: string;
  object_key: string;
  original_filename?: string | null;
  mime_type: string;
  file_size_bytes: number;
  duration_seconds?: number | null;
  width?: number | null;
  height?: number | null;
}

export interface VideoProbeDetails {
  container: string | null;
  majorBrand: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
  fps: number | null;
  durationSeconds: number | null;
  fileSizeBytes: number;
  contentType: string | null;
  urlReachable: boolean;
  urlHttpStatus: number | null;
  urlExpiresInSeconds: number | null;
  urlExpiresAt: string | null;
  probeHttpMethod: 'GET' | 'HEAD' | null;
  signedHttpMethod: 'GET' | 'HEAD';
  r2ErrorCode: string | null;
  processingStage: string;
  sanitizedUrl: string | null;
}

export interface VideoValidationIssue {
  code: string;
  field: string;
  message: string;
  transient?: boolean;
  actionRequired?: boolean;
}

export interface VideoValidationReport {
  valid: boolean;
  errors: VideoValidationIssue[];
  warnings: string[];
  details: VideoProbeDetails;
}

export const IG_REELS_MAX_FILE_SIZE_BYTES = 300 * 1024 * 1024; // 300 MB Meta Reels API limit
export const IG_REELS_MIN_DURATION_SECONDS = 3;
export const IG_REELS_MAX_DURATION_SECONDS = 900; // 15 minutes
export const IG_REELS_MIN_FPS = 23;
export const IG_REELS_MAX_FPS = 60;
export const IG_REELS_MAX_WIDTH = 1920;
export const IG_REELS_MIN_URL_TTL_SECONDS = 1800; // Require at least 30 minutes remaining for Meta ingestion

interface Mp4BoxInfo {
  isMp4: boolean;
  majorBrand: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  durationSeconds: number | null;
  hasMoov: boolean;
}

/**
 * Parses a presigned AWS/S3/R2 URL's X-Amz-Date & X-Amz-Expires query params
 * to determine how many seconds remain before expiration.
 */
export function inspectPresignedUrlRemainingSeconds(urlStr: string, nowMs = Date.now()): number | null {
  try {
    const parsed = new URL(urlStr);
    const amzDate = parsed.searchParams.get('X-Amz-Date');
    const amzExpires = parsed.searchParams.get('X-Amz-Expires');
    if (amzDate && amzExpires) {
      // Format: YYYYMMDDTHHMMSSZ
      const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
      const ttlSec = Number(amzExpires);
      if (match && Number.isFinite(ttlSec)) {
        const signedAtMs = Date.UTC(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          Number(match[4]),
          Number(match[5]),
          Number(match[6])
        );
        return Math.floor((signedAtMs + ttlSec * 1000 - nowMs) / 1000);
      }
    }
    const expParam = parsed.searchParams.get('exp') || parsed.searchParams.get('Expires');
    if (expParam && /^\d+$/.test(expParam)) {
      return Math.floor(Number(expParam) - nowMs / 1000);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts total object size from an HTTP Content-Range header (e.g. "bytes 0-65535/1234567").
 */
function parseTotalSizeFromContentRange(header: string | null): number | null {
  if (!header) return null;
  const match = /\/(\d+)\s*$/.exec(header.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Reads up to `maxBytes` from a Fetch Response body and cancels any remaining stream
 * so probing a large video never downloads the full file even if the origin responds with HTTP 200.
 */
async function readBoundedResponseBytes(resp: Response, maxBytes: number): Promise<Buffer> {
  if (!resp.body) {
    const arr = new Uint8Array(await resp.arrayBuffer());
    return Buffer.from(arr.subarray(0, maxBytes));
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * Pure-JS lightweight ISO BMFF (MP4/MOV) parser inspecting ftyp, mvhd, tkhd, mdhd, stsd, stts
 * from partial or complete buffers without invoking external binaries (Vercel serverless safe).
 */
export function parseMp4HeaderInfo(buf: Buffer): Mp4BoxInfo {
  const result: Mp4BoxInfo = {
    isMp4: false,
    majorBrand: null,
    videoCodec: null,
    audioCodec: null,
    width: null,
    height: null,
    fps: null,
    durationSeconds: null,
    hasMoov: false,
  };

  if (buf.length < 12) return result;

  // Check ftyp box near start
  const firstType = buf.toString('ascii', 4, 8);
  if (firstType === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    result.majorBrand = brand;
    // Recognize standard MP4 / ISO BMFF brands
    if (['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ', 'MSNV', 'dash', 'qt  '].includes(brand)) {
      result.isMp4 = brand !== 'qt  ';
    }
  } else {
    const ftypIdx = buf.indexOf(Buffer.from('ftyp', 'ascii'));
    if (ftypIdx >= 4 && ftypIdx + 8 <= buf.length) {
      const brand = buf.toString('ascii', ftypIdx + 4, ftypIdx + 8);
      result.majorBrand = brand;
      result.isMp4 = brand !== 'qt  ';
    }
  }

  const moovIdx = buf.indexOf(Buffer.from('moov', 'ascii'));
  if (moovIdx >= 4) {
    result.hasMoov = true;
    // Extract duration from mvhd if present
    const mvhdIdx = buf.indexOf(Buffer.from('mvhd', 'ascii'), moovIdx);
    if (mvhdIdx >= 4 && mvhdIdx + 28 <= buf.length) {
      const version = buf[mvhdIdx + 4];
      if (version === 0 && mvhdIdx + 24 <= buf.length) {
        const timescale = buf.readUInt32BE(mvhdIdx + 16);
        const duration = buf.readUInt32BE(mvhdIdx + 20);
        if (timescale > 0 && duration > 0) {
          result.durationSeconds = Number((duration / timescale).toFixed(2));
        }
      } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
        const timescale = buf.readUInt32BE(mvhdIdx + 24);
        const durHi = buf.readUInt32BE(mvhdIdx + 28);
        const durLo = buf.readUInt32BE(mvhdIdx + 32);
        const duration = durHi * 2 ** 32 + durLo;
        if (timescale > 0 && duration > 0) {
          result.durationSeconds = Number((duration / timescale).toFixed(2));
        }
      }
    }

    // Extract video dimensions from tkhd box (width & height are 16.16 fixed point at end of tkhd)
    let searchPos = moovIdx;
    while (searchPos < buf.length - 8) {
      const tkhdIdx = buf.indexOf(Buffer.from('tkhd', 'ascii'), searchPos);
      if (tkhdIdx < 4) break;
      const version = buf[tkhdIdx + 4];
      const widthOffset = version === 1 ? tkhdIdx + 92 : tkhdIdx + 80;
      if (widthOffset + 8 <= buf.length) {
        const w = buf.readUInt32BE(widthOffset) >>> 16;
        const h = buf.readUInt32BE(widthOffset + 4) >>> 16;
        if (w > 0 && h > 0 && w <= 8192 && h <= 8192) {
          result.width = w;
          result.height = h;
          break;
        }
      }
      searchPos = tkhdIdx + 4;
    }

    // Detect video codec FourCC inside stsd
    const videoCodecs: Array<[string, string]> = [
      ['avc1', 'h264'],
      ['avc3', 'h264'],
      ['hvc1', 'hevc'],
      ['hev1', 'hevc'],
      ['vp09', 'vp9'],
      ['av01', 'av1'],
      ['mp4v', 'mpeg4'],
    ];
    for (const [fourcc, label] of videoCodecs) {
      if (buf.indexOf(Buffer.from(fourcc, 'ascii'), moovIdx) !== -1) {
        result.videoCodec = label;
        break;
      }
    }

    // Detect audio codec FourCC inside stsd
    const audioCodecs: Array<[string, string]> = [
      ['mp4a', 'aac'],
      ['Opus', 'opus'],
      ['ac-3', 'ac3'],
      ['ec-3', 'eac3'],
      ['fLaC', 'flac'],
      ['alac', 'alac'],
    ];
    for (const [fourcc, label] of audioCodecs) {
      if (buf.indexOf(Buffer.from(fourcc, 'ascii'), moovIdx) !== -1) {
        result.audioCodec = label;
        break;
      }
    }

    // Estimate FPS from video track mdhd + stts if available
    const vmhdIdx = buf.indexOf(Buffer.from('vmhd', 'ascii'), moovIdx);
    if (vmhdIdx > moovIdx) {
      // Find nearest mdhd before vmhd
      let lastMdhd = -1;
      let p = moovIdx;
      while (p < vmhdIdx) {
        const idx = buf.indexOf(Buffer.from('mdhd', 'ascii'), p);
        if (idx === -1 || idx >= vmhdIdx) break;
        lastMdhd = idx;
        p = idx + 4;
      }
      const sttsIdx = buf.indexOf(Buffer.from('stts', 'ascii'), vmhdIdx);
      if (lastMdhd > 0 && sttsIdx > vmhdIdx && sttsIdx + 20 <= buf.length) {
        const mdhdVersion = buf[lastMdhd + 4];
        const timescaleOffset = mdhdVersion === 1 ? lastMdhd + 24 : lastMdhd + 16;
        if (timescaleOffset + 4 <= buf.length) {
          const timescale = buf.readUInt32BE(timescaleOffset);
          const entryCount = buf.readUInt32BE(sttsIdx + 8);
          if (timescale > 0 && entryCount >= 1) {
            const sampleDelta = buf.readUInt32BE(sttsIdx + 16);
            if (sampleDelta > 0) {
              const computedFps = timescale / sampleDelta;
              if (computedFps >= 5 && computedFps <= 240) {
                result.fps = Number(computedFps.toFixed(2));
              }
            }
          }
        }
      }
    }
  }

  return result;
}

/**
 * Validates an Instagram Reels media asset and its R2 presigned HTTPS URL before container creation.
 *
 * CRITICAL SIGV4 RULE:
 * Presigned URLs generated with GetObjectCommand are signed strictly for HTTP GET.
 * Probing a GET-signed URL with HTTP HEAD causes Cloudflare R2 to return HTTP 403
 * (SignatureDoesNotMatch). Therefore, this validator ALWAYS probes using HTTP GET
 * with a lightweight Range header (bytes=0-65535) matching the signed HTTP method.
 */
export async function validateVideoForInstagram(params: {
  media: MediaAssetValidationInput;
  videoUrl: string;
  signedMethod?: 'GET' | 'HEAD';
  expectedUrlExpiresInSeconds?: number | null;
  urlExpiresAt?: string | null;
  skipNetworkProbe?: boolean;
  allowInsecureHttpForTest?: boolean;
}): Promise<VideoValidationReport> {
  const { media, videoUrl } = params;
  const signedMethod: 'GET' | 'HEAD' = params.signedMethod || 'GET';
  const errors: VideoValidationIssue[] = [];
  const warnings: string[] = [];

  const fileSizeBytes = Number(media.file_size_bytes || 0);
  const declaredMime = (media.mime_type || '').split(';')[0].trim().toLowerCase();
  const filename = (media.original_filename || media.object_key || '').toLowerCase();

  let contentType: string | null = declaredMime || null;
  let urlReachable = false;
  let urlHttpStatus: number | null = null;
  let remoteContentLength: number | null = null;
  let mp4Info: Mp4BoxInfo | null = null;
  let probeHttpMethod: 'GET' | 'HEAD' | null = null;
  let r2ErrorCode: string | null = null;

  // 1. Validate URL format and presigned TTL
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(videoUrl);
  } catch {
    parsedUrl = null;
  }

  const allowedProtocol =
    parsedUrl &&
    (parsedUrl.protocol === 'https:' ||
      (params.allowInsecureHttpForTest && parsedUrl.protocol === 'http:'));

  if (!allowedProtocol) {
    errors.push({
      code: 'IG_INVALID_MEDIA_URL',
      field: 'videoUrl',
      message: 'URL media untuk Instagram Reels harus menggunakan HTTPS publik yang valid (Cloudflare R2).',
      transient: false,
    });
  }

  const inspectedTtl = inspectPresignedUrlRemainingSeconds(videoUrl);
  const effectiveTtl = inspectedTtl ?? params.expectedUrlExpiresInSeconds ?? null;
  const resolvedUrlExpiresAt =
    params.urlExpiresAt ||
    (effectiveTtl !== null ? new Date(Date.now() + effectiveTtl * 1000).toISOString() : null);

  if (effectiveTtl !== null && effectiveTtl <= 0) {
    errors.push({
      code: 'IG_MEDIA_URL_EXPIRED',
      field: 'videoUrl',
      message: 'Presigned URL Cloudflare R2 sudah kedaluwarsa sebelum dikirim ke Instagram.',
      transient: true,
    });
  } else if (effectiveTtl !== null && effectiveTtl < IG_REELS_MIN_URL_TTL_SECONDS) {
    errors.push({
      code: 'IG_MEDIA_URL_EXPIRING_TOO_SOON',
      field: 'videoUrl',
      message: `Masa berlaku presigned URL R2 terlalu singkat (${effectiveTtl} detik; minimum ${IG_REELS_MIN_URL_TTL_SECONDS} detik) untuk proses unduh & transcode Instagram.`,
      transient: true,
    });
  }

  // 2. Validate declared container / MIME / extension
  if (declaredMime && declaredMime !== 'video/mp4') {
    errors.push({
      code: 'IG_UNSUPPORTED_CONTAINER',
      field: 'mime_type',
      message: `Format MIME "${declaredMime}" tidak didukung untuk Instagram Reels. Gunakan kontainer MP4 (video/mp4) dengan codec H.264 & AAC.`,
      transient: false,
    });
  } else if (filename && !filename.endsWith('.mp4') && !filename.endsWith('.m4v')) {
    warnings.push(`Ekstensi file "${filename}" bukan .mp4; pastikan kontainer tetap MP4 H.264/AAC.`);
  }

  // 3. Probe R2 URL accessibility, Content-Type, and MP4 header boxes via HTTP GET Range request
  //    (NEVER use HTTP HEAD on a GET-signed SigV4 URL — Cloudflare R2 rejects HEAD with HTTP 403!)
  if (!params.skipNetworkProbe && allowedProtocol && !(effectiveTtl !== null && effectiveTtl <= 0)) {
    probeHttpMethod = signedMethod;
    try {
      const probeResp = await fetch(videoUrl, {
        method: probeHttpMethod,
        headers: probeHttpMethod === 'GET' ? { Range: 'bytes=0-65535' } : undefined,
        signal: AbortSignal.timeout(12_000),
      });
      urlHttpStatus = probeResp.status;

      if (!probeResp.ok && probeResp.status !== 206) {
        const errBody = await probeResp.text().catch(() => '');
        const classified = classifyR2SignedUrlHttpError({
          httpStatus: probeResp.status,
          responseBody: errBody,
          requestMethod: probeHttpMethod,
          signedMethod,
          urlRemainingSeconds: effectiveTtl,
        });
        r2ErrorCode = classified.r2ErrorCode;
        errors.push({
          code: classified.code,
          field: 'videoUrl',
          message: classified.message,
          transient: classified.transient,
          actionRequired: classified.actionRequired,
        });
      } else {
        urlReachable = true;
        const hdrContentType = (probeResp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (hdrContentType) {
          contentType = hdrContentType;
          if (hdrContentType !== 'video/mp4' && hdrContentType !== 'application/octet-stream') {
            errors.push({
              code: 'IG_INVALID_CONTENT_TYPE',
              field: 'content_type',
              message: `Header Content-Type dari Cloudflare R2 adalah "${hdrContentType}". Instagram Reels memerlukan "video/mp4".`,
              transient: false,
            });
          } else if (hdrContentType === 'application/octet-stream') {
            warnings.push('Header Content-Type R2 adalah application/octet-stream; disarankan video/mp4.');
          }
        }

        const rangeTotal = parseTotalSizeFromContentRange(probeResp.headers.get('content-range'));
        const hdrLen = Number(probeResp.headers.get('content-length') || 0);
        if (rangeTotal && rangeTotal > 0) {
          remoteContentLength = rangeTotal;
        } else if (probeResp.status === 200 && Number.isFinite(hdrLen) && hdrLen > 0) {
          remoteContentLength = hdrLen;
        }

        // Inspect MP4 header atoms directly from the GET Range response (single round-trip!)
        if (probeHttpMethod === 'GET') {
          try {
            const firstChunk = await readBoundedResponseBytes(probeResp, 65536);
            if (firstChunk.byteLength >= 12) {
              mp4Info = parseMp4HeaderInfo(firstChunk);

              // If moov atom is placed at the tail of the file (non-faststart MP4), probe last 128KB too
              const totalSize = remoteContentLength || fileSizeBytes;
              if (!mp4Info.hasMoov && totalSize > 65536) {
                const tailStart = Math.max(65536, totalSize - 131072);
                const tailResp = await fetch(videoUrl, {
                  method: 'GET',
                  headers: { Range: `bytes=${tailStart}-${totalSize - 1}` },
                  signal: AbortSignal.timeout(10_000),
                }).catch(() => null);
                if (tailResp && (tailResp.ok || tailResp.status === 206)) {
                  const tailBuf = await readBoundedResponseBytes(tailResp, 131072);
                  const tailInfo = parseMp4HeaderInfo(tailBuf);
                  mp4Info = {
                    ...mp4Info,
                    hasMoov: mp4Info.hasMoov || tailInfo.hasMoov,
                    videoCodec: mp4Info.videoCodec || tailInfo.videoCodec,
                    audioCodec: mp4Info.audioCodec || tailInfo.audioCodec,
                    width: mp4Info.width || tailInfo.width,
                    height: mp4Info.height || tailInfo.height,
                    fps: mp4Info.fps || tailInfo.fps,
                    durationSeconds: mp4Info.durationSeconds || tailInfo.durationSeconds,
                  };
                }
              }
            }
          } catch {
            // Non-fatal if MP4 header inspection cannot parse partial body
          }
        }
      }
    } catch (err) {
      errors.push({
        code: 'IG_MEDIA_URL_UNREACHABLE',
        field: 'videoUrl',
        message: `Gagal memeriksa aksesibilitas URL media Cloudflare R2 (${probeHttpMethod}): ${err instanceof Error ? err.message : 'timeout jaringan'}.`,
        transient: true,
      });
    }
  } else if (params.skipNetworkProbe) {
    urlReachable = true;
  }

  // 4. Validate MP4 structure & codecs if probed
  if (mp4Info) {
    if (mp4Info.majorBrand && !mp4Info.isMp4) {
      errors.push({
        code: 'IG_UNSUPPORTED_CONTAINER',
        field: 'container',
        message: `Kontainer video terdeteksi "${mp4Info.majorBrand}" (bukan MP4 standar). Konversi ulang ke MP4 (H.264 + AAC).`,
        transient: false,
      });
    }
    if (mp4Info.videoCodec && mp4Info.videoCodec !== 'h264') {
      errors.push({
        code: 'IG_UNSUPPORTED_VIDEO_CODEC',
        field: 'video_codec',
        message: `Codec video terdeteksi "${mp4Info.videoCodec.toUpperCase()}". Instagram Reels memerlukan codec video H.264 (avc1).`,
        transient: false,
      });
    }
    if (mp4Info.audioCodec && mp4Info.audioCodec !== 'aac') {
      errors.push({
        code: 'IG_UNSUPPORTED_AUDIO_CODEC',
        field: 'audio_codec',
        message: `Codec audio terdeteksi "${mp4Info.audioCodec.toUpperCase()}". Instagram Reels memerlukan codec audio AAC (mp4a).`,
        transient: false,
      });
    }
    if (!mp4Info.hasMoov && mp4Info.majorBrand) {
      warnings.push('Atom moov tidak ditemukan di awal/akhir file; aktifkan -movflags +faststart agar Instagram memproses lebih cepat.');
    }
  }

  // 5. Validate File Size
  const effectiveSize = remoteContentLength || fileSizeBytes;
  if (effectiveSize <= 0) {
    errors.push({
      code: 'IG_EMPTY_MEDIA_FILE',
      field: 'file_size_bytes',
      message: 'Ukuran file video kosong (0 byte). Unggah ulang video sebelum publikasi.',
      transient: false,
    });
  } else if (effectiveSize > IG_REELS_MAX_FILE_SIZE_BYTES) {
    const mb = (effectiveSize / (1024 * 1024)).toFixed(1);
    errors.push({
      code: 'IG_FILE_TOO_LARGE',
      field: 'file_size_bytes',
      message: `Ukuran video ${mb} MB melebihi batas maksimum Instagram Reels API (300 MB).`,
      transient: false,
    });
  }

  // 6. Validate Duration
  const durationSeconds =
    media.duration_seconds !== null && media.duration_seconds !== undefined
      ? Number(media.duration_seconds)
      : mp4Info?.durationSeconds ?? null;

  if (durationSeconds !== null && Number.isFinite(durationSeconds)) {
    if (durationSeconds < IG_REELS_MIN_DURATION_SECONDS) {
      errors.push({
        code: 'IG_DURATION_TOO_SHORT',
        field: 'duration_seconds',
        message: `Durasi video ${durationSeconds} detik terlalu pendek. Instagram Reels memerlukan durasi minimal ${IG_REELS_MIN_DURATION_SECONDS} detik.`,
        transient: false,
      });
    } else if (durationSeconds > IG_REELS_MAX_DURATION_SECONDS) {
      errors.push({
        code: 'IG_DURATION_TOO_LONG',
        field: 'duration_seconds',
        message: `Durasi video ${Math.round(durationSeconds)} detik melebihi batas maksimum Instagram Reels (${IG_REELS_MAX_DURATION_SECONDS} detik / 15 menit).`,
        transient: false,
      });
    }
  }

  // 7. Validate Resolution & Aspect Ratio
  const width =
    media.width !== null && media.width !== undefined ? Number(media.width) : mp4Info?.width ?? null;
  const height =
    media.height !== null && media.height !== undefined ? Number(media.height) : mp4Info?.height ?? null;
  const aspectRatio = width && height ? Number((width / height).toFixed(4)) : null;

  if (width !== null && height !== null) {
    if (width > IG_REELS_MAX_WIDTH) {
      errors.push({
        code: 'IG_UNSUPPORTED_RESOLUTION',
        field: 'resolution',
        message: `Lebar video ${width}px melebihi batas maksimum Instagram Reels (${IG_REELS_MAX_WIDTH}px). Gunakan resolusi seperti 1080x1920.`,
        transient: false,
      });
    } else if (width < 320 || height < 320) {
      errors.push({
        code: 'IG_UNSUPPORTED_RESOLUTION',
        field: 'resolution',
        message: `Resolusi video ${width}x${height} terlalu kecil untuk Instagram Reels (minimal 540x960 disarankan).`,
        transient: false,
      });
    }

    if (aspectRatio !== null && (aspectRatio < 0.01 || aspectRatio > 10)) {
      errors.push({
        code: 'IG_UNSUPPORTED_ASPECT_RATIO',
        field: 'aspect_ratio',
        message: `Rasio aspek video ${width}x${height} (${aspectRatio}) tidak didukung oleh Instagram Reels (disarankan 9:16).`,
        transient: false,
      });
    } else if (aspectRatio !== null && Math.abs(aspectRatio - 9 / 16) > 0.15) {
      warnings.push(`Rasio aspek ${width}x${height} bukan 9:16; Instagram dapat melakukan cropping pada feed Reels.`);
    }
  }

  // 8. Validate Frame Rate
  const fps = mp4Info?.fps ?? null;
  if (fps !== null && (fps < IG_REELS_MIN_FPS || fps > IG_REELS_MAX_FPS)) {
    errors.push({
      code: 'IG_UNSUPPORTED_FRAME_RATE',
      field: 'fps',
      message: `Frame rate video ${fps} fps di luar rentang Instagram Reels (${IG_REELS_MIN_FPS}–${IG_REELS_MAX_FPS} fps).`,
      transient: false,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    details: {
      container: mp4Info?.isMp4 ? 'mp4' : declaredMime === 'video/mp4' ? 'mp4' : declaredMime || null,
      majorBrand: mp4Info?.majorBrand ?? null,
      videoCodec: mp4Info?.videoCodec ?? null,
      audioCodec: mp4Info?.audioCodec ?? null,
      width,
      height,
      aspectRatio,
      fps,
      durationSeconds,
      fileSizeBytes: effectiveSize,
      contentType,
      urlReachable,
      urlHttpStatus,
      urlExpiresInSeconds: effectiveTtl,
      urlExpiresAt: resolvedUrlExpiresAt,
      probeHttpMethod,
      signedHttpMethod: signedMethod,
      r2ErrorCode,
      processingStage: 'preflight_media_url_validation',
      sanitizedUrl: sanitizeSignedUrlForLogs(videoUrl),
    },
  };
}
