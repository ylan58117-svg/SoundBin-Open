'use strict';

/**
 * Zero-dependency audio inspection.
 *
 * Handles the formats a sound designer actually keeps on disk:
 *   - WAV / BWF / RF64 (PCM 8/16/24/32, IEEE float 32/64)
 *   - AIFF / AIFC  (PCM; AIFC is transcoded to a temp WAV for the player,
 *                   because Chromium cannot decode AIFF)
 *   - anything else that Chromium can decode (mp3, flac, ogg, m4a) is
 *     reported as "browser-decodable" and the renderer computes its peaks.
 *
 * Two jobs:
 *   inspect(filePath)  -> metadata + exact PCM location
 *   peaks(filePath)    -> min/max envelope, computed by streaming the PCM
 *                         (never loads the whole file into RAM)
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

// Envelope resolution. 320 bins/second is smooth enough to look like a real
// waveform on a 4K display while keeping a 10-minute file at ~380 KB.
const PEAK_BINS_PER_SECOND = 320;

const HEAD_READ = 1024 * 1024; // plenty for fmt/data/COMM before the payload

const AUDIO_EXTS = new Set([
  '.wav', '.wave', '.bwf', '.rf64', '.w64',
  '.aif', '.aiff', '.aifc',
  '.mp3', '.flac', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.mp4',
  '.caf', '.sd2', '.amb', '.wv', '.ape', '.aac', '.au', '.wma'
]);

// Extensions Chromium's audio pipeline can decode natively.
const DECODABLE_EXTS = new Set([
  '.wav', '.wave', '.bwf', '.mp3', '.flac', '.ogg', '.oga', '.opus',
  '.m4a', '.aac', '.mp4'
]);

function isAudioExt(p) {
  return AUDIO_EXTS.has(path.extname(p).toLowerCase());
}

function isDecodableExt(p) {
  return DECODABLE_EXTS.has(path.extname(p).toLowerCase());
}

function isGhostAudioFile(p) {
  const base = path.basename(String(p || ''));
  return !base || base.startsWith('._');
}

const UTF8_FATAL_DEC = new TextDecoder('utf-8', { fatal: true });
let GB18030_DEC = null;
try { GB18030_DEC = new TextDecoder('gb18030'); } catch { GB18030_DEC = null; }

/** 优先严格 UTF-8 合法性校验，回退 GB18030，最后 Latin-1 */
function decodeMetaBytes(buf, start = 0, len = buf.length - start) {
  const from = Math.max(0, start | 0);
  const to = Math.min(buf.length, from + Math.max(0, len | 0));
  if (to <= from) return '';
  let end = to;
  while (end > from && buf[end - 1] === 0) end--;
  if (end <= from) return '';
  const slice = buf.subarray(from, end);
  try {
    return UTF8_FATAL_DEC.decode(slice);
  } catch { /* fallback below */ }
  if (GB18030_DEC) {
    try {
      const s = GB18030_DEC.decode(slice);
      if (s && !s.includes('\uFFFD')) return s;
    } catch { /* fallback to latin1 */ }
  }
  return slice.toString('latin1');
}

/** 校验 PCM 解码参数，防止畸形头导致 ERR_BUFFER_OUT_OF_BOUNDS / Buffer.allocUnsafe(NaN) / 数十 GB OOM */
function validatePcmForDecode(pcm) {
  if (!pcm || typeof pcm !== 'object') return null;
  const sampleRate = Number(pcm.sampleRate);
  const channels = Number(pcm.channels);
  const blockAlign = Number(pcm.blockAlign);
  const dataOffset = Number(pcm.dataOffset);
  const dataSize = Number(pcm.dataSize);
  const isFloat = !!pcm.isFloat;
  if (!Number.isFinite(sampleRate) || sampleRate < 100 || sampleRate > 10000000) return null;
  if (!Number.isInteger(channels) || channels < 1 || channels > 64) return null;
  if (!Number.isInteger(blockAlign) || blockAlign < channels || blockAlign > channels * 16) return null;
  if (blockAlign % channels !== 0) return null;
  const bytesPerSample = blockAlign / channels;
  if (isFloat) {
    if (bytesPerSample !== 4 && bytesPerSample !== 8) return null;
  } else if (bytesPerSample !== 1 && bytesPerSample !== 2 && bytesPerSample !== 3 && bytesPerSample !== 4) {
    return null;
  }
  if (!Number.isFinite(dataOffset) || dataOffset < 0) return null;
  if (!Number.isFinite(dataSize) || dataSize < blockAlign) return null;
  const maxFrames = Math.floor(dataSize / blockAlign);
  if (!Number.isFinite(maxFrames) || maxFrames <= 0) return null;
  const rawFrames = Number(pcm.frames);
  const frames = (Number.isFinite(rawFrames) && rawFrames > 0) ? Math.min(Math.floor(rawFrames), maxFrames) : maxFrames;
  if (frames <= 0) return null;
  return {
    sampleRate,
    channels,
    blockAlign,
    bytesPerSample,
    dataOffset: Math.floor(dataOffset),
    dataSize: Math.min(Math.floor(dataSize), frames * blockAlign),
    frames,
    isFloat,
    bigEndian: !!pcm.bigEndian
  };
}

/** 全生命周期保持 error 常驻监听的安全流写入器（防 ENOSPC / EBUSY / EACCES 触发未捕获异常炸毁主进程） */
function createSafeFileWriter(destPath) {
  const out = fs.createWriteStream(destPath);
  let fatalErr = null;
  let closed = false;
  const waiters = new Set();

  const onError = (err) => {
    if (!fatalErr) fatalErr = err || new Error('write-stream-error');
    for (const w of waiters) w.reject(fatalErr);
    waiters.clear();
  };
  out.on('error', onError);
  out.once('close', () => { closed = true; });

  function write(chunk) {
    if (fatalErr) return Promise.reject(fatalErr);
    if (closed || out.destroyed) return Promise.reject(new Error('write-stream-closed'));
    let ok = false;
    try {
      ok = out.write(chunk);
    } catch (err) {
      onError(err);
      return Promise.reject(fatalErr);
    }
    if (ok) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (fatalErr) return reject(fatalErr);
      const entry = {
        reject: (e) => {
          out.removeListener('drain', onDrain);
          out.removeListener('close', onClose);
          reject(e);
        }
      };
      const onDrain = () => {
        waiters.delete(entry);
        out.removeListener('close', onClose);
        if (fatalErr) reject(fatalErr);
        else resolve();
      };
      const onClose = () => {
        waiters.delete(entry);
        out.removeListener('drain', onDrain);
        reject(fatalErr || new Error('write-stream-closed'));
      };
      waiters.add(entry);
      out.once('drain', onDrain);
      out.once('close', onClose);
    });
  }

  function finish() {
    if (fatalErr) return Promise.reject(fatalErr);
    return new Promise((resolve, reject) => {
      if (fatalErr) return reject(fatalErr);
      const entry = {
        reject: (e) => {
          out.removeListener('finish', onFinish);
          out.removeListener('close', onClose);
          reject(e);
        }
      };
      const onFinish = () => {
        waiters.delete(entry);
        out.removeListener('close', onClose);
        if (fatalErr) reject(fatalErr);
        else resolve();
      };
      const onClose = () => {
        waiters.delete(entry);
        out.removeListener('finish', onFinish);
        if (fatalErr) reject(fatalErr);
        else resolve();
      };
      waiters.add(entry);
      out.once('finish', onFinish);
      out.once('close', onClose);
      try {
        out.end();
      } catch (err) {
        onError(err);
      }
    });
  }

  async function abortAndCleanup() {
    try { out.destroy(); } catch { /* ignore */ }
    await new Promise((r) => setImmediate(r));
    await fsp.unlink(destPath).catch(() => {});
  }

  return { write, finish, abortAndCleanup, getError: () => fatalErr };
}

// ---------------------------------------------------------------------------
// 80-bit IEEE extended float (AIFF sample rate field)
// ---------------------------------------------------------------------------
function readFloat80(buf, off) {
  if (off + 10 > buf.length) return 0;
  const expon = ((buf[off] << 8) | buf[off + 1]) & 0x7fff;
  const hi = buf.readUInt32BE(off + 2);
  const lo = buf.readUInt32BE(off + 6);
  if (expon === 0 && hi === 0 && lo === 0) return 0;
  const sign = (buf[off] & 0x80) ? -1 : 1;
  const mant = hi * 4294967296 + lo;
  return sign * mant * Math.pow(2, expon - 16446);
}

// ---------------------------------------------------------------------------
// WAV / BWF / RF64
// ---------------------------------------------------------------------------
// WAVEFORMATEXTENSIBLE 的声道掩码位。顺序按位从低到高，和文件里的
// 交错顺序一致，所以波形泳道也按这个顺序标。
const WAV_CHANNEL_BITS = [
  [0x00001, 'L'], [0x00002, 'R'], [0x00004, 'C'], [0x00008, 'LFE'],
  [0x00010, 'Lb'], [0x00020, 'Rb'], [0x00040, 'Lc'], [0x00080, 'Rc'],
  [0x00100, 'Cb'], [0x00200, 'Ls'], [0x00400, 'Rs'], [0x00800, 'Tc'],
  [0x01000, 'Tfl'], [0x02000, 'Tfc'], [0x04000, 'Tfr'],
  [0x08000, 'Tbl'], [0x10000, 'Tbc'], [0x20000, 'Tbr']
];

function layoutName(count, labels) {
  if (labels && labels.length === 6) return '5.1';
  if (labels && labels.length === 8) return '7.1';
  if (count === 1) return 'Mono';
  if (count === 2) return 'Stereo';
  if (count === 4) return 'Quad';
  return count + 'ch';
}

/**
 * 把声道掩码翻译成泳道标签。没有掩码时按声道数做保守推断；
 * 数量对不上（例如 6 声道但掩码只有 2 位）就补 C1..Cn，不假装认识。
 */
function channelLayout(channels, mask) {
  const n = Math.max(1, Math.min(32, Number(channels) || 1));
  const labels = [];
  if (mask) {
    for (const [bit, label] of WAV_CHANNEL_BITS) {
      if ((mask & bit) && labels.length < n) labels.push(label);
    }
  }
  if (!labels.length) {
    if (n === 1) labels.push('M');
    else if (n === 2) labels.push('L', 'R');
    else if (n === 3) labels.push('L', 'R', 'C');
    else if (n === 4) labels.push('L', 'R', 'Ls', 'Rs');
    else if (n === 5) labels.push('L', 'R', 'C', 'Ls', 'Rs');
    else if (n === 6) labels.push('L', 'R', 'C', 'LFE', 'Lb', 'Rb');
    else if (n === 7) labels.push('L', 'R', 'C', 'LFE', 'Cb', 'Ls', 'Rs');
    else if (n === 8) labels.push('L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs');
  }
  while (labels.length < n) labels.push('C' + (labels.length + 1));
  labels.length = n;
  return { name: layoutName(n, labels), labels };
}

function parseFmtChunk(buf, off, size) {
  if (size < 16 || off + 16 > buf.length) return null;
  const audioFormat = buf.readUInt16LE(off);
  const channels = buf.readUInt16LE(off + 2);
  const sampleRate = buf.readUInt32LE(off + 4);
  const byteRate = buf.readUInt32LE(off + 8);
  const blockAlign = buf.readUInt16LE(off + 12);
  const containerBits = buf.readUInt16LE(off + 14);

  let subFormat = audioFormat;
  let bitsPerSample = containerBits;
  let channelMask = 0;

  if (audioFormat === 0xfffe && size >= 40 && off + 40 <= buf.length) {
    bitsPerSample = buf.readUInt16LE(off + 18) || containerBits;
    channelMask = buf.readUInt32LE(off + 20);
    subFormat = buf.readUInt16LE(off + 24); // first 2 bytes of the SubFormat GUID
  }

  let codec;
  switch (subFormat) {
    case 1: codec = 'PCM'; break;
    case 3: codec = 'Float'; break;
    case 6: codec = 'A-law'; break;
    case 7: codec = 'µ-law'; break;
    case 0x55: codec = 'MP3'; break;
    case 0x2000: codec = 'AC-3'; break;
    case 0x0002: codec = 'MS ADPCM'; break;
    default: codec = 'codec 0x' + subFormat.toString(16).toUpperCase();
  }

  return {
    audioFormat, subFormat, codec, channels, sampleRate, byteRate,
    blockAlign, bitsPerSample, containerBits, channelMask
  };
}

function buildWavPcmResult(riff, fmt, dataOffset, rawDataSize, fileSize, isBWF, hasIXML) {
  if (!fmt || dataOffset < 0 || dataOffset > fileSize) return null;
  const isFloat = fmt.subFormat === 3;
  const isIntPcm = fmt.subFormat === 1;
  if (!isIntPcm && !isFloat) {
    return {
      kind: 'unsupported',
      reason: 'compressed-wav',
      container: riff === 'RF64' ? 'RF64' : (riff === 'BW64' ? 'BW64' : (riff === 'W64' ? 'W64' : 'WAV')),
      codec: fmt.codec,
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitDepth: fmt.bitsPerSample,
      duration: 0
    };
  }
  if (!Number.isFinite(fmt.sampleRate) || fmt.sampleRate < 100 || fmt.sampleRate > 10000000) {
    return { kind: 'malformed', reason: 'invalid-sample-rate' };
  }
  if (!Number.isInteger(fmt.channels) || fmt.channels < 1 || fmt.channels > 64) {
    return { kind: 'malformed', reason: 'invalid-channels' };
  }
  const effectiveBits = fmt.containerBits || fmt.bitsPerSample;
  if (isFloat && effectiveBits !== 32 && effectiveBits !== 64) {
    return { kind: 'malformed', reason: 'invalid-float-bits' };
  }
  if (isIntPcm && (effectiveBits < 1 || effectiveBits > 32)) {
    return { kind: 'malformed', reason: 'invalid-pcm-bits' };
  }
  const bytesPerSample = Math.ceil(effectiveBits / 8);
  const expectedBlock = bytesPerSample * fmt.channels;
  const blockAlign = fmt.blockAlign || expectedBlock;
  if (!Number.isInteger(blockAlign) || blockAlign !== expectedBlock) {
    return { kind: 'malformed', reason: 'invalid-block-align' };
  }
  const availBytes = Math.max(0, fileSize - dataOffset);
  const dataSize = Math.max(0, Math.min(Number(rawDataSize) || 0, availBytes));
  const frames = blockAlign > 0 ? Math.floor(dataSize / blockAlign) : 0;
  const container = riff === 'RF64' ? 'RF64' : (riff === 'BW64' ? 'BW64' : (riff === 'W64' ? 'W64' : 'WAV'));

  return {
    kind: 'pcm',
    container,
    codec: fmt.codec,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitDepth: fmt.bitsPerSample || effectiveBits,
    containerBits: effectiveBits,
    frames,
    duration: fmt.sampleRate > 0 ? frames / fmt.sampleRate : 0,
    dataOffset,
    dataSize: frames * blockAlign,
    blockAlign,
    isFloat,
    bigEndian: false,
    isBWF,
    hasIXML,
    layout: channelLayout(fmt.channels, fmt.channelMask),
    nativePlayback: container !== 'W64' && (fmt.subFormat === 1 || fmt.subFormat === 3)
  };
}

function parseWav(buf, fileSize) {
  if (buf.length < 12) return null;
  const riff = buf.toString('latin1', 0, 4);
  if (riff !== 'RIFF' && riff !== 'RF64' && riff !== 'BW64') return null;
  if (buf.toString('latin1', 8, 12) !== 'WAVE') return null;

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  let ds64DataSize = 0;
  let isBWF = false;
  let hasIXML = false;

  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;

    if (id === 'ds64' && body + 24 <= buf.length) {
      ds64DataSize = Number(buf.readBigUInt64LE(body + 8));
    } else if (id === 'fmt ') {
      if (body + Math.min(size, 40) > buf.length) return null; // need file seek
      fmt = parseFmtChunk(buf, body, Math.min(size, buf.length - body));
    } else if (id === 'bext') {
      isBWF = true;
    } else if (id === 'iXML' || id === 'ixml') {
      hasIXML = true;
    } else if (id === 'data') {
      dataOffset = body;
      if (size === 0xffffffff || size === 0) {
        dataSize = ds64DataSize > 0 ? ds64DataSize : Math.max(0, fileSize - body);
      } else {
        dataSize = size;
      }
      break;
    }

    if (size === 0xffffffff) break;
    const nextOff = body + size + (size & 1);
    if (nextOff <= off) break;
    off = nextOff;
  }

  if (!fmt || dataOffset < 0) return null;
  return buildWavPcmResult(riff, fmt, dataOffset, dataSize, fileSize, isBWF, hasIXML);
}

/** 支持跳过 >1MB 封面/XMP/JUNK 块的流式 WAV/BWF/RF64 块寻道解析 */
async function parseWavFromFile(fh, fileSize) {
  if (fileSize < 12) return null;
  const h12 = Buffer.alloc(12);
  if (await readAt(fh, h12, 0, 12, 0) < 12) return null;
  const riff = h12.toString('latin1', 0, 4);
  if (riff !== 'RIFF' && riff !== 'RF64' && riff !== 'BW64') return null;
  if (h12.toString('latin1', 8, 12) !== 'WAVE') return null;

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  let ds64DataSize = 0;
  let isBWF = false;
  let hasIXML = false;

  const chHdr = Buffer.alloc(8);
  let off = 12;
  let guard = 0;
  while (off + 8 <= fileSize && guard++ < 512) {
    if (await readAt(fh, chHdr, 0, 8, off) < 8) break;
    const id = chHdr.toString('latin1', 0, 4);
    const size = chHdr.readUInt32LE(4);
    const body = off + 8;

    if (id === 'ds64' && size >= 24 && size <= 65536 && body + 24 <= fileSize) {
      const b = Buffer.alloc(Math.min(size, 64));
      if (await readAt(fh, b, 0, b.length, body) >= 24) {
        ds64DataSize = Number(b.readBigUInt64LE(8));
      }
    } else if (id === 'fmt ' && size >= 16 && size <= 65536 && body + 16 <= fileSize) {
      const b = Buffer.alloc(Math.min(size, 64));
      const got = await readAt(fh, b, 0, b.length, body);
      fmt = parseFmtChunk(b, 0, got);
    } else if (id === 'bext') {
      isBWF = true;
    } else if (id === 'iXML' || id === 'ixml') {
      hasIXML = true;
    } else if (id === 'data') {
      dataOffset = body;
      if (size === 0xffffffff || size === 0) {
        dataSize = ds64DataSize > 0 ? ds64DataSize : Math.max(0, fileSize - body);
      } else {
        dataSize = size;
      }
      break;
    }

    if (size === 0xffffffff) break;
    const nextOff = body + size + (size & 1);
    if (nextOff <= off || nextOff > fileSize) break;
    off = nextOff;
  }

  if (!fmt || dataOffset < 0) return null;
  return buildWavPcmResult(riff, fmt, dataOffset, dataSize, fileSize, isBWF, hasIXML);
}

// ---------------------------------------------------------------------------
// Sony Wave64 (.w64) 16-byte GUID container
// ---------------------------------------------------------------------------
const W64_GUID_RIFF = Buffer.from('726966662e91cf11a5d628db04c10000', 'hex');
const W64_GUID_WAVE = Buffer.from('77617665f3acd3118cd100c04f8edb8a', 'hex');
const W64_GUID_FMT  = Buffer.from('666d7420f3acd3118cd100c04f8edb8a', 'hex');
const W64_GUID_DATA = Buffer.from('64617461f3acd3118cd100c04f8edb8a', 'hex');
const W64_GUID_BEXT = Buffer.from('62657874f3acd3118cd100c04f8edb8a', 'hex');

function parseW64(buf, fileSize) {
  if (buf.length < 40) return null;
  if (!buf.subarray(0, 16).equals(W64_GUID_RIFF)) return null;
  if (!buf.subarray(24, 40).equals(W64_GUID_WAVE)) return null;

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  let isBWF = false;

  let off = 40;
  let guard = 0;
  while (off + 24 <= buf.length && guard++ < 512) {
    const guid = buf.subarray(off, off + 16);
    const chunkSize = Number(buf.readBigUInt64LE(off + 16));
    if (!Number.isFinite(chunkSize) || chunkSize < 24) break;
    const body = off + 24;
    const bodySize = chunkSize - 24;

    if (guid.equals(W64_GUID_FMT)) {
      if (body + Math.min(bodySize, 40) > buf.length) return null;
      fmt = parseFmtChunk(buf, body, Math.min(bodySize, buf.length - body));
    } else if (guid.equals(W64_GUID_BEXT)) {
      isBWF = true;
    } else if (guid.equals(W64_GUID_DATA)) {
      dataOffset = body;
      dataSize = bodySize;
      break;
    }

    const padded = chunkSize + ((8 - (chunkSize % 8)) % 8);
    if (padded <= 0) break;
    off += padded;
  }

  if (!fmt || dataOffset < 0) return null;
  return buildWavPcmResult('W64', fmt, dataOffset, dataSize, fileSize, isBWF, false);
}

async function parseW64FromFile(fh, fileSize) {
  if (fileSize < 40) return null;
  const h40 = Buffer.alloc(40);
  if (await readAt(fh, h40, 0, 40, 0) < 40) return null;
  if (!h40.subarray(0, 16).equals(W64_GUID_RIFF)) return null;
  if (!h40.subarray(24, 40).equals(W64_GUID_WAVE)) return null;

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  let isBWF = false;

  const chHdr = Buffer.alloc(24);
  let off = 40;
  let guard = 0;
  while (off + 24 <= fileSize && guard++ < 512) {
    if (await readAt(fh, chHdr, 0, 24, off) < 24) break;
    const guid = chHdr.subarray(0, 16);
    const chunkSize = Number(chHdr.readBigUInt64LE(16));
    if (!Number.isFinite(chunkSize) || chunkSize < 24) break;
    const body = off + 24;
    const bodySize = chunkSize - 24;

    if (guid.equals(W64_GUID_FMT) && bodySize >= 16 && bodySize <= 65536 && body + 16 <= fileSize) {
      const b = Buffer.alloc(Math.min(bodySize, 64));
      const got = await readAt(fh, b, 0, b.length, body);
      fmt = parseFmtChunk(b, 0, got);
    } else if (guid.equals(W64_GUID_BEXT)) {
      isBWF = true;
    } else if (guid.equals(W64_GUID_DATA)) {
      dataOffset = body;
      dataSize = bodySize;
      break;
    }

    const padded = chunkSize + ((8 - (chunkSize % 8)) % 8);
    if (padded <= 0 || off + padded > fileSize) break;
    off += padded;
  }

  if (!fmt || dataOffset < 0) return null;
  return buildWavPcmResult('W64', fmt, dataOffset, dataSize, fileSize, isBWF, false);
}

// ---------------------------------------------------------------------------
// AIFF / AIFC
// ---------------------------------------------------------------------------
function buildAiffResult(formType, comm, ssnd, fileSize) {
  if (!comm || !ssnd) return null;
  if (!Number.isFinite(comm.sampleRate) || comm.sampleRate < 100 || comm.sampleRate > 10000000) {
    return { kind: 'malformed', reason: 'invalid-sample-rate' };
  }
  if (!Number.isInteger(comm.channels) || comm.channels < 1 || comm.channels > 64) {
    return { kind: 'malformed', reason: 'invalid-channels' };
  }
  // AIFC compression types that are still linear PCM.
  const pcmCompressions = new Set(['NONE', 'twos', 'sowt', 'raw ', 'in24', 'in32', 'fl32', 'FL32', 'fl64', 'FL64']);
  const isPcm = formType === 'AIFF' || pcmCompressions.has(comm.compression);
  const isFloat = comm.compression === 'fl32' || comm.compression === 'FL32' ||
                  comm.compression === 'fl64' || comm.compression === 'FL64';
  const bigEndian = comm.compression !== 'sowt';

  let bitDepth = comm.sampleSize;
  if (comm.compression === 'fl32' || comm.compression === 'FL32') bitDepth = 32;
  else if (comm.compression === 'fl64' || comm.compression === 'FL64') bitDepth = 64;

  if (isPcm) {
    if (isFloat && bitDepth !== 32 && bitDepth !== 64) {
      return { kind: 'malformed', reason: 'invalid-float-bits' };
    }
    if (!isFloat && (bitDepth < 1 || bitDepth > 32)) {
      return { kind: 'malformed', reason: 'invalid-pcm-bits' };
    }
  }

  const bytesPerSample = Math.ceil(bitDepth / 8) || 2;
  const blockAlign = bytesPerSample * comm.channels;
  if (ssnd.dataOffset < 0 || ssnd.dataOffset > fileSize) {
    return { kind: 'malformed', reason: 'invalid-ssnd-offset' };
  }
  const availDataBytes = Math.max(0, Math.min(Number(ssnd.dataSize) || 0, fileSize - ssnd.dataOffset));
  const maxFramesByFile = blockAlign > 0 ? Math.floor(availDataBytes / blockAlign) : 0;
  // 按实际文件字节钳制帧数，防 frames=0xFFFFFFFF 畸形头引发数十 GB OOM
  const clampedFrames = (comm.frames > 0 && comm.frames <= maxFramesByFile) ? comm.frames : maxFramesByFile;

  return {
    kind: isPcm ? 'pcm' : 'unsupported',
    container: formType,
    codec: isPcm ? (isFloat ? 'Float' : 'PCM') : 'AIFC ' + comm.compression,
    sampleRate: comm.sampleRate,
    channels: comm.channels,
    bitDepth,
    frames: clampedFrames,
    duration: comm.sampleRate > 0 ? clampedFrames / comm.sampleRate : 0,
    dataOffset: ssnd.dataOffset,
    dataSize: clampedFrames * blockAlign,
    blockAlign,
    isFloat,
    bigEndian,
    layout: channelLayout(comm.channels, 0),
    // Chromium cannot decode AIFF at all; we transcode to WAV on demand.
    nativePlayback: false,
    compression: comm.compression
  };
}

function parseAiff(buf, fileSize) {
  if (buf.length < 12) return null;
  if (buf.toString('latin1', 0, 4) !== 'FORM') return null;
  const formType = buf.toString('latin1', 8, 12);
  if (formType !== 'AIFF' && formType !== 'AIFC') return null;

  let comm = null;
  let ssnd = null;

  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    const body = off + 8;

    if (id === 'COMM' && size >= 18 && body + 18 <= buf.length) {
      const channels = buf.readUInt16BE(body);
      const frames = buf.readUInt32BE(body + 2);
      const sampleSize = buf.readUInt16BE(body + 6);
      const sampleRate = readFloat80(buf, body + 8);
      let compression = 'NONE';
      if (formType === 'AIFC' && size >= 22 && body + 22 <= buf.length) {
        compression = buf.toString('latin1', body + 18, body + 22);
      }
      comm = { channels, frames, sampleSize, sampleRate, compression };
    } else if (id === 'SSND' && size >= 8 && body + 8 <= buf.length) {
      const dataOffsetInSSND = buf.readUInt32BE(body);
      const blockSize = buf.readUInt32BE(body + 4);
      const dataStart = body + 8 + dataOffsetInSSND;
      const declaredPayload = Math.max(0, size - 8 - dataOffsetInSSND);
      ssnd = {
        dataOffset: dataStart,
        dataSize: Math.max(0, Math.min(declaredPayload, fileSize - dataStart)),
        blockSize
      };
      break;
    }

    const nextOff = body + size + (size & 1);
    if (nextOff <= off) break;
    off = nextOff;
  }

  return buildAiffResult(formType, comm, ssnd, fileSize);
}

async function parseAiffFromFile(fh, fileSize) {
  if (fileSize < 12) return null;
  const h12 = Buffer.alloc(12);
  if (await readAt(fh, h12, 0, 12, 0) < 12) return null;
  if (h12.toString('latin1', 0, 4) !== 'FORM') return null;
  const formType = h12.toString('latin1', 8, 12);
  if (formType !== 'AIFF' && formType !== 'AIFC') return null;

  let comm = null;
  let ssnd = null;
  const chHdr = Buffer.alloc(8);
  let off = 12;
  let guard = 0;
  while (off + 8 <= fileSize && guard++ < 512) {
    if (await readAt(fh, chHdr, 0, 8, off) < 8) break;
    const id = chHdr.toString('latin1', 0, 4);
    const size = chHdr.readUInt32BE(4);
    const body = off + 8;

    if (id === 'COMM' && size >= 18 && body + 18 <= fileSize) {
      const b = Buffer.alloc(Math.min(size, 64));
      const got = await readAt(fh, b, 0, b.length, body);
      if (got >= 18) {
        const channels = b.readUInt16BE(0);
        const frames = b.readUInt32BE(2);
        const sampleSize = b.readUInt16BE(6);
        const sampleRate = readFloat80(b, 8);
        let compression = 'NONE';
        if (formType === 'AIFC' && got >= 22) compression = b.toString('latin1', 18, 22);
        comm = { channels, frames, sampleSize, sampleRate, compression };
      }
    } else if (id === 'SSND' && size >= 8 && body + 8 <= fileSize) {
      const b = Buffer.alloc(8);
      if (await readAt(fh, b, 0, 8, body) === 8) {
        const dataOffsetInSSND = b.readUInt32BE(0);
        const blockSize = b.readUInt32BE(4);
        const dataStart = body + 8 + dataOffsetInSSND;
        const declaredPayload = Math.max(0, size - 8 - dataOffsetInSSND);
        ssnd = {
          dataOffset: dataStart,
          dataSize: Math.max(0, Math.min(declaredPayload, fileSize - dataStart)),
          blockSize
        };
      }
      break;
    }

    const nextOff = body + size + (size & 1);
    if (nextOff <= off || nextOff > fileSize) break;
    off = nextOff;
  }

  return buildAiffResult(formType, comm, ssnd, fileSize);
}

// ---------------------------------------------------------------------------
// Public: inspect a file
// ---------------------------------------------------------------------------
async function readHead(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const len = Math.min(stat.size, HEAD_READ);
    const buf = Buffer.alloc(len);
    if (len > 0) await fh.read(buf, 0, len, 0);
    return { buf, size: stat.size };
  } finally {
    await fh.close();
  }
}

/**
 * @returns {{ok:boolean, kind:'pcm'|'browser'|'unsupported', ext:string,
 *            format:string, meta:object, reason?:string}}
 */
async function inspect(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (isGhostAudioFile(filePath)) {
    return { ok: false, kind: 'unsupported', ext, reason: 'appledouble' };
  }

  let fh;
  let head;
  try {
    fh = await fsp.open(filePath, 'r');
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return { ok: false, kind: 'unsupported', ext, reason: 'empty-file' };
    }
    const len = Math.min(stat.size, HEAD_READ);
    const buf = Buffer.alloc(len);
    if (len > 0) await fh.read(buf, 0, len, 0);
    head = { buf, size: stat.size };

    let info = null;
    try {
      info = parseWav(head.buf, head.size) || parseW64(head.buf, head.size) || parseAiff(head.buf, head.size);
    } catch {
      info = null;
    }

    // 若头部含 >1MB 封面/XMP/JUNK 块导致 HEAD_READ 内未扫到 fmt/data，改用文件描述符跨块寻道继续读取
    if (!info && head.size > HEAD_READ && head.buf.length >= 12) {
      const magic4 = head.buf.toString('latin1', 0, 4);
      if (magic4 === 'RIFF' || magic4 === 'RF64' || magic4 === 'BW64') {
        info = await parseWavFromFile(fh, head.size).catch(() => null);
      } else if (head.buf.length >= 40 && head.buf.subarray(0, 16).equals(W64_GUID_RIFF)) {
        info = await parseW64FromFile(fh, head.size).catch(() => null);
      } else if (magic4 === 'FORM') {
        info = await parseAiffFromFile(fh, head.size).catch(() => null);
      }
    }

    if (info) {
      if (info.kind === 'malformed') {
        return {
          ok: false,
          kind: 'unsupported',
          ext,
          format: ext.replace('.', '').toUpperCase(),
          meta: {},
          reason: info.reason || 'malformed-header'
        };
      }
      if (info.kind === 'pcm') {
        return {
          ok: true,
          kind: 'pcm',
          ext,
          format: info.container,
          meta: {
            duration: info.duration,
            sampleRate: info.sampleRate,
            channels: info.channels,
            channelLayout: info.layout || null,
            bitDepth: info.bitDepth,
            codec: info.codec,
            container: info.container,
            isBWF: !!info.isBWF,
            hasIXML: !!info.hasIXML,
            isFloat: !!info.isFloat,
            frames: info.frames
          },
          pcm: info
        };
      }
      return {
        ok: false,
        kind: 'unsupported',
        ext,
        format: info.container,
        meta: {
          duration: info.duration,
          sampleRate: info.sampleRate,
          channels: info.channels,
          bitDepth: info.bitDepth,
          codec: info.codec,
          container: info.container
        },
        reason: info.reason || 'compressed-aifc'
      };
    }
  } catch {
    return { ok: false, kind: 'unsupported', ext, reason: 'unreadable' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }

  // Not PCM. Let Chromium try.
  if (isDecodableExt(filePath)) {
    return {
      ok: true,
      kind: 'browser',
      ext,
      format: ext.replace('.', '').toUpperCase(),
      meta: { duration: 0, sampleRate: 0, channels: 0, bitDepth: 0, codec: ext.replace('.', '').toUpperCase() }
    };
  }

  return { ok: false, kind: 'unsupported', ext, format: ext.replace('.', '').toUpperCase(), reason: 'unknown-format' };
}

// ---------------------------------------------------------------------------
// Peak envelope (streaming)
// ---------------------------------------------------------------------------
function decodeSampleReader(buf, blockAlign, channels, bytesPerSample, isFloat, bigEndian, is8bitUnsigned) {
  // Returns a function(frameIndexInBuffer) -> ch sample or null.
  // Kept as a switch outside the loop for speed.
  if (isFloat) {
    if (bytesPerSample === 4) {
      return bigEndian
        ? (b, i) => b.readFloatBE(i * 4)
        : (b, i) => b.readFloatLE(i * 4);
    }
    return bigEndian
      ? (b, i) => b.readDoubleBE(i * 8)
      : (b, i) => b.readDoubleLE(i * 8);
  }
  switch (bytesPerSample) {
    case 1:
      // WAV 8-bit is unsigned 0..255; AIFF 8-bit is signed.
      return is8bitUnsigned
        ? (b, i) => (b[i] - 128) / 128
        : (b, i) => b.readInt8(i) / 128;
    case 2:
      return bigEndian
        ? (b, i) => b.readInt16BE(i * 2) / 32768
        : (b, i) => b.readInt16LE(i * 2) / 32768;
    case 3: {
      const scale = 1 / 8388608;
      return bigEndian
        ? (b, i) => {
            const o = i * 3;
            let v = (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
            if (v & 0x800000) v -= 0x1000000;
            return v * scale;
          }
        : (b, i) => {
            const o = i * 3;
            let v = (b[o + 2] << 16) | (b[o + 1] << 8) | b[o];
            if (v & 0x800000) v -= 0x1000000;
            return v * scale;
          };
    }
    case 4:
      return bigEndian
        ? (b, i) => b.readInt32BE(i * 4) / 2147483648
        : (b, i) => b.readInt32LE(i * 4) / 2147483648;
    default:
      return () => 0;
  }
}

/**
 * Compute a min/max envelope by streaming only the audio payload.
 * @returns {{binsPerSecond:number, channels:number, bins:number, data:Int16Array}}
 *          data layout: bin-major, then [ch0.min, ch0.max, ch1.min, ch1.max, ...]
 */
async function computePeaks(pcm) {
  const valid = validatePcmForDecode(pcm);
  if (!valid) {
    const chCount = Math.min(Math.max(1, Number(pcm?.channels) || 1), 8);
    return {
      binsPerSecond: PEAK_BINS_PER_SECOND,
      channels: chCount,
      bins: 1,
      data: new Int16Array(chCount * 2),
      zcr: [0],
      layout: (pcm && pcm.layout) || channelLayout(chCount, 0)
    };
  }
  const {
    dataOffset, dataSize, sampleRate, channels, frames,
    blockAlign, bytesPerSample, isFloat, bigEndian
  } = valid;

  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, blockAlign, channels, bytesPerSample,
                                    isFloat, bigEndian, is8bitUnsigned);

  const chCount = Math.min(Math.max(1, channels), 8);
  const duration = sampleRate > 0 ? frames / sampleRate : 0;
  // 3.6.0 超长音频自适应包络密度：>10 分钟 80 bins/s，>3 分钟 160 bins/s，其余保持 320 bins/s
  const bps = duration > 600 ? 80 : (duration > 180 ? 160 : PEAK_BINS_PER_SECOND);
  const bins = Math.max(1, Math.min(400000, Math.ceil(duration * bps)));
  const framesPerBin = Math.max(1e-9, frames / bins);
  // 3.6.0 超大 PCM（如 >32MB 的 96kHz 长环境音）智能帧步进：每柱仍保留 >=18 次真采样，CPU 耗时降低 16x~32x
  const maxStride = dataSize > (96 << 20) ? 32 : 16;
  const frameStride = (dataSize > (32 << 20) && framesPerBin >= 48)
    ? Math.max(1, Math.min(maxStride, Math.floor(framesPerBin / 18)))
    : 1;

  const data = new Int16Array(bins * chCount * 2);
  for (let i = 0; i < data.length; i += 2) data[i] = 32767; // mins
  for (let i = 1; i < data.length; i += 2) data[i] = -32768; // maxes

  const zcrBins = Math.min(64, Math.max(1, bins));
  const zcrCross = new Float64Array(zcrBins);
  const zcrFrames = new Float64Array(zcrBins);
  const segFrames = Math.max(1, frames / zcrBins);
  const lastSign = new Int8Array(chCount);

  const bufBytes = dataSize > (64 << 20) ? (8 << 20) : (dataSize > (32 << 20) ? (4 << 20) : (1 << 20));
  const chunkFrames = Math.max(1, Math.floor(bufBytes / blockAlign));
  const allocFrames = Math.max(1, Math.min(chunkFrames, frames));
  const buf = Buffer.allocUnsafe(allocFrames * blockAlign);

  const fh = await fsp.open(pcm.path || '', 'r').catch(() => null);
  let pos = dataOffset;
  let remaining = dataSize;
  let frameBase = 0;

  try {
    while (fh && remaining > 0) {
      const wantFrames = Math.min(allocFrames, Math.floor(remaining / blockAlign));
      if (wantFrames <= 0) break;
      const want = wantFrames * blockAlign;
      const n = await readAt(fh, buf, 0, want, pos);
      if (!n || n <= 0) break;
      const nFrames = Math.floor(n / blockAlign);
      if (nFrames <= 0) break;

      for (let f = 0; f < nFrames; f += frameStride) {
        const frame = frameBase + f;
        let bin = (frame / framesPerBin) | 0;
        if (bin < 0) bin = 0;
        if (bin >= bins) bin = bins - 1;
        const base = f * channels;
        let zi = (frame / segFrames) | 0;
        if (zi < 0) zi = 0;
        if (zi >= zcrBins) zi = zcrBins - 1;
        zcrFrames[zi] += 1;
        for (let c = 0; c < chCount; c++) {
          let v = reader(buf, base + c);
          if (!Number.isFinite(v)) v = 0;
          if (v > 1) v = 1; else if (v < -1) v = -1;
          const q = (v * 32767) | 0;
          const o = bin * chCount * 2 + c * 2;
          if (q < data[o]) data[o] = q;
          if (q > data[o + 1]) data[o + 1] = q;

          const sign = q > 0 ? 1 : q < 0 ? -1 : 0;
          if (sign !== 0) {
            if (lastSign[c] !== 0 && sign !== lastSign[c]) zcrCross[zi] += 1;
            lastSign[c] = sign;
          }
        }
      }

      pos += nFrames * blockAlign;
      remaining -= nFrames * blockAlign;
      frameBase += nFrames;
    }
  } finally {
    if (fh) await fh.close().catch(() => {});
  }

  for (let b = 0; b < bins; b++) {
    for (let c = 0; c < chCount; c++) {
      const o = b * chCount * 2 + c * 2;
      if (data[o] === 32767 && data[o + 1] === -32768) data[o + 1] = 0, data[o] = 0;
    }
  }

  const zcr = new Array(zcrBins);
  for (let i = 0; i < zcrBins; i++) {
    const denom = zcrFrames[i] * chCount;
    zcr[i] = denom > 0 ? Math.min(1, zcrCross[i] / denom) : 0;
  }

  return { binsPerSecond: bps, channels: chCount, bins, data, zcr, layout: pcm.layout || channelLayout(channels, 0) };
}

/**
 * 3.7.0 纯音频载荷多点内容指纹（防分轨 Stem 相同片头/静音段误判 100% 重复）：
 * - PCM ≤ 8 MB：分块全载荷精确哈希（0 碰撞）；
 * - PCM > 8 MB：头尾各 32 KB + 全程 48 个均匀分布 16 KB 窗口（按 blockAlign 对齐）+ 非零能量分布摘要；
 * - 压缩格式（MP3/FLAC/OGG/M4A 等）：剥离 ID3/FLAC 元数据块后，≤ 4 MB 全量哈希，> 4 MB 头尾 16 KB + 32 点均匀 8 KB 窗口。
 */
async function computeAudioSig(filePath, infoHint = null, statHint = null) {
  if (!filePath || isGhostAudioFile(filePath)) return null;
  let stat = statHint;
  if (!stat) {
    try { stat = await fsp.stat(filePath); } catch { return null; }
  }
  if (!stat || !stat.isFile() || stat.size <= 0) return null;

  const info = infoHint || await inspect(filePath).catch(() => null);
  const fh = await fsp.open(filePath, 'r').catch(() => null);
  if (!fh) return null;

  try {
    const h = crypto.createHash('sha256');
    const FULL_PCM_MAX = 8 << 20;
    const FULL_ENC_MAX = 4 << 20;

    if (info && info.ok && info.kind === 'pcm' && info.pcm && info.pcm.dataSize > 0) {
      const pcm = info.pcm;
      const start = Math.max(0, Number(pcm.dataOffset) || 0);
      const avail = Math.max(0, Math.min(Number(pcm.dataSize) || 0, stat.size - start));
      if (avail <= 0) return null;
      const align = Math.max(1, Number(pcm.blockAlign) || 1);
      const durQ = Math.round((Number(pcm.duration) || 0) * 50);
      h.update(`pcm2|${pcm.sampleRate || 0}|${pcm.channels || 0}|${pcm.bitDepth || 0}|${pcm.isFloat ? 1 : 0}|${pcm.bigEndian ? 1 : 0}|${avail}|${durQ}|`);

      if (avail <= FULL_PCM_MAX) {
        const chunk = Buffer.allocUnsafe(Math.min(1 << 20, avail));
        let off = 0;
        while (off < avail) {
          const want = Math.min(chunk.length, avail - off);
          const n = await readAt(fh, chunk, 0, want, start + off);
          if (!n || n <= 0) break;
          h.update(chunk.subarray(0, n));
          off += n;
        }
      } else {
        const EDGE = 32768;
        const WIN = 16384;
        const tmpEdge = Buffer.allocUnsafe(EDGE);
        const tmpWin = Buffer.allocUnsafe(WIN);
        const alignOff = (off) => start + Math.floor(Math.max(0, Math.min(avail - 1, off)) / align) * align;

        const nStart = await readAt(fh, tmpEdge, 0, Math.min(EDGE, avail), start);
        if (nStart > 0) h.update(tmpEdge.subarray(0, nStart));
        const endPos = alignOff(Math.max(0, avail - EDGE));
        const nEnd = await readAt(fh, tmpEdge, 0, Math.min(EDGE, start + avail - endPos), endPos);
        if (nEnd > 0) h.update(tmpEdge.subarray(0, nEnd));

        // 48 点跨全时长均匀窗口（含黄金相位抖动防周期静音盲区）
        const WINDOWS = 48;
        const span = Math.max(1, avail - WIN);
        for (let k = 0; k < WINDOWS; k++) {
          const frac = (k + 0.5) / WINDOWS;
          const p = alignOff(span * frac);
          const n = await readAt(fh, tmpWin, 0, Math.min(WIN, start + avail - p), p);
          if (n > 0) h.update(tmpWin.subarray(0, n));
        }
      }
      return 'pcm2:' + h.digest('hex').slice(0, 24);
    }

    // 非 PCM（MP3/FLAC/OGG/M4A 等）：跳过头部标签（ID3v2 / FLAC metadata）与尾部 ID3v1
    const ext = path.extname(filePath).toLowerCase();
    let payloadStart = 0;
    let payloadEnd = stat.size;
    const headBuf = Buffer.allocUnsafe(Math.min(4096, stat.size));
    const headRead = await readAt(fh, headBuf, 0, headBuf.length, 0);

    if (headRead >= 10 && headBuf[0] === 0x49 && headBuf[1] === 0x44 && headBuf[2] === 0x33) {
      const flags = headBuf[5];
      const tagSize = ((headBuf[6] & 0x7f) << 21) | ((headBuf[7] & 0x7f) << 14) | ((headBuf[8] & 0x7f) << 7) | (headBuf[9] & 0x7f);
      const skip = 10 + tagSize + ((flags & 0x10) ? 10 : 0);
      if (skip > 0 && skip < stat.size) payloadStart = skip;
    } else if (headRead >= 8 && headBuf.toString('latin1', 0, 4) === 'fLaC') {
      let pos = 4;
      const bHdr = Buffer.allocUnsafe(4);
      let guard = 0;
      while (pos + 4 < stat.size && guard++ < 64) {
        const rn = await readAt(fh, bHdr, 0, 4, pos);
        if (rn < 4) break;
        const isLast = (bHdr[0] & 0x80) !== 0;
        const bLen = (bHdr[1] << 16) | (bHdr[2] << 8) | bHdr[3];
        pos += 4 + bLen;
        if (isLast) break;
      }
      if (pos > 4 && pos < stat.size) payloadStart = pos;
    }

    if (payloadEnd - payloadStart > 128) {
      const tail3 = Buffer.allocUnsafe(3);
      const tn = await readAt(fh, tail3, 0, 3, payloadEnd - 128);
      if (tn === 3 && tail3[0] === 0x54 && tail3[1] === 0x41 && tail3[2] === 0x47) {
        payloadEnd -= 128; // ID3v1
      }
    }

    const avail = Math.max(0, payloadEnd - payloadStart);
    if (avail <= 0) return null;
    h.update(`enc2|${ext}|${avail}|`);
    if (avail <= FULL_ENC_MAX) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, avail));
      let off = 0;
      while (off < avail) {
        const want = Math.min(chunk.length, avail - off);
        const n = await readAt(fh, chunk, 0, want, payloadStart + off);
        if (!n || n <= 0) break;
        h.update(chunk.subarray(0, n));
        off += n;
      }
    } else {
      const EDGE = 16384;
      const WIN = 8192;
      const tmpEdge = Buffer.allocUnsafe(EDGE);
      const tmpWin = Buffer.allocUnsafe(WIN);
      const nStart = await readAt(fh, tmpEdge, 0, Math.min(EDGE, avail), payloadStart);
      if (nStart > 0) h.update(tmpEdge.subarray(0, nStart));
      const nEnd = await readAt(fh, tmpEdge, 0, Math.min(EDGE, avail), payloadEnd - Math.min(EDGE, avail));
      if (nEnd > 0) h.update(tmpEdge.subarray(0, nEnd));
      const WINDOWS = 32;
      const span = Math.max(1, avail - WIN);
      for (let k = 0; k < WINDOWS; k++) {
        const p = payloadStart + Math.floor((span * (k + 0.5)) / WINDOWS);
        const n = await readAt(fh, tmpWin, 0, Math.min(WIN, payloadEnd - p), p);
        if (n > 0) h.update(tmpWin.subarray(0, n));
      }
    }
    return 'enc2:' + h.digest('hex').slice(0, 24);
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readAt(fh, buf, offset, length, position) {
  if (!fh) return 0;
  const r = await fh.read(buf, offset, length, position);
  return r.bytesRead;
}

// ---------------------------------------------------------------------------
// AIFF / W64 -> WAV transcode (playback only; the library file is never touched)
// ---------------------------------------------------------------------------
async function aiffToWav(pcm, destPath) {
  const valid = validatePcmForDecode(pcm);
  if (!valid) throw new Error('invalid-pcm-for-transcode');
  const { bytesPerSample, blockAlign, frames, channels, sampleRate, isFloat, bigEndian, dataOffset } = valid;
  const dataBytes = frames * blockAlign;
  if (dataBytes > 0xFFFFFFFF - 36) throw new Error('wav-exceeds-4gb-limit');

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(isFloat ? 3 : 1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(Math.round(sampleRate), 24);
  header.writeUInt32LE(Math.round(sampleRate) * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bytesPerSample * 8, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);

  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  const fh = await fsp.open(pcm.path, 'r');
  const writer = createSafeFileWriter(destPath);
  let ok = false;
  try {
    await writer.write(header);

    const chunkFrames = Math.max(1, Math.floor((1 << 20) / blockAlign));
    const buf = Buffer.allocUnsafe(chunkFrames * blockAlign);
    let pos = dataOffset;
    let remaining = dataBytes;
    const isAiffSigned8 = !isFloat && bytesPerSample === 1 && (pcm.container === 'AIFF' || pcm.container === 'AIFC');

    while (remaining > 0) {
      const wantFrames = Math.min(chunkFrames, Math.floor(remaining / blockAlign));
      if (wantFrames <= 0) break;
      const want = wantFrames * blockAlign;
      const n = await readAt(fh, buf, 0, want, pos);
      if (!n || n <= 0) break;
      const framesRead = Math.floor(n / blockAlign);
      const outBuf = Buffer.from(buf.subarray(0, framesRead * blockAlign));

      if (isAiffSigned8) {
        for (let i = 0; i < outBuf.length; i++) outBuf[i] = (outBuf[i] + 128) & 0xff;
      } else if (bigEndian && bytesPerSample === 2) {
        outBuf.swap16();
      } else if (bigEndian && bytesPerSample === 3) {
        for (let i = 0; i < outBuf.length; i += 3) {
          const t = outBuf[i]; outBuf[i] = outBuf[i + 2]; outBuf[i + 2] = t;
        }
      } else if (bigEndian && bytesPerSample === 4) {
        // 含大端 IEEE Float fl32 与 32-bit int
        outBuf.swap32();
      } else if (bigEndian && bytesPerSample === 8) {
        // 大端 IEEE Float fl64
        outBuf.swap64();
      }

      await writer.write(outBuf);
      pos += framesRead * blockAlign;
      remaining -= framesRead * blockAlign;
    }
    await writer.finish();
    ok = true;
  } finally {
    await fh.close().catch(() => {});
    if (!ok) await writer.abortAndCleanup();
  }

  return destPath;
}

// ---------------------------------------------------------------------------
// Zoom detail: raw PCM min/max for one visible window (sample-accurate zoom)
// ---------------------------------------------------------------------------
/**
 * Read only the frames inside [startSec, endSec) and reduce them to `cols`
 * min/max columns. Used when the user zooms past the 320 bins/s envelope.
 * 3.7.0 流式全扫描（≤128MB 窗口 stride=1 绝不跳读漏峰；超长窗口按每列均布子块保包络）。
 */
async function readWindow(pcm, startSec, endSec, cols) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) return null;
  const {
    dataOffset, dataSize, sampleRate, channels, blockAlign,
    bytesPerSample, isFloat, bigEndian
  } = valid;

  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, blockAlign, channels, bytesPerSample,
                                    isFloat, bigEndian, is8bitUnsigned);
  const chCount = Math.min(Math.max(1, channels), 8);
  const sr = sampleRate;
  const totalFrames = valid.frames;

  let a = Math.floor(Math.max(0, Number(startSec) || 0) * sr);
  let b = Math.ceil((Number(endSec) || 0) * sr);
  if (b <= a) b = a + 1;
  if (a > totalFrames - 1) a = totalFrames - 1;
  if (b > totalFrames) b = totalFrames;
  const nFrames = Math.max(1, b - a);

  const outCols = Math.max(1, Math.min(8192, Math.round(cols) || 1));
  const data = new Int16Array(outCols * chCount * 2);
  for (let i = 0; i < data.length; i += 2) data[i] = 32767;
  for (let i = 1; i < data.length; i += 2) data[i] = -32768;

  // ≤128 MB 窗口按 2 MB 分块全帧流式扫描，保留 100% 瞬态峰值包络，不跳读漏峰
  const MAX_FULL_BYTES = 128 << 20;
  const windowBytes = nFrames * blockAlign;
  const framesPerCol = nFrames / outCols;
  const fh = await fsp.open(pcm.path, 'r').catch(() => null);
  if (!fh) return null;

  let stride = 1;
  try {
    if (windowBytes <= MAX_FULL_BYTES) {
      const chunkFrames = Math.min(nFrames, Math.max(1, Math.floor((2 << 20) / blockAlign)));
      const buf = Buffer.allocUnsafe(chunkFrames * blockAlign);
      let done = 0;
      let pos = dataOffset + a * blockAlign;
      while (done < nFrames) {
        const take = Math.min(chunkFrames, nFrames - done);
        const n = await readAt(fh, buf, 0, take * blockAlign, pos);
        const got = Math.floor(n / blockAlign);
        if (got <= 0) break;
        for (let f = 0; f < got; f++) {
          let col = ((done + f) / framesPerCol) | 0;
          if (col >= outCols) col = outCols - 1;
          const base = f * channels;
          for (let c = 0; c < chCount; c++) {
            let v = reader(buf, base + c);
            if (!Number.isFinite(v)) v = 0;
            if (v > 1) v = 1; else if (v < -1) v = -1;
            const q = (v * 32767) | 0;
            const o = col * chCount * 2 + c * 2;
            if (q < data[o]) data[o] = q;
            if (q > data[o + 1]) data[o + 1] = q;
          }
        }
        done += got;
        pos += got * blockAlign;
      }
    } else {
      // 超大窗口（>128 MB）：对每一列均匀采样多段连续微窗口（每列取样覆盖，不出现整段多秒盲区）
      const maxFramesBudget = Math.max(outCols, Math.floor(MAX_FULL_BYTES / blockAlign));
      stride = Math.max(1, Math.ceil(nFrames / maxFramesBudget));
      const framesPerColSampled = Math.max(1, Math.floor(maxFramesBudget / outCols));
      const buf = Buffer.allocUnsafe(Math.min(framesPerColSampled, Math.max(1, Math.floor((1 << 20) / blockAlign))) * blockAlign);
      for (let col = 0; col < outCols; col++) {
        const colStart = a + Math.floor(col * framesPerCol);
        const colEnd = Math.min(b, a + Math.ceil((col + 1) * framesPerCol));
        const colSpan = Math.max(1, colEnd - colStart);
        const takeTotal = Math.min(colSpan, Math.floor(buf.length / blockAlign));
        const subBlocks = Math.min(4, takeTotal);
        const perBlock = Math.max(1, Math.floor(takeTotal / subBlocks));
        for (let sb = 0; sb < subBlocks; sb++) {
          const offsetInCol = Math.floor((colSpan * sb) / subBlocks);
          const fStart = Math.min(colEnd - 1, colStart + offsetInCol);
          const count = Math.min(perBlock, colEnd - fStart);
          const n = await readAt(fh, buf, 0, count * blockAlign, dataOffset + fStart * blockAlign);
          const got = Math.floor(n / blockAlign);
          for (let f = 0; f < got; f++) {
            const base = f * channels;
            for (let c = 0; c < chCount; c++) {
              let v = reader(buf, base + c);
              if (!Number.isFinite(v)) v = 0;
              if (v > 1) v = 1; else if (v < -1) v = -1;
              const q = (v * 32767) | 0;
              const o = col * chCount * 2 + c * 2;
              if (q < data[o]) data[o] = q;
              if (q > data[o + 1]) data[o + 1] = q;
            }
          }
        }
      }
    }
  } finally {
    await fh.close().catch(() => {});
  }

  for (let i = 0; i < data.length; i += 2) {
    if (data[i] === 32767 && data[i + 1] === -32768) { data[i] = 0; data[i + 1] = 0; }
  }

  return {
    channels: chCount,
    cols: outCols,
    data,
    startSec: a / sr,
    endSec: b / sr,
    stride,
    layout: pcm.layout || channelLayout(channels, 0)
  };
}

// ---------------------------------------------------------------------------
// Descriptive metadata (tags)
// ---------------------------------------------------------------------------
// A sound library lives or dies on this text: BWF bext/iXML, LIST-INFO,
// AIFF text chunks and whatever ID3 / Vorbis / MP4 atoms a compressed file
// carries. Everything here is best-effort and never throws: a broken tag is
// worth nothing, but a thrown exception would fail the whole import.

function syncsafe(buf, off) {
  return ((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) |
         ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f);
}

function latin1(buf, start, len) {
  return buf.toString('latin1', start, Math.min(buf.length, start + len));
}

function trimNul(s) {
  return String(s).replace(/\u0000+$/g, '').trim();
}

function decodeId3Text(buf, start, len) {
  if (len <= 0) return '';
  const enc = buf[start];
  const body = start + 1;
  const n = Math.min(len - 1, buf.length - body);
  if (n <= 0) return '';
  let s = '';
  if (enc === 1) {
    // UTF-16 with BOM: 先校验 BOM 并截断到偶数长度再 swap16，彻底防止奇数长度抛 ERR_INVALID_BUFFER_SIZE
    let off = body;
    let rem = n;
    let be = false;
    if (rem >= 2 && buf[off] === 0xff && buf[off + 1] === 0xfe) {
      be = false; off += 2; rem -= 2;
    } else if (rem >= 2 && buf[off] === 0xfe && buf[off + 1] === 0xff) {
      be = true; off += 2; rem -= 2;
    } else {
      be = true;
    }
    const evenLen = rem & ~1;
    if (evenLen > 0) {
      if (be) {
        const copy = Buffer.from(buf.subarray(off, off + evenLen));
        copy.swap16();
        s = copy.toString('utf16le');
      } else {
        s = buf.toString('utf16le', off, off + evenLen);
      }
    }
  } else if (enc === 2) {
    const evenLen = n & ~1;
    if (evenLen > 0) {
      const copy = Buffer.from(buf.subarray(body, body + evenLen));
      copy.swap16();
      s = copy.toString('utf16le');
    }
  } else if (enc === 3) {
    s = buf.toString('utf8', body, body + n);
  } else {
    s = decodeMetaBytes(buf, body, n);
  }
  return trimNul(s.replace(/\u0000/g, ' '));
}

const ID3_LABELS = {
  TIT2: '标题', TPE1: '艺术家', TPE2: '专辑艺术家', TALB: '专辑', TCOM: '作曲',
  TCON: '风格', TDRC: '日期', TYER: '年份', TRCK: '音轨', TPUB: '出版',
  TSSE: '编码器', TBPM: 'BPM', TKEY: '调性', TENC: '编码', TOAL: '原专辑',
  TPE3: '指挥', TEXT: '作词', TSRC: 'ISRC', TIT1: '分组', TIT3: '副标题',
  TCMP: '合辑', TSHO: '杭州话', TCAT: '类别', TDES: '描述', TCMT: '备注',
  TSCM: '场景', TOWN: '所有者', TRSN: '电台', TGID: '分组 ID', TDOR: '原始日期'
};

function parseId3Frames(buf, base, limit, sink) {
  if (base + 10 > limit) return null;
  if (latin1(buf, base, 3) !== 'ID3') return null;
  const ver = buf[base + 3];
  const flags = buf[base + 5];
  const size = syncsafe(buf, base + 6);
  if (size <= 0) return null;
  const end = Math.min(limit, base + 10 + size);

  let p = base + 10;
  if (flags & 0x40) {
    const extSize = ver >= 4 ? syncsafe(buf, p) : buf.readUInt32BE(p) + 4;
    p += Math.max(0, extSize);
  }

  while (p + 10 <= end) {
    const id = latin1(buf, p, 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = ver >= 4 ? syncsafe(buf, p + 4) : buf.readUInt32BE(p + 4);
    const frameFlags = buf.readUInt16BE(p + 8);
    const body = p + 10;
    if (frameSize <= 0 || body + frameSize > end) break;
    if (!(frameFlags & 0x000c)) { // not compressed / encrypted
      try {
        if (id === 'TXXX') {
          const enc = buf[body];
          const raw = buf.subarray(body + 1, body + frameSize);
          const sep = raw.indexOf(0);
          let desc = '';
          let valStart = 0;
          if (sep >= 0) {
            desc = trimNul(enc === 3 ? raw.toString('utf8', 0, sep) : raw.toString('latin1', 0, sep));
            valStart = sep + (enc === 1 || enc === 2 ? 2 : 1);
          }
          const tmp = Buffer.concat([Buffer.from([enc]), raw.subarray(valStart)]);
          const val = decodeId3Text(tmp, 0, tmp.length);
          if (desc) sink.text(`ID3 自定义 · ${desc}`, val);
        } else if (id === 'COMM' || id === 'USLT') {
          const enc = buf[body];
          const lang = latin1(buf, body + 1, 3);
          const raw = buf.subarray(body + 4, body + frameSize);
          const sep = enc === 1 || enc === 2 ? indexOfWide(raw, 0, raw.length) : raw.indexOf(0);
          const valRaw = sep >= 0 ? (enc === 1 || enc === 2 ? raw.subarray(sep + 2) : raw.subarray(sep + 1)) : raw;
          const tmp = Buffer.concat([Buffer.from([enc]), valRaw]);
          sink.text(id === 'COMM' ? `ID3 注释 (${lang})` : `ID3 歌词 (${lang})`, decodeId3Text(tmp, 0, tmp.length));
        } else if (id === 'APIC' || id === 'PIC') {
          const enc = buf[body];
          let q = body + 1;
          let mime = '';
          if (id === 'APIC') {
            const m = indexOfByte(buf, 0, q, body + frameSize);
            mime = m >= q ? latin1(buf, q, Math.max(0, m - q)) : 'image/jpeg';
            q = m >= q ? m + 1 : q;
          } else {
            mime = 'image/' + latin1(buf, q, 3).toLowerCase();
            q += 3;
          }
          const picType = buf[q];
          q += 1;
          const sep = enc === 1 || enc === 2
            ? indexOfWide(buf, q, body + frameSize)
            : indexOfByte(buf, 0, q, body + frameSize);
          const desc = sep >= q ? encodeId3Text(buf, enc, q, sep) : '';
          const dataStart = sep >= 0 ? sep + (enc === 1 || enc === 2 ? 2 : 1) : q;
          sink.picture({ mime: mime || 'image/jpeg', type: picType, bytes: Math.max(0, body + frameSize - dataStart), description: desc, data: Buffer.from(buf.subarray(dataStart, body + frameSize)) });
        } else if (id[0] === 'T') {
          const val = decodeId3Text(buf, body, frameSize);
          if (val) sink.text(`ID3 · ${ID3_LABELS[id] || id}`, val);
        }
      } catch {
        /* keep going: one bad frame must not kill the rest */
      }
    }
    p = body + frameSize;
  }
  return end;
}

function encodeId3Text(buf, enc, start, end) {
  if (end <= start) return '';
  const tmp = Buffer.concat([Buffer.from([enc]), buf.subarray(start, end)]);
  return decodeId3Text(tmp, 0, tmp.length);
}

function indexOfByte(buf, byte, from, to) {
  for (let i = from; i < to && i < buf.length; i++) if (buf[i] === byte) return i;
  return -1;
}

function indexOfWide(buf, from = 0, to = buf.length) {
  for (let i = from; i + 1 < to && i + 1 < buf.length; i += 2) {
    if (buf[i] === 0 && buf[i + 1] === 0) return i;
  }
  // 退回逐字节扫描，容忍奇数起点
  for (let i = from; i + 1 < to && i + 1 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) return i;
  }
  return -1;
}

function parseInfoList(buf, off, size) {
  // LIST chunk body at off, size bytes; expect 'INFO' + subchunks
  const rows = [];
  if (latin1(buf, off, 4) !== 'INFO') return rows;
  const end = Math.min(buf.length, off + size);
  let p = off + 4;
  const names = {
    INAM: '标题', IART: '艺术家', ICMT: '注释', ICRD: '日期', ISFT: '软件',
    IGNR: '风格', IKEY: '关键词', ITCH: '技术员', ISRC: '来源', IENG: '工程师',
    IPRD: '专辑 / 音色库', ITRK: '音轨', ICOP: '版权', ISBJ: '分类 / 主题', IARL: '存档'
  };
  while (p + 8 <= end) {
    const id = latin1(buf, p, 4);
    const sz = buf.readUInt32LE(p + 4);
    if (sz < 0 || p + 8 + sz > end) break;
    const val = trimNul(decodeMetaBytes(buf, p + 8, sz));
    if (val) rows.push([names[id] || id, val]);
    p += 8 + sz + (sz & 1);
  }
  return rows;
}

function parseBextRaw(buf, off, size) {
  if (size < 256 || off + 256 > buf.length) return null;
  const printable = (str) => {
    let out = '';
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 32 && !(c >= 127 && c <= 159)) out += str[i];
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const s = (from, len) => (off + from < buf.length ? printable(trimNul(decodeMetaBytes(buf, off + from, Math.min(len, buf.length - (off + from))))) : '');
  const description = s(0, 256);
  const originator = s(256, 32);
  const originatorReference = s(288, 32);
  const originationDate = s(320, 10);
  const originationTime = s(330, 8);
  const timeRefLow = (size >= 342 && off + 342 <= buf.length) ? buf.readUInt32LE(off + 338) : 0;
  const timeRefHigh = (size >= 346 && off + 346 <= buf.length) ? buf.readUInt32LE(off + 342) : 0;
  const timeRefSamples = timeRefHigh * 4294967296 + timeRefLow;
  const version = (size >= 348 && off + 348 <= buf.length) ? buf.readUInt16LE(off + 346) : 0;
  const umidBuf = (size >= 412 && off + 412 <= buf.length) ? Buffer.from(buf.subarray(off + 348, off + 412)) : null;
  const loudnessBuf = (size >= 422 && off + 422 <= buf.length) ? Buffer.from(buf.subarray(off + 412, off + 422)) : null;
  const codingHistory = (size > 602 && off + 602 < buf.length)
    ? trimNul(decodeMetaBytes(buf, off + 602, Math.min(size - 602, buf.length - (off + 602)))).trim()
    : '';
  return {
    description,
    originator,
    originatorReference,
    originationDate,
    originationTime,
    timeRefLow,
    timeRefHigh,
    timeRefSamples,
    version,
    umidBuf,
    loudnessBuf,
    codingHistory
  };
}

function parseBext(buf, off, size) {
  if (size < 256) return [];
  const raw = parseBextRaw(buf, off, size);
  if (!raw) return [];
  const printable = (str) => {
    let out = '';
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c >= 32 && !(c >= 127 && c <= 159)) out += str[i];
    }
    return out.replace(/\s+/g, ' ').trim();
  };
  const umid = size >= 412 ? latin1(buf, off + 348, 64) : '';
  let loudness = null;
  if (raw.version >= 2 && size >= 422) {
    const lv = buf.readInt16LE(off + 412);
    const lr = buf.readInt16LE(off + 414);
    const peak = buf.readInt16LE(off + 416);
    if (lv !== 0 || peak !== 0) {
      loudness = `整体 ${(lv / 100).toFixed(1)} LUFS · 范围 ${(lr / 100).toFixed(1)} LU · 真峰值 ${(peak / 100).toFixed(1)} dBTP`;
    }
  }

  const rows = [];
  if (raw.description) rows.push(['描述', raw.description]);
  if (raw.originator) rows.push(['制作者', raw.originator]);
  if (raw.originatorReference) rows.push(['引用', raw.originatorReference]);
  if (/\d/.test(raw.originationDate) || /\d/.test(raw.originationTime)) rows.push(['原始时间', `${raw.originationDate} ${raw.originationTime}`.trim()]);
  if (raw.timeRefSamples) rows.push(['时间参考', `${raw.timeRefSamples} 帧 = ${(raw.timeRefSamples / 48000).toFixed(3)} s (48k)`]);
  if (raw.version) rows.push(['bext 版本', String(raw.version)]);
  if (umid && /[^\u0000\s]/.test(umid)) rows.push(['UMID', printable(umid)]);
  const codingText = raw.codingHistory ? printable(raw.codingHistory.replace(/\r?\n/g, ' ')).slice(0, 400) : '';
  if (loudness) rows.push(['响度', loudness]);
  if (codingText) rows.push(['编码历史', codingText]);
  return rows;
}

function unescapeXmlText(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function parseIxmlStructured(text) {
  const clean = String(text || '').replace(/<\?xml[^>]*\?>/i, '').trim();
  const ucs = {};
  let syncPointSamples = null;
  const ucsMatch = clean.match(/<UCS\b[^>]*>([\s\S]*?)<\/UCS>/i);
  if (ucsMatch) {
    const inner = ucsMatch[1];
    const re = /<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
    let m;
    while ((m = re.exec(inner))) {
      const k = m[1];
      const v = unescapeXmlText(m[2]);
      if (!v) continue;
      if (/^CatID$/i.test(k)) ucs.catId = v;
      else if (/^Category$/i.test(k)) ucs.category = v;
      else if (/^SubCategory$/i.test(k)) ucs.subCategory = v;
      else if (/^CategoryFull$/i.test(k)) ucs.categoryFull = v;
      else if (/^FXName$/i.test(k)) ucs.fxName = v;
      else if (/^VendorCategory$/i.test(k)) ucs.vendorCategory = v;
      else if (/^Keywords$/i.test(k)) ucs.keywords = v;
      else if (/^Designer$/i.test(k)) ucs.designer = v;
      else if (/^Library$/i.test(k)) ucs.library = v;
    }
  }
  const spMatch = clean.match(/<SYNC_POINT\b[^>]*>([\s\S]*?)<\/SYNC_POINT>/i);
  if (spMatch) {
    const lowM = spMatch[1].match(/<SYNC_POINT_LOW[^>]*>\s*(\d+)\s*<\/SYNC_POINT_LOW>/i);
    const hiM = spMatch[1].match(/<SYNC_POINT_HIGH[^>]*>\s*(\d+)\s*<\/SYNC_POINT_HIGH>/i);
    if (lowM) {
      const lo = Number(lowM[1]) || 0;
      const hi = hiM ? (Number(hiM[1]) || 0) : 0;
      const total = hi * 4294967296 + lo;
      if (Number.isFinite(total) && total >= 0) syncPointSamples = total;
    }
  }
  return { ucs: Object.keys(ucs).length ? ucs : null, syncPointSamples };
}

/** 极简 XML → 扁平键值（支持嵌套 <UCS> 与 <SYNC_POINT_LIST> 标准节点提取） */
function parseXmlFlat(text, maxRows = 56) {
  const rows = [];
  const clean = String(text || '').replace(/<\?xml[^>]*\?>/i, '').trim();
  const structured = parseIxmlStructured(clean);
  if (structured.ucs) {
    const u = structured.ucs;
    if (u.catId) rows.push(['UCS CatID', u.catId]);
    if (u.category) rows.push(['UCS Category', u.category]);
    if (u.subCategory) rows.push(['UCS SubCategory', u.subCategory]);
    if (u.fxName) rows.push(['UCS FXName', u.fxName]);
    if (u.keywords) rows.push(['UCS Keywords', u.keywords]);
    if (u.designer) rows.push(['UCS Designer', u.designer]);
    if (u.library) rows.push(['UCS Library', u.library]);
  }
  if (structured.syncPointSamples != null) {
    rows.push(['Sync Point', `${structured.syncPointSamples} samples`]);
  }
  const stripped = clean
    .replace(/<UCS\b[^>]*>[\s\S]*?<\/UCS>/gi, '')
    .replace(/<SYNC_POINT_LIST\b[^>]*>[\s\S]*?<\/SYNC_POINT_LIST>/gi, '');
  const re = /<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
  const seen = new Set(rows.map(([k, v]) => `${k}=${v}`));
  let m;
  while ((m = re.exec(stripped)) && rows.length < maxRows) {
    const tag = m[1];
    const val = unescapeXmlText(m[2]);
    if (val && !seen.has(`${tag}=${val}`)) {
      seen.add(`${tag}=${val}`);
      rows.push([tag, val]);
    }
  }
  return rows;
}

/** 3.7.0 Phase 3: WAV cue 块与 LIST adtl (labl / note / ltxt) 标记与区域解析 */
function parseWavCueChunk(buf, off = 0, size = buf.length) {
  const pts = [];
  const end = Math.min(buf.length, off + size);
  if (end - off < 4) return pts;
  const count = Math.min(4096, buf.readUInt32LE(off));
  let p = off + 4;
  for (let i = 0; i < count && p + 24 <= end; i++, p += 24) {
    const id = buf.readUInt32LE(p);
    const position = buf.readUInt32LE(p + 4);
    const fccChunk = latin1(buf, p + 8, 4);
    const sampleOffset = buf.readUInt32LE(p + 20);
    const frame = sampleOffset > 0 ? sampleOffset : position;
    pts.push({ id, position, fccChunk, sampleOffset, frame });
  }
  return pts;
}

function parseAdtlList(buf, off = 0, size = buf.length) {
  const labels = new Map();
  const notes = new Map();
  const regions = new Map();
  const end = Math.min(buf.length, off + size);
  if (end - off < 4) return { labels, notes, regions };
  if (latin1(buf, off, 4).toLowerCase() !== 'adtl') return { labels, notes, regions };
  let p = off + 4;
  while (p + 8 <= end) {
    const subId = latin1(buf, p, 4).toLowerCase();
    const sz = buf.readUInt32LE(p + 4);
    if (sz < 0 || p + 8 + sz > end) break;
    const body = p + 8;
    if ((subId === 'labl' || subId === 'note') && sz >= 4) {
      const cueId = buf.readUInt32LE(body);
      const txt = trimNul(decodeMetaBytes(buf, body + 4, sz - 4)).trim();
      if (txt) {
        if (subId === 'labl') labels.set(cueId, txt);
        else notes.set(cueId, txt);
      }
    } else if (subId === 'ltxt' && sz >= 20) {
      const cueId = buf.readUInt32LE(body);
      const sampleLength = buf.readUInt32LE(body + 4);
      const purpose = latin1(buf, body + 8, 4);
      const txt = sz > 20 ? trimNul(decodeMetaBytes(buf, body + 20, sz - 20)).trim() : '';
      regions.set(cueId, { sampleLength, purpose, text: txt });
    }
    p = body + sz + (sz & 1);
  }
  return { labels, notes, regions };
}

function combineWavCues(cuePoints, adtlList, sampleRate) {
  if (!Array.isArray(cuePoints) || !cuePoints.length) return [];
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 48000;
  const labels = new Map();
  const notes = new Map();
  const regions = new Map();
  for (const a of (Array.isArray(adtlList) ? adtlList : [adtlList])) {
    if (!a) continue;
    for (const [k, v] of (a.labels || [])) if (!labels.has(k)) labels.set(k, v);
    for (const [k, v] of (a.notes || [])) if (!notes.has(k)) notes.set(k, v);
    for (const [k, v] of (a.regions || [])) if (!regions.has(k)) regions.set(k, v);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < cuePoints.length; i++) {
    const pt = cuePoints[i];
    const rgn = regions.get(pt.id) || null;
    const sampleLength = rgn && Number(rgn.sampleLength) > 0 ? Number(rgn.sampleLength) : 0;
    const startSec = Math.max(0, pt.frame / sr);
    const endSec = sampleLength > 0 ? Math.max(startSec, (pt.frame + sampleLength) / sr) : startSec;
    const label = labels.get(pt.id) || (rgn && rgn.text) || notes.get(pt.id) || `Cue ${i + 1}`;
    const note = notes.get(pt.id) || '';
    const sig = `${pt.frame}|${sampleLength}|${label}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      id: pt.id,
      sampleOffset: pt.frame,
      sampleLength,
      startSec,
      endSec,
      isRegion: sampleLength > 0,
      label,
      note
    });
  }
  out.sort((a, b) => (a.startSec - b.startSec) || (a.id - b.id));
  return out;
}

async function readWavCues(filePath, sampleRateHint = 0) {
  let fh = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 20) return { ok: false, cues: [] };
    const h12 = Buffer.alloc(12);
    if (await readAt(fh, h12, 0, 12, 0) < 12) return { ok: false, cues: [] };
    const magic = latin1(h12, 0, 4);
    if ((magic !== 'RIFF' && magic !== 'RF64' && magic !== 'BW64') || latin1(h12, 8, 4) !== 'WAVE') {
      return { ok: false, cues: [] };
    }
    let sr = Number(sampleRateHint) > 0 ? Number(sampleRateHint) : 0;
    let ds64DataSize = 0;
    const cuePoints = [];
    const adtls = [];
    let bwf = null;
    let ixmlMeta = null;

    const hdr = Buffer.alloc(8);
    let pos = 12;
    let guard = 0;
    while (pos + 8 <= st.size && guard++ < 512) {
      if (await readAt(fh, hdr, 0, 8, pos) < 8) break;
      const id = latin1(hdr, 0, 4);
      let sz = hdr.readUInt32LE(4);
      const body = pos + 8;
      if (id === 'ds64' && sz >= 24 && sz <= 4096 && body + sz <= st.size) {
        const b = Buffer.alloc(sz);
        if (await readAt(fh, b, 0, sz, body) >= 24) {
          ds64DataSize = b.readUInt32LE(12) * 4294967296 + b.readUInt32LE(8);
        }
      } else if (id === 'fmt ' && !sr && sz >= 16 && sz <= 4096 && body + 16 <= st.size) {
        const b = Buffer.alloc(Math.min(sz, 64));
        const got = await readAt(fh, b, 0, b.length, body);
        const fmt = parseFmtChunk(b, 0, got);
        if (fmt && fmt.sampleRate > 0) sr = fmt.sampleRate;
      } else if (id === 'cue ' && sz >= 4 && sz <= (4 << 20) && body + sz <= st.size) {
        const b = Buffer.alloc(sz);
        const got = await readAt(fh, b, 0, sz, body);
        cuePoints.push(...parseWavCueChunk(b, 0, got));
      } else if (id === 'LIST' && sz >= 4 && sz <= (4 << 20) && body + sz <= st.size) {
        const tag4 = Buffer.alloc(4);
        if (await readAt(fh, tag4, 0, 4, body) === 4 && latin1(tag4, 0, 4).toLowerCase() === 'adtl') {
          const b = Buffer.alloc(sz);
          const got = await readAt(fh, b, 0, sz, body);
          adtls.push(parseAdtlList(b, 0, got));
        }
      } else if (id === 'bext' && sz >= 256 && sz <= (2 << 20) && body + sz <= st.size) {
        const b = Buffer.alloc(sz);
        const got = await readAt(fh, b, 0, sz, body);
        bwf = parseBextRaw(b, 0, got);
      } else if ((id === 'iXML' || id === 'ixml') && sz > 0 && sz <= (4 << 20) && body + sz <= st.size) {
        const b = Buffer.alloc(sz);
        const got = await readAt(fh, b, 0, sz, body);
        ixmlMeta = parseIxmlStructured(b.subarray(0, got).toString('utf8'));
      }
      if (id === 'data' && sz === 0xffffffff && ds64DataSize > 0) sz = ds64DataSize;
      if (sz === 0xffffffff || sz < 0 || body + sz > st.size + 2) break;
      pos = body + sz + (sz & 1);
    }
    const effSr = sr > 0 ? sr : 48000;
    const cues = combineWavCues(cuePoints, adtls, effSr);
    const syncSamples = ixmlMeta && ixmlMeta.syncPointSamples != null ? ixmlMeta.syncPointSamples : null;
    return {
      ok: true,
      sampleRate: effSr,
      cues,
      bwf,
      ucs: ixmlMeta ? ixmlMeta.ucs : null,
      syncPointSamples: syncSamples,
      syncPointSec: syncSamples != null ? syncSamples / effSr : null
    };
  } catch {
    return { ok: false, cues: [] };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function parseXmpFlat(text, maxRows = 24) {
  const rows = [];
  const keys = ['dc:title', 'dc:creator', 'dc:description', 'dc:subject', 'xmp:CreatorTool',
                'photoshop:Credit', 'Iptc4xmpCore:CreatorContactInfo'];
  for (const k of keys) {
    const re = new RegExp(`<(?:${k}|[\\w]+:${k.split(':')[1]})[^>]*>([^<]{1,400})<`, 'i');
    const m = text.match(re);
    if (m && m[1].trim()) rows.push([k, m[1].trim()]);
    if (rows.length >= maxRows) break;
  }
  return rows;
}

function parseFlacPictureBlock(buf, start, end) {
  try {
    let q = start;
    if (q + 32 > end) return null;
    const picType = buf.readUInt32BE(q); q += 4;
    const mimeLen = buf.readUInt32BE(q); q += 4;
    if (q + mimeLen > end) return null;
    const mime = buf.toString('latin1', q, q + mimeLen); q += mimeLen;
    const descLen = buf.readUInt32BE(q); q += 4;
    if (q + descLen + 20 > end) return null;
    const desc = buf.toString('utf8', q, q + descLen); q += descLen;
    // RFC 9639 §8.8: 跳过 width(4) + height(4) + depth(4) + indexedColors(4) 共 16 字节！
    q += 16;
    const dataLen = buf.readUInt32BE(q); q += 4;
    if (dataLen <= 32 || q + dataLen > end) return null;
    const data = Buffer.from(buf.subarray(q, q + dataLen));
    return { mime: mime || 'image/jpeg', type: picType, bytes: data.length, description: desc, data };
  } catch {
    return null;
  }
}

const VORBIS_LABELS = {
  TITLE: '标题', ARTIST: '艺术家', ALBUM: '专辑', ALBUMARTIST: '专辑艺术家', DATE: '日期',
  GENRE: '风格', COMMENT: '注释', DESCRIPTION: '描述', TRACKNUMBER: '音轨', COPYRIGHT: '版权',
  ENCODER: '编码器', BPM: 'BPM', TEMPO: 'BPM', INITIALKEY: '调性', KEY: '调性',
  CATEGORY: '分类', SUBCATEGORY: '子分类', KEYWORDS: '关键词', DESIGNER: '声音设计师',
  MICROPHONE: '话筒', RECORDER: '录音机', LOCATION: '录音地点', LIBRARY: '音色库',
  PUBLISHER: '厂牌 / 出版', SOURCE: '来源', COMPOSER: '作曲', MOOD: '情绪'
};

function parseFlacMeta(buf, limit) {
  const out = { rows: [], picture: null };
  if (latin1(buf, 0, 4) !== 'fLaC') return out;
  let p = 4;
  let guard = 0;
  while (p + 4 <= limit && guard++ < 64) {
    const header = buf[p];
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const size = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    const body = p + 4;
    if (body + size > limit) break;
    if (type === 4) {
      try {
        let q = body;
        const vendorLen = buf.readUInt32LE(q); q += 4;
        const vendor = buf.toString('utf8', q, q + vendorLen); q += vendorLen;
        const count = buf.readUInt32LE(q); q += 4;
        if (vendor) out.rows.push(['编码器', vendor]);
        for (let i = 0; i < count && q + 4 <= body + size; i++) {
          const len = buf.readUInt32LE(q); q += 4;
          const pair = buf.toString('utf8', q, q + len); q += len;
          const eq = pair.indexOf('=');
          if (eq > 0) {
            const key = pair.slice(0, eq).toUpperCase();
            const val = pair.slice(eq + 1);
            if (key === 'METADATA_BLOCK_PICTURE' && !out.picture) {
              const raw = Buffer.from(val.trim(), 'base64');
              const pic = parseFlacPictureBlock(raw, 0, raw.length);
              if (pic) out.picture = pic;
              continue;
            }
            const label = VORBIS_LABELS[key] || `FLAC · ${key}`;
            if (val.trim()) out.rows.push([label, val.trim()]);
          }
        }
      } catch { /* ignore */ }
    } else if (type === 6) {
      const pic = parseFlacPictureBlock(buf, body, body + size);
      if (pic && !out.picture) out.picture = pic;
    }
    p = body + size;
    if (isLast) break;
  }
  return out;
}

function parseVorbisComments(buf, start, end, picSink) {
  const rows = [];
  const vendorLen = buf.readUInt32LE(start);
  let q = start + 4 + vendorLen;
  const count = buf.readUInt32LE(q); q += 4;
  for (let i = 0; i < count && q + 4 <= end; i++) {
    const len = buf.readUInt32LE(q); q += 4;
    if (len <= 0 || q + len > end) break;
    const pair = buf.toString('utf8', q, q + len); q += len;
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const key = pair.slice(0, eq).toUpperCase();
      const val = pair.slice(eq + 1);
      if (key === 'METADATA_BLOCK_PICTURE') {
        if (picSink) {
          const raw = Buffer.from(val.trim(), 'base64');
          const pic = parseFlacPictureBlock(raw, 0, raw.length);
          if (pic) picSink(pic);
        }
        continue;
      }
      const label = VORBIS_LABELS[key] || `Vorbis · ${key}`;
      if (val.trim()) rows.push([label, val.trim()]);
    }
  }
  return rows;
}

function parseOggTags(buf, limit) {
  const out = { rows: [], picture: null };
  let p = 0;
  let guard = 0;
  const packets = [];
  let cur = [];
  while (p + 27 <= limit && guard++ < 64) {
    if (latin1(buf, p, 4) !== 'OggS') break;
    const hdrType = buf[p + 5];
    const segs = buf[p + 26];
    const tableStart = p + 27;
    if (tableStart + segs > limit) break;
    let bodyPos = tableStart + segs;
    for (let i = 0; i < segs; i++) {
      const segLen = buf[tableStart + i];
      if (bodyPos + segLen > limit) break;
      cur.push(buf.subarray(bodyPos, bodyPos + segLen));
      bodyPos += segLen;
      if (segLen < 255) {
        packets.push(Buffer.concat(cur));
        cur = [];
      }
    }
    p = bodyPos;
    if (packets.length >= 2 && !(hdrType & 0x01)) break;
  }
  if (cur.length) packets.push(Buffer.concat(cur));
  for (const payload of packets) {
    if (payload.length > 8 && latin1(payload, 0, 7) === '\x01vorbis') {
      out.rows.push(['编码', 'Vorbis']);
    } else if (payload.length > 8 && latin1(payload, 0, 8) === 'OpusTags') {
      try { out.rows.push(...parseVorbisComments(payload, 8, payload.length, (pic) => { if (!out.picture) out.picture = pic; })); } catch { /* ignore */ }
    } else if (payload.length > 8 && latin1(payload, 0, 7) === '\x03vorbis') {
      try { out.rows.push(...parseVorbisComments(payload, 7, payload.length, (pic) => { if (!out.picture) out.picture = pic; })); } catch { /* ignore */ }
    }
  }
  return out;
}

const MP4_ATOM_LABELS = {
  '\u00a9nam': '标题', '\u00a9ART': '艺术家', aART: '专辑艺术家', '\u00a9alb': '专辑',
  '\u00a9day': '日期', '\u00a9cmt': '注释', '\u00a9gen': '风格', '\u00a9wrt': '作曲',
  '\u00a9too': '编码器', '\u00a9des': '描述', '\u00a9cpy': '版权', cprt: '版权',
  trkn: '音轨', disk: '碟号', '\u00a9lyr': '歌词', '\u00a9mak': '制作', '\u00a9mod': '型号'
};

function walkAtoms(buf, start, end, onAtom) {
  let p = start;
  for (let guard = 0; guard < 512 && p + 8 <= end;) {
    let size = buf.readUInt32BE(p);
    const type = latin1(buf, p + 4, 4);
    let body = p + 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      body = p + 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < 8 || p + size > end) break;
    onAtom(type, body, p + size);
    p += size;
  }
}

function parseMp4Tags(buf, limit) {
  const out = { rows: [], picture: null };
  const ilstEntries = [];

  // moov/udta/meta 都是容器；meta 的 body 前面还有 4 字节 version/flags。
  const descend = (start, end, depth) => {
    if (depth > 6) return;
    walkAtoms(buf, start, end, (type, body, atomEnd) => {
      if (type === 'ilst') {
        walkAtoms(buf, body, atomEnd, (t, b, e) => ilstEntries.push([t, b, e]));
      } else if (type === 'moov' || type === 'udta' || type === 'trak' || type === 'mdia') {
        descend(body, atomEnd, depth + 1);
      } else if (type === 'meta') {
        descend(body + 4, atomEnd, depth + 1);
      }
    });
  };
  descend(0, limit, 0);

  for (const [type, body, end] of ilstEntries) {
    let value = '';
    let isPicture = false;
    walkAtoms(buf, body, end, (t, b, e) => {
      if (t !== 'data') return;
      const kind = buf.readUInt32BE(b) & 0x00ffffff;
      const payload = buf.subarray(b + 8, e);
      if (type === 'covr' || kind === 13 || kind === 14) { isPicture = true; return; }
      if (kind === 1 || kind === 2 || kind === 21) {
        value = payload.toString('utf8').replace(/\u0000/g, '').trim();
      } else if (kind === 0) {
        value = payload.toString('latin1').replace(/\u0000/g, '').trim();
      } else if (kind === 22) {
        value = String(payload.readUInt32BE(0) || '');
      }
    });
    if (isPicture) {
      const coverData = Buffer.from(buf.subarray(body + 8, end));
      out.picture = { mime: 'image/jpeg', type: 0, bytes: coverData.length, description: '', data: coverData };
      continue;
    }
    if (!value) continue;
    out.rows.push([MP4_ATOM_LABELS[type] || `MP4 · ${type}`, value]);
  }
  return out;
}

function wrapRows(groups) {
  return groups.filter((g) => g && g.rows && g.rows.length);
}

async function readSlice(filePath, want, fromEnd) {
  const fh = await fsp.open(filePath, 'r').catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat();
    const size = Math.min(want, st.size);
    const start = fromEnd ? Math.max(0, st.size - size) : 0;
    const buf = Buffer.allocUnsafe(size);
    const { bytesRead } = await fh.read(buf, 0, size, start);
    return { buf: buf.subarray(0, bytesRead), fileSize: st.size, offset: start };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Read every descriptive tag we know how to find.
 * @returns {{groups:Array<{key:string,title:string,rows:Array<[string,string]>}>,
 *            flat:Object, picture:Object|null}}
 */
/**
 * 高速跳读 RIFF / AIFF 全文件元数据块：直接按 8 字节 chunk 头跳过巨大的 data / SSND 音频体，
 * 毫秒级读到文件末尾的 id3 / ID3（含内嵌 APIC 封面）、LIST-INFO、iXML、bext、XMP。
 */
async function readContainerMetaChunks(filePath, bigEndian, skipIds, wantIds, maxChunkBytes = 4 << 20) {
  const chunks = [];
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 20) return chunks;
    const hdr = Buffer.alloc(8);
    let pos = 12;
    let guard = 0;
    let ds64DataSize = 0;
    while (pos + 8 <= fileSize && guard++ < 256) {
      const { bytesRead } = await fh.read(hdr, 0, 8, pos);
      if (bytesRead < 8) break;
      const id = latin1(hdr, 0, 4);
      let sz = bigEndian ? hdr.readUInt32BE(4) : hdr.readUInt32LE(4);
      const body = pos + 8;
      if (id === 'ds64' && sz >= 24 && sz <= 4096) {
        const b = Buffer.alloc(sz);
        await fh.read(b, 0, sz, body);
        const lo = b.readUInt32LE(8), hi = b.readUInt32LE(12);
        ds64DataSize = hi * 4294967296 + lo;
      }
      if (id === 'data' && sz === 0xffffffff && ds64DataSize > 0) sz = ds64DataSize;
      if (sz < 0 || body + sz > fileSize + 2) break;
      if (!skipIds.has(id) && wantIds.has(id) && sz > 0 && sz <= maxChunkBytes) {
        const data = Buffer.alloc(sz);
        const rd = await fh.read(data, 0, sz, body);
        if (rd.bytesRead > 0) chunks.push({ id, buf: data.subarray(0, rd.bytesRead) });
      }
      pos = body + sz + (sz & 1);
    }
  } catch { /* best effort */ } finally {
    if (fh) await fh.close().catch(() => {});
  }
  return chunks;
}

async function readTags(filePath, sliceBytes = 4 << 20, opts = null) {
  const skipPicture = !!(opts && opts.skipPicture);
  const skipTrailingChunks = !!(opts && opts.skipTrailingChunks);
  const maxChunkBytes = (opts && opts.maxChunkBytes) ? opts.maxChunkBytes : (4 << 20);
  const groups = [];
  const flat = {};
  let picture = null;

  const setFlat = (label, val) => {
    if (!val) return;
    if (/专辑艺术家/.test(label)) { if (!flat.albumArtist) flat.albumArtist = val; return; }
    if (/标题|Title/i.test(label) && !flat.title) flat.title = val;
    else if (/声音设计师|Designer|艺术家|Artist|Originator/i.test(label) && !flat.artist) flat.artist = val;
    else if (/专辑|音色库|Album|Library|产品/i.test(label) && !flat.album) flat.album = val;
    else if (/注释|Comment|描述|Description/i.test(label) && !flat.comment) flat.comment = val;
    else if (/日期|Date|年份/i.test(label) && !flat.date) flat.date = val;
    else if (/子分类|SubCategory/i.test(label) && !flat.subCategory) flat.subCategory = val;
    else if (/风格|Genre|类别|分类|Category/i.test(label) && !flat.genre) flat.genre = val;
    else if (/关键词|Keywords|IKEY/i.test(label) && !flat.keywords) flat.keywords = val;
    else if (/话筒|Microphone|MIC/i.test(label) && !flat.microphone) flat.microphone = val;
    else if (/BPM|Tempo/i.test(label) && !flat.bpm) flat.bpm = val;
    else if (/调性|Key/i.test(label) && !flat.key) flat.key = val;
    else if (/来源|Source/i.test(label) && !flat.source) flat.source = val;
    else if (/地点|Location/i.test(label) && !flat.location) flat.location = val;
    else if (/版权|Copyright/i.test(label) && !flat.copyright) flat.copyright = val;
  };
  const sink = {
    text: (label, val) => { if (val) setFlat(label, val); },
    picture: (pic) => {
      if (picture || !pic || pic.bytes <= 64) return;
      // 批量探测模式只记封面元信息，不保留多 MB Buffer，彻底杜绝大库导入内存暴涨
      picture = skipPicture ? { mime: pic.mime, type: pic.type, bytes: pic.bytes, description: pic.description, data: null } : pic;
    }
  };

  try {
    const head = await readSlice(filePath, Math.max(64 * 1024, sliceBytes | 0), false);
    if (!head) return { groups: [], flat, picture };
    const { buf } = head;

    const riff = latin1(buf, 0, 4) === 'RIFF' || latin1(buf, 0, 4) === 'RF64' || latin1(buf, 0, 4) === 'BW64';
    const form = latin1(buf, 0, 4) === 'FORM';

    if (riff) {
      const want = new Set(['bext', 'iXML', 'ixml', 'LIST', 'cue ', 'id3 ', 'ID3 ', 'XMP ', 'XMP_']);
      const chunks = skipTrailingChunks ? [] : await readContainerMetaChunks(filePath, false, new Set(['data', 'fmt ', 'JUNK', 'PAD ', 'FLLR']), want, maxChunkBytes);
      const infoRows = [], bextGroups = [], ixmlRows = [], xmpRows = [], id3rows = [], cuePoints = [], adtls = [];
      let wavSr = 48000;
      {
        let fp = 12;
        while (fp + 8 <= buf.length) {
          const cid = latin1(buf, fp, 4);
          const csz = buf.readUInt32LE(fp + 4);
          if (cid === 'fmt ' && csz >= 16 && fp + 24 <= buf.length) {
            const f = parseFmtChunk(buf, fp + 8, Math.min(csz, buf.length - (fp + 8)));
            if (f && f.sampleRate > 0) wavSr = f.sampleRate;
            break;
          }
          if (cid === 'data' || csz < 0) break;
          fp += 8 + csz + (csz & 1);
        }
      }
      if (skipTrailingChunks) {
        let p = 12;
        while (p + 8 <= buf.length) {
          const cid = latin1(buf, p, 4);
          const csz = buf.readUInt32LE(p + 4);
          const cbody = p + 8;
          if (cid === 'data' || csz < 0 || cbody + csz > buf.length) break;
          if (want.has(cid)) chunks.push({ id: cid, buf: buf.subarray(cbody, cbody + csz) });
          p = cbody + csz + (csz & 1);
        }
      }
      for (const ch of chunks) {
        if (ch.id === 'bext') {
          bextGroups.push(...parseBext(ch.buf, 0, ch.buf.length));
          const rawB = parseBextRaw(ch.buf, 0, ch.buf.length);
          if (rawB && rawB.timeRefSamples > 0) flat.timeRefSamples = rawB.timeRefSamples;
        } else if (ch.id === 'iXML' || ch.id === 'ixml') {
          const xmlStr = ch.buf.toString('utf8');
          ixmlRows.push(...parseXmlFlat(xmlStr));
          const stIxml = parseIxmlStructured(xmlStr);
          if (stIxml.syncPointSamples != null) {
            flat.syncPointSamples = stIxml.syncPointSamples;
            flat.syncPointSec = stIxml.syncPointSamples / wavSr;
          }
          if (stIxml.ucs) {
            if (stIxml.ucs.catId && !flat.ucsCatId) flat.ucsCatId = stIxml.ucs.catId;
            if (stIxml.ucs.category && !flat.genre) flat.genre = stIxml.ucs.category;
            if (stIxml.ucs.subCategory && !flat.subCategory) flat.subCategory = stIxml.ucs.subCategory;
            if (stIxml.ucs.fxName && !flat.title) flat.title = stIxml.ucs.fxName;
            if (stIxml.ucs.keywords && !flat.keywords) flat.keywords = stIxml.ucs.keywords;
            if (stIxml.ucs.designer && !flat.artist) flat.artist = stIxml.ucs.designer;
            if (stIxml.ucs.library && !flat.album) flat.album = stIxml.ucs.library;
          }
        } else if (ch.id === 'cue ') {
          cuePoints.push(...parseWavCueChunk(ch.buf, 0, ch.buf.length));
        } else if (ch.id === 'LIST') {
          if (ch.buf.length >= 4 && latin1(ch.buf, 0, 4).toLowerCase() === 'adtl') {
            adtls.push(parseAdtlList(ch.buf, 0, ch.buf.length));
          } else {
            infoRows.push(...parseInfoList(ch.buf, 0, ch.buf.length));
          }
        } else if (ch.id === 'id3 ' || ch.id === 'ID3 ') {
          parseId3Frames(ch.buf, 0, ch.buf.length, {
            text: (label, val) => { if (val) id3rows.push([label, val]); },
            picture: (pic) => sink.picture(pic)
          });
        } else if (ch.id === 'XMP ' || ch.id === 'XMP_') xmpRows.push(...parseXmpFlat(ch.buf.toString('utf8')));
      }
      if (cuePoints.length) {
        const cues = combineWavCues(cuePoints, adtls, wavSr);
        if (cues.length) {
          flat.cues = cues;
          groups.push({
            key: 'cue',
            title: `WAV Cue / Regions (${cues.length})`,
            rows: cues.slice(0, 32).map((c, idx) => [
              c.label || `Cue ${idx + 1}`,
              c.isRegion ? `${c.startSec.toFixed(3)}s – ${c.endSec.toFixed(3)}s` : `${c.startSec.toFixed(3)}s`
            ])
          });
        }
      }
      if (id3rows.length) groups.push({ key: 'id3', title: 'ID3', rows: id3rows });
      if (bextGroups.length) groups.push({ key: 'bext', title: 'BWF bext', rows: bextGroups });
      if (ixmlRows.length) groups.push({ key: 'ixml', title: 'iXML', rows: ixmlRows });
      if (infoRows.length) groups.push({ key: 'info', title: 'LIST-INFO', rows: infoRows });
      if (xmpRows.length) groups.push({ key: 'xmp', title: 'XMP', rows: xmpRows });
    } else if (form) {
      const want = new Set(['NAME', 'AUTH', '(c) ', 'ANNO', 'ID3 ', 'id3 ', 'APPL']);
      const chunks = await readContainerMetaChunks(filePath, true, new Set(['SSND', 'COMM']), want);
      const textRows = [], id3rows = [];
      for (const ch of chunks) {
        const label = { NAME: '标题', AUTH: '艺术家', '(c) ': '版权', ANNO: '注释' }[ch.id];
        if (label) {
          const val = trimNul(ch.buf.toString('utf8'));
          if (val) textRows.push([label, val]);
        } else if (ch.id === 'ID3 ' || ch.id === 'id3 ') {
          parseId3Frames(ch.buf, 0, ch.buf.length, {
            text: (l, v) => { if (v) id3rows.push([l, v]); },
            picture: (pic) => sink.picture(pic)
          });
        } else if (ch.id === 'APPL') {
          textRows.push(['APPL', trimNul(ch.buf.toString('latin1', 0, Math.min(ch.buf.length, 64)))]);
        }
      }
      if (id3rows.length) groups.push({ key: 'id3', title: 'ID3', rows: id3rows });
      if (textRows.length) groups.push({ key: 'aiff', title: 'AIFF 文本块', rows: textRows });
    } else if (latin1(buf, 0, 4) === 'fLaC') {
      const meta = parseFlacMeta(buf, buf.length);
      if (meta.rows.length) groups.push({ key: 'flac', title: 'FLAC 标签', rows: meta.rows });
      if (meta.picture) picture = meta.picture;
    } else if (latin1(buf, 0, 4) === 'OggS') {
      const ogg = parseOggTags(buf, buf.length);
      if (ogg.rows.length) groups.push({ key: 'ogg', title: 'Ogg 标签', rows: ogg.rows });
      if (ogg.picture) picture = ogg.picture;
    } else if (latin1(buf, 4, 4) === 'ftyp' || latin1(buf, 4, 4) === 'moov') {
      const mp4head = parseMp4Tags(buf, buf.length);
      if (mp4head.rows.length) groups.push({ key: 'mp4', title: 'MP4 标签', rows: mp4head.rows });
      if (mp4head.picture) picture = mp4head.picture;
      if (!mp4head.rows.length || !picture) {
        const tail = await readSlice(filePath, 4 << 20, true);
        if (tail && tail.offset > 0) {
          const mp4tail = parseMp4Tags(tail.buf, tail.buf.length);
          if (!mp4head.rows.length && mp4tail.rows.length) groups.push({ key: 'mp4', title: 'MP4 标签', rows: mp4tail.rows });
          if (!picture && mp4tail.picture) picture = mp4tail.picture;
        }
      }
    }

    // 裸 ID3（mp3 最常见）：文件头就是 ID3
    if (latin1(buf, 0, 3) === 'ID3') {
      const rows = [];
      const wrapped = {
        text: (label, val) => { if (val) rows.push([label, val]); setFlat(label, val); },
        picture: (pic) => sink.picture(pic)
      };
      parseId3Frames(buf, 0, buf.length, wrapped);
      if (rows.length) groups.push({ key: 'id3', title: 'ID3', rows });
    }

    // 文件尾部可能还有 ID3v1（老 mp3）
    const tail = await readSlice(filePath, 128, true);
    if (tail && tail.fileSize >= 128 && latin1(tail.buf, 0, 3) === 'TAG') {
      const t = (from, len) => trimNul(tail.buf.toString('latin1', from, from + len));
      const rows = [];
      if (t(3, 30)) rows.push(['标题', t(3, 30)]);
      if (t(33, 30)) rows.push(['艺术家', t(33, 30)]);
      if (t(63, 30)) rows.push(['专辑', t(63, 30)]);
      if (t(93, 4)) rows.push(['年份', t(93, 4)]);
      if (t(97, 30)) rows.push(['注释', t(97, 30)]);
      if (rows.length && !groups.some((g) => g.key === 'id3')) {
        groups.push({ key: 'id3v1', title: 'ID3v1', rows });
      }
    }
  } catch {
    /* best effort */
  }

  for (const g of groups) for (const [label, val] of g.rows) setFlat(label, val);
  return { groups: wrapRows(groups), flat, picture };
}

// ---------------------------------------------------------------------------
// Cover art
// ---------------------------------------------------------------------------
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);

function mimeForImageExt(ext) {
  switch (ext) {
    case '.png': return 'image/png';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    case '.bmp': return 'image/bmp';
    default: return 'image/jpeg';
  }
}

const ART_SUBDIR_RE = /^(?:artwork|art|cover|covers|coverart|cover ?art|images|pictures|packshots?|_artwork|artwork ?\d+)$/i;
const PREFERRED_ART_RE = /^(?:cover|folder|front|album|packshot|artwork|thumb)/i;

// 目录内容缓存：同一次导入会有成百上千个文件问同一个目录，readdir 只做一次。
const dirListingCache = new Map();

async function listDir(dir) {
  const hit = dirListingCache.get(dir);
  if (hit) return hit;
  const out = { files: [], dirs: [] };
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile()) {
        if (IMAGE_EXTS.has(path.extname(e.name).toLowerCase())) out.files.push(e.name);
      } else if (e.isDirectory()) {
        out.dirs.push(e.name);
      }
    }
    out.files.sort((a, b) => a.localeCompare(b));
  } catch { /* 目录读不了就当没有图 */ }
  if (dirListingCache.size > 4096) dirListingCache.clear();
  dirListingCache.set(dir, out);
  return out;
}

/**
 * 在一组图片里挑一张：与音频同名 > cover/folder/front 之类的常规名 >
 * 与目录同名 > 目录里只有一张。
 */
function pickArt(images, audioBase, dirBase) {
  if (!images.length) return null;
  const lower = (s) => s.toLowerCase();
  const sameAsAudio = images.find((n) => lower(path.parse(n).name) === audioBase);
  if (sameAsAudio) return sameAsAudio;
  const conventional = images.find((n) => PREFERRED_ART_RE.test(n));
  if (conventional) return conventional;
  const wantDir = dirBase ? lower(dirBase) : '';
  const sameAsDir = wantDir ? images.find((n) => lower(path.parse(n).name) === wantDir) : null;
  if (sameAsDir) return sameAsDir;
  return images.length === 1 ? images[0] : null;
}

/**
 * Cover for one audio file: embedded first (APIC / FLAC PICTURE / MP4 covr),
 * then the folder artwork sound libraries ship next to the audio
 * (cover.*, folder.*, front.*, album*) — the same convention Soundminer and
 * BaseHead use, so an imported folder gets its picture automatically.
 */
async function extractCover(filePath) {
  try {
    const tags = await readTags(filePath);
    if (tags.picture && tags.picture.data && tags.picture.data.length > 64) {
      return {
        ok: true,
        mime: tags.picture.mime || 'image/jpeg',
        data: tags.picture.data,
        source: 'embedded',
        from: filePath,
        rel: null
      };
    }
  } catch { /* fall through to folder art */ }

  const startDir = path.dirname(filePath);
  const startBase = path.basename(startDir);
  const audioBase = path.parse(filePath).name.toLowerCase();

  const finish = async (full, source) => {
    const st = await fsp.stat(full);
    if (!st.isFile() || st.size < 32 || st.size > (16 << 20)) {
      return { ok: false, reason: 'bad-image' };
    }
    const data = await fsp.readFile(full);
    return {
      ok: true,
      mime: mimeForImageExt(path.extname(full).toLowerCase()),
      data,
      source,
      from: full,
      rel: path.relative(startDir, full) || path.basename(full)
    };
  };

  try {
    let ambiguous = false;
    let dir = startDir;

    // 0 = 音频自己那层，1 和 2 = 往上两级（很多音效包把封面放在包根）
    for (let level = 0; level <= 2; level++) {
      const listing = await listDir(dir);
      const dirBase = level === 0 ? startBase : path.basename(dir);

      // 先看这一层里的封面目录：Artwork / Covers / Images / Pictures …
      for (const d of listing.dirs) {
        if (!ART_SUBDIR_RE.test(d)) continue;
        const sub = await listDir(path.join(dir, d));
        const pick = pickArt(sub.files, audioBase, dirBase);
        if (pick) return await finish(path.join(dir, d, pick), 'artwork');
      }

      // 再看这一层目录本身放的图
      const here = pickArt(listing.files, audioBase, dirBase);
      if (here) return await finish(path.join(dir, here), level === 0 ? 'folder' : 'ancestor');

      if (level === 0 && listing.files.length > 1) ambiguous = true;

      const parent = path.dirname(dir);
      if (!parent || parent === dir) break; // 到盘根了
      dir = parent;
    }

    return { ok: false, reason: ambiguous ? 'ambiguous' : 'no-cover' };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

// ---------------------------------------------------------------------------
// Trim: write one region of a parsed PCM file out as a plain WAV
// ---------------------------------------------------------------------------
/**
 * Copy [startSec, endSec) of `pcm` into a new WAV file, keeping the source
 * sample rate, channel count and bit depth (float stays float).
 *
 * This is the "portable edit" path: the library file is never modified, and a
 * DAW gets a normal WAV it can drop on a track. Only formats we parse
 * ourselves (WAV/BWF/RF64/W64 and AIFF/AIFC, uncompressed) can be trimmed —
 * anything Chromium has to decode has no sample reader here.
 *
 * @returns {Promise<{path:string, frames:number, bytes:number}|null>}
 */
async function writeWavRegion(pcm, startSec, endSec, destPath) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) return null;
  const sr = Math.round(valid.sampleRate);
  const channels = valid.channels;
  const inBlock = valid.blockAlign;
  const bytesPerSample = valid.bytesPerSample;
  const framesTotal = valid.frames;
  const from = Math.max(0, Math.min(framesTotal, Math.floor(Math.max(0, Number(startSec) || 0) * sr)));
  const to = Math.max(from, Math.min(framesTotal, Math.ceil(Math.max(0, Number(endSec) || 0) * sr)));
  const frames = to - from;
  if (frames <= 0) return null;

  const isFloat = valid.isFloat;
  const outBits = isFloat ? 32 : Math.min(32, Math.max(16, pcm.bitDepth || bytesPerSample * 8));
  const outBytes = outBits / 8;
  const outBlock = outBytes * channels;
  const dataBytes = frames * outBlock;
  if (dataBytes > 0xFFFFFFFF - 36) return null;

  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !valid.bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, inBlock, channels, bytesPerSample,
                                    isFloat, valid.bigEndian, is8bitUnsigned);

  // Bit-exact fast path: same integer width going out as coming in.
  const rawCopy = !isFloat && outBits === bytesPerSample * 8 && bytesPerSample >= 2;
  const swapEndian = rawCopy && valid.bigEndian;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(isFloat ? 3 : 1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * outBlock, 28);
  header.writeUInt16LE(outBlock, 32);
  header.writeUInt16LE(outBits, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);

  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const fh = await fsp.open(pcm.path, 'r');
  const writer = createSafeFileWriter(destPath);
  const chunkFrames = Math.max(1, Math.floor((1 << 20) / inBlock));
  const inBuf = Buffer.allocUnsafe(chunkFrames * inBlock);
  let pos = valid.dataOffset + from * inBlock;
  let left = frames;
  let ok = false;

  try {
    await writer.write(header);
    while (left > 0) {
      const wantFrames = Math.min(chunkFrames, left);
      const n = await readAt(fh, inBuf, 0, wantFrames * inBlock, pos);
      const got = Math.floor(n / inBlock);
      if (got <= 0) break;

      if (rawCopy) {
        const outBuf = Buffer.from(inBuf.subarray(0, got * inBlock));
        if (swapEndian) {
          for (let i = 0; i < outBuf.length; i += outBytes) {
            for (let a = 0, b = outBytes - 1; a < b; a++, b--) {
              const t = outBuf[i + a];
              outBuf[i + a] = outBuf[i + b];
              outBuf[i + b] = t;
            }
          }
        }
        await writer.write(outBuf);
        pos += got * inBlock;
        left -= got;
        continue;
      }

      const outBuf = Buffer.allocUnsafe(got * outBlock);
      let o = 0;
      for (let f = 0; f < got; f++) {
        for (let c = 0; c < channels; c++) {
          let v = reader(inBuf, f * channels + c);
          if (!Number.isFinite(v)) v = 0;
          if (isFloat) {
            // 32-bit Float 取消 [-1, 1] 硬削波，保留 >0 dBFS 动态余量
            outBuf.writeFloatLE(v, o);
            o += 4;
          } else {
            if (v > 1) v = 1; else if (v < -1) v = -1;
            if (outBytes === 2) {
              outBuf.writeInt16LE(Math.round(v * 32767), o);
              o += 2;
            } else if (outBytes === 3) {
              const q = Math.round(v * 8388607);
              outBuf[o] = q & 0xff;
              outBuf[o + 1] = (q >> 8) & 0xff;
              outBuf[o + 2] = (q >> 16) & 0xff;
              o += 3;
            } else {
              outBuf.writeInt32LE(Math.round(v * 2147483647), o);
              o += 4;
            }
          }
        }
      }
      await writer.write(outBuf);
      pos += got * inBlock;
      left -= got;
    }
    await writer.finish();
    ok = true;
  } finally {
    await fh.close().catch(() => {});
    if (!ok) await writer.abortAndCleanup();
  }

  return { path: destPath, frames: frames - left, bytes: dataBytes };
}

/**
 * 2.6.0 / 3.7.0 多声道无损拆单声道 WAV（流式分块提取 + 全生命周期 error 常驻监听 + 32-bit Float 保留 >0 dBFS 动态余量）。
 */
async function writeWavChannel(pcm, chIndex, destPath) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) return null;
  const sr = Math.round(valid.sampleRate);
  const channels = valid.channels;
  const inBlock = valid.blockAlign;
  const targetCh = Math.floor(Number(chIndex));
  if (targetCh < 0 || targetCh >= channels) return null;

  const bytesPerSample = valid.bytesPerSample;
  const frames = valid.frames;
  if (frames <= 0) return null;

  const isFloat = valid.isFloat;
  const outBits = isFloat ? 32 : Math.min(32, Math.max(16, pcm.bitDepth || bytesPerSample * 8));
  const outBytes = outBits / 8;
  const outBlock = outBytes; // mono: 1 channel
  const dataBytes = frames * outBlock;
  if (dataBytes > 0x7fffffff) return null;

  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !valid.bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, inBlock, channels, bytesPerSample,
                                    isFloat, valid.bigEndian, is8bitUnsigned);
  const rawCopy = !isFloat && outBits === bytesPerSample * 8 && bytesPerSample >= 2;
  const swapEndian = rawCopy && valid.bigEndian;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(isFloat ? 3 : 1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * outBlock, 28);
  header.writeUInt16LE(outBlock, 32);
  header.writeUInt16LE(outBits, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(dataBytes, 40);

  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const fh = await fsp.open(pcm.path, 'r');
  const writer = createSafeFileWriter(destPath);
  const chunkFrames = Math.max(1, Math.floor((1 << 20) / inBlock));
  const inBuf = Buffer.allocUnsafe(chunkFrames * inBlock);
  let pos = valid.dataOffset;
  let left = frames;
  let ok = false;

  try {
    await writer.write(header);
    while (left > 0) {
      const wantFrames = Math.min(chunkFrames, left);
      const n = await readAt(fh, inBuf, 0, wantFrames * inBlock, pos);
      const got = Math.floor(n / inBlock);
      if (got <= 0) break;
      const outBuf = Buffer.allocUnsafe(got * outBlock);
      if (rawCopy) {
        let o = 0;
        const chByteOff = targetCh * bytesPerSample;
        for (let f = 0; f < got; f++) {
          const base = f * inBlock + chByteOff;
          if (swapEndian) {
            for (let k = 0; k < outBytes; k++) outBuf[o + k] = inBuf[base + outBytes - 1 - k];
          } else {
            for (let k = 0; k < outBytes; k++) outBuf[o + k] = inBuf[base + k];
          }
          o += outBytes;
        }
      } else {
        let o = 0;
        for (let f = 0; f < got; f++) {
          let v = reader(inBuf, f * channels + targetCh);
          if (!Number.isFinite(v)) v = 0;
          if (isFloat) {
            // 32-bit Float 取消 [-1, 1] 硬削波，保留 >0 dBFS 动态余量
            outBuf.writeFloatLE(v, o);
            o += 4;
          } else {
            if (v > 1) v = 1; else if (v < -1) v = -1;
            if (outBytes === 2) { outBuf.writeInt16LE(Math.round(v * 32767), o); o += 2; }
            else if (outBytes === 3) {
              const q = Math.round(v * 8388607);
              outBuf[o] = q & 0xff; outBuf[o + 1] = (q >> 8) & 0xff; outBuf[o + 2] = (q >> 16) & 0xff;
              o += 3;
            } else { outBuf.writeInt32LE(Math.round(v * 2147483647), o); o += 4; }
          }
        }
      }
      await writer.write(outBuf);
      pos += got * inBlock;
      left -= got;
    }
    await writer.finish();
    ok = true;
  } finally {
    await fh.close().catch(() => {});
    if (!ok) await writer.abortAndCleanup();
  }
  return { path: destPath, frames: frames - left, bytes: dataBytes, channel: targetCh };
}

// ---------------------------------------------------------------------------
// Cache keys
// ---------------------------------------------------------------------------
function cacheKey(filePath, size, mtimeMs) {
  return crypto.createHash('sha1')
    .update(`${filePath}|${size}|${Math.round(mtimeMs)}`)
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Loudness / true-peak / spectrogram (all local, no ffmpeg, no Python)
// ---------------------------------------------------------------------------
// K-weighting 按 ITU-R BS.1770 的两级滤波器实现：高架 + 高通，系数用 RBJ 公式
// 按采样率现算，所以 44.1k / 48k / 96k 都成立，不是抄一组固定数字。
function kCoeffs(fs) {
  const shelf = biquadCoef('highshelf', fs, 1681.974450955533, 0.7071752369554196, 3.999843853973347);
  const hp = biquadCoef('highpass', fs, 38.13547087602444, 0.5003270373238773, 0);
  return { shelf, hp };
}

function biquadCoef(kind, fs, f0, q, gainDb) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / fs;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  let b0;
  let b1;
  let b2;
  let a0;
  let a1;
  let a2;
  if (kind === 'highshelf') {
    const alpha = (sin / 2) * Math.sqrt((A + 1 / A) * (1 / q - 1) + 2);
    const k = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cos + k);
    b1 = -2 * A * ((A - 1) + (A + 1) * cos);
    b2 = A * ((A + 1) + (A - 1) * cos - k);
    a0 = (A + 1) - (A - 1) * cos + k;
    a1 = 2 * ((A - 1) - (A + 1) * cos);
    a2 = (A + 1) - (A - 1) * cos - k;
  } else {
    const alpha = sin / (2 * q);
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = (1 + cos) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function biquadRun(c, x, st) {
  const y = c.b0 * x + c.b1 * st.x1 + c.b2 * st.x2 - c.a1 * st.y1 - c.a2 * st.y2;
  st.x2 = st.x1;
  st.x1 = x;
  st.y2 = st.y1;
  st.y1 = y;
  return y;
}

// 就地 FFT（radix-2），返回 re/im；只用于频谱图。
function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe;
        im[i + k + len / 2] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

const SPECTRUM_COLS = 320;
const SPECTRUM_ROWS = 96;
const SPECTRUM_FFT = 2048;

async function analyzeDeep(pcm, opts = {}) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) {
    return {
      ok: false,
      reason: 'malformed-pcm',
      duration: 0,
      channels: 0,
      sampleRate: 0,
      loudness: { integrated: -Infinity, peakDb: -Infinity, lra: 0, blocks: 0, segments: 0 },
      health: null,
      spectrum: null
    };
  }
  const {
    dataOffset, dataSize, sampleRate, channels, frames,
    blockAlign, bytesPerSample, isFloat, bigEndian
  } = valid;
  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, blockAlign, channels, bytesPerSample,
                                    isFloat, bigEndian, is8bitUnsigned);
  const chCount = Math.min(Math.max(1, channels), 8);

  const k = kCoeffs(sampleRate);
  const states = [];
  for (let c = 0; c < chCount; c++) {
    states.push({ shelf: { x1: 0, x2: 0, y1: 0, y2: 0 }, hp: { x1: 0, x2: 0, y1: 0, y2: 0 } });
  }

  const segFrames = Math.max(1, Math.round(sampleRate * 0.1));
  const segCount = Math.max(1, Math.min(720000, Math.ceil(frames / segFrames)));
  const segSq = new Float64Array(segCount * chCount);
  const segCnt = new Float64Array(segCount);
  let peak = 0;

  const chunkFrames = Math.max(1, Math.floor((1 << 20) / blockAlign));
  const allocFrames = Math.max(1, Math.min(chunkFrames, frames));
  const buf = Buffer.allocUnsafe(allocFrames * blockAlign);
  const fh = await fsp.open(pcm.path || '', 'r').catch(() => null);
  let pos = dataOffset;
  let remaining = dataSize;
  let frameBase = 0;
  let failed = !fh;
  try {
    while (!failed && remaining > 0) {
      const wantFrames = Math.min(allocFrames, Math.floor(remaining / blockAlign));
      if (wantFrames <= 0) break;
      const n = await readAt(fh, buf, 0, wantFrames * blockAlign, pos);
      if (!n || n <= 0) break;
      const nFrames = Math.floor(n / blockAlign);
      if (nFrames <= 0) break;
      for (let f = 0; f < nFrames; f++) {
        const base = f * channels;
        const seg = Math.min(segCount - 1, ((frameBase + f) / segFrames) | 0);
        segCnt[seg] += 1;
        for (let c = 0; c < chCount; c++) {
          let v = reader(buf, base + c);
          if (!Number.isFinite(v)) v = 0;
          const a = v < 0 ? -v : v;
          if (a > peak) peak = a;
          const st = states[c];
          v = biquadRun(k.shelf, v, st.shelf);
          v = biquadRun(k.hp, v, st.hp);
          if (!Number.isFinite(v)) v = 0;
          segSq[seg * chCount + c] += v * v;
        }
      }
      pos += nFrames * blockAlign;
      remaining -= nFrames * blockAlign;
      frameBase += nFrames;
    }
  } finally {
    if (fh) await fh.close().catch(() => {});
  }

  // 每 100 ms 段能量（K 加权后各声道均方和）
  const segEnergy = new Float64Array(segCount);
  for (let s = 0; s < segCount; s++) {
    const cnt = segCnt[s] || 1;
    let e = 0;
    for (let c = 0; c < chCount; c++) e += segSq[s * chCount + c] / cnt;
    segEnergy[s] = e;
  }

  const loudnessOf = (e) => (e > 0 ? -0.691 + 10 * Math.log10(e) : -Infinity);

  // 400 ms 块，75% 重叠（每 100 ms 一块）
  const blocks = [];
  for (let s = 0; s + 3 < segCount; s++) {
    const e = (segEnergy[s] + segEnergy[s + 1] + segEnergy[s + 2] + segEnergy[s + 3]) / 4;
    blocks.push({ e, l: loudnessOf(e) });
  }
  const absGate = Math.pow(10, (-70 + 0.691) / 10);
  const above = blocks.filter((b) => b.e > absGate);
  let integrated = -Infinity;
  if (above.length) {
    const mean = above.reduce((a, b) => a + b.e, 0) / above.length;
    const relGate = mean * Math.pow(10, -1);
    const kept = above.filter((b) => b.e > relGate);
    const m2 = kept.reduce((a, b) => a + b.e, 0) / Math.max(1, kept.length);
    integrated = loudnessOf(m2);
  }

  // 3 秒短时响度（给 LRA 用）
  const st = [];
  for (let s = 0; s + 29 < segCount; s += 10) {
    let e = 0;
    for (let i = 0; i < 30; i++) e += segEnergy[s + i];
    st.push(loudnessOf(e / 30));
  }
  st.sort((a, b) => a - b);
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : -Infinity);
  const lra = st.length >= 5 ? Math.max(0, pct(st, 0.95) - pct(st, 0.1)) : 0;

  let health = null;
  if (blocks.length >= 4) {
    const db = blocks.map((b) => b.l).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (db.length >= 4) {
      const median = pct(db, 0.5);
      const gate = pct(db, 1) - 20;
      const quiet = db.filter((v) => v < gate).length / db.length;
      health = {
        blocks: db.length,
        median: Math.round(median * 10) / 10,
        p10: Math.round(pct(db, 0.1) * 10) / 10,
        max: Math.round(pct(db, 1) * 10) / 10,
        spread: Math.round((pct(db, 1) - median) * 10) / 10,
        quietPct: Math.round(quiet * 1000) / 10,
      };
    }
  }

  // ---- spectrogram（随机访问 320 列 × 2048 帧）----
  let spectrum = null;
  if (opts.spectrum !== false && frames > SPECTRUM_FFT && fh) {
    const fh2 = await fsp.open(pcm.path || '', 'r').catch(() => null);
    if (fh2) {
      try {
        const cols = SPECTRUM_COLS;
        const rows = SPECTRUM_ROWS;
        const n = SPECTRUM_FFT;
        const out = Buffer.alloc(cols * rows);
        const re = new Float64Array(n);
        const im = new Float64Array(n);
        const win = new Float64Array(n);
        for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
        const nyq = sampleRate / 2;
        const fLo = 30;
        const fHi = Math.max(fLo + 10, Math.min(20000, nyq * 0.98));
        const logLo = Math.log(fLo);
        const logHi = Math.log(fHi);
        const bandEdges = new Int32Array(rows + 1);
        for (let r = 0; r <= rows; r++) {
          const hz = Math.exp(logLo + ((logHi - logLo) * r) / rows);
          bandEdges[r] = Math.min(n / 2 - 1, Math.max(1, Math.round((hz / nyq) * (n / 2))));
        }
        const readBuf = Buffer.allocUnsafe(n * blockAlign);
        for (let col = 0; col < cols; col++) {
          const startFrame = Math.round((col * (frames - n)) / Math.max(1, cols - 1));
          const got = await readAt(fh2, readBuf, 0, n * blockAlign, dataOffset + startFrame * blockAlign);
          const gotFrames = Math.floor(got / blockAlign);
          re.fill(0);
          im.fill(0);
          for (let f = 0; f < n; f++) {
            let v = 0;
            if (f < gotFrames) {
              for (let c = 0; c < Math.min(chCount, channels); c++) {
                const sv = reader(readBuf, f * channels + c);
                if (Number.isFinite(sv)) v += sv;
              }
              v /= Math.min(chCount, channels);
            }
            re[f] = v * win[f];
          }
          fftInPlace(re, im);
          for (let r = 0; r < rows; r++) {
            const a = bandEdges[r];
            const b = Math.max(a, bandEdges[r + 1] - 1);
            let m = 0;
            for (let k = a; k <= b; k++) {
              const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / (n / 4);
              if (mag > m) m = mag;
            }
            const db = 20 * Math.log10(m + 1e-9);
            const q = Math.max(0, Math.min(255, Math.round(((db + 96) / 96) * 255)));
            out[col * rows + r] = q;
          }
        }
        spectrum = { cols, rows, data: out };
      } finally {
        await fh2.close().catch(() => {});
      }
    }
  }

  return {
    ok: !failed,
    duration: sampleRate > 0 ? frames / sampleRate : 0,
    channels,
    sampleRate,
    loudness: {
      integrated,
      peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity,
      lra,
      blocks: blocks.length,
      segments: segCount
    },
    health,
    spectrum
  };
}

// 2.1.7 极速多频段频谱指纹提取（16 帧随机定位 1024-pt FFT，单文件仅 2~6ms，返回 36 维 Float32Array）
async function computeSpectralFeatures(pcm) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) return { ok: false, reason: 'bad-pcm' };
  const { dataOffset, dataSize, sampleRate, channels, frames, blockAlign, bytesPerSample, isFloat, bigEndian } = valid;
  const is8u = !isFloat && bytesPerSample === 1 && !bigEndian && pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, blockAlign, channels, bytesPerSample, isFloat, bigEndian, is8u);
  const chCount = Math.min(Math.max(1, channels), 8);
  const N = 1024, BANDS = 16, M = 16;
  const fh = await fsp.open(pcm.path, 'r').catch(() => null);
  if (!fh) return { ok: false, reason: 'open-failed' };

  const re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const nyq = sampleRate / 2;
  const fLo = 40, fHi = Math.min(18000, nyq * 0.96);
  const logLo = Math.log(fLo), logHi = Math.log(Math.max(fLo + 10, fHi));
  const edges = new Int32Array(BANDS + 1);
  for (let b = 0; b <= BANDS; b++) {
    const hz = Math.exp(logLo + ((logHi - logLo) * b) / BANDS);
    edges[b] = Math.min(N / 2 - 1, Math.max(1, Math.round((hz / nyq) * (N / 2))));
  }

  const readBuf = Buffer.allocUnsafe(N * blockAlign);
  const bandSum = new Float64Array(BANDS);
  const bandSq = new Float64Array(BANDS);
  const frameRms = new Float64Array(M);
  let wSum = 0, centSum = 0, rollSum = 0, flatSum = 0, globalPeak = 0;
  const span = Math.max(0, frames - N);

  try {
    for (let w = 0; w < M; w++) {
      const startFrame = span > 0 ? Math.round(((0.02 + 0.96 * (w / (M - 1))) * span)) : 0;
      const got = await readAt(fh, readBuf, 0, Math.min(N * blockAlign, dataSize), dataOffset + startFrame * blockAlign);
      const gotF = Math.floor(got / blockAlign);
      re.fill(0); im.fill(0);
      let sq = 0;
      for (let f = 0; f < N; f++) {
        let v = 0;
        if (f < gotF) {
          for (let c = 0; c < chCount; c++) {
            const sv = reader(readBuf, f * channels + c);
            if (Number.isFinite(sv)) v += sv;
          }
          v /= chCount;
        }
        const av = v < 0 ? -v : v;
        if (av > globalPeak) globalPeak = av;
        sq += v * v;
        re[f] = v * win[f];
      }
      const rms = Math.sqrt(sq / N);
      frameRms[w] = rms;
      fftInPlace(re, im);

      const mag = new Float64Array(N / 2);
      let totE = 0, logGeo = 0, centNum = 0;
      for (let k = 1; k < N / 2; k++) {
        const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / (N / 2);
        mag[k] = m;
        const e = m * m;
        totE += e;
        logGeo += Math.log(m + 1e-9);
        centNum += e * (k / (N / 2));
      }
      const bVal = new Float64Array(BANDS);
      let bNorm = 0;
      for (let b = 0; b < BANDS; b++) {
        const a = edges[b], eIdx = Math.max(a, edges[b + 1] - 1);
        let s = 0;
        for (let k = a; k <= eIdx; k++) s += mag[k];
        const lv = Math.log1p(40 * (s / (eIdx - a + 1)));
        bVal[b] = lv;
        bNorm += lv * lv;
      }
      bNorm = Math.sqrt(bNorm) || 1;
      const wt = rms + 1e-4;
      wSum += wt;
      for (let b = 0; b < BANDS; b++) {
        const nv = bVal[b] / bNorm;
        bandSum[b] += nv * wt;
        bandSq[b] += nv * nv * wt;
      }
      const centHz = totE > 1e-12 ? (centNum / totE) * nyq : fLo;
      const centN = Math.max(0, Math.min(1, (Math.log(Math.max(fLo, centHz)) - logLo) / (logHi - logLo)));
      let acc = 0, rollBin = 1;
      const rTgt = totE * 0.85;
      for (let k = 1; k < N / 2; k++) { acc += mag[k] * mag[k]; if (acc >= rTgt) { rollBin = k; break; } }
      const rollHz = (rollBin / (N / 2)) * nyq;
      const rollN = Math.max(0, Math.min(1, (Math.log(Math.max(fLo, rollHz)) - logLo) / (logHi - logLo)));
      const arith = (mag.reduce((p, x) => p + x, 0) / (N / 2 - 1)) + 1e-9;
      const flatN = Math.max(0, Math.min(1, Math.exp(logGeo / (N / 2 - 1)) / arith));
      centSum += centN * wt;
      rollSum += rollN * wt;
      flatSum += flatN * wt;
    }
  } finally {
    await fh.close().catch(() => {});
  }

  const vec = new Float32Array(36);
  let tNorm = 0;
  for (let b = 0; b < BANDS; b++) { vec[b] = bandSum[b] / (wSum || 1); tNorm += vec[b] * vec[b]; }
  tNorm = Math.sqrt(tNorm) || 1;
  for (let b = 0; b < BANDS; b++) vec[b] /= tNorm;

  let eNorm = 0, meanRms = 0, maxJump = 0;
  for (let i = 0; i < 8; i++) {
    const v = (frameRms[i * 2] + frameRms[i * 2 + 1]) * 0.5;
    vec[16 + i] = v; eNorm += v * v; meanRms += v;
    if (i > 0) maxJump = Math.max(maxJump, Math.abs(v - vec[16 + i - 1]));
  }
  eNorm = Math.sqrt(eNorm) || 1;
  for (let i = 0; i < 8; i++) vec[16 + i] /= eNorm;
  meanRms /= 8;

  let sNorm = 0;
  for (let i = 0; i < 8; i++) {
    const b0 = i * 2, b1 = i * 2 + 1;
    const m0 = bandSum[b0] / (wSum || 1), v0 = Math.max(0, bandSq[b0] / (wSum || 1) - m0 * m0);
    const m1 = bandSum[b1] / (wSum || 1), v1 = Math.max(0, bandSq[b1] / (wSum || 1) - m1 * m1);
    const sd = (Math.sqrt(v0) + Math.sqrt(v1)) * 0.5;
    vec[24 + i] = sd; sNorm += sd * sd;
  }
  sNorm = Math.sqrt(sNorm) || 1;
  for (let i = 0; i < 8; i++) vec[24 + i] /= sNorm;

  const crest = Math.min(1, Math.log1p(globalPeak / (meanRms + 1e-5)) / Math.log(18));
  const jumpN = Math.min(1, maxJump / (meanRms + 1e-4) * 0.45);
  const centroid = centSum / (wSum || 1);
  const rolloff = rollSum / (wSum || 1);
  const flatness = flatSum / (wSum || 1);
  const transient = Math.max(0, Math.min(1, crest * 0.58 + jumpN * 0.42));
  vec[32] = centroid; vec[33] = rolloff; vec[34] = flatness; vec[35] = transient;

  return {
    ok: true,
    duration: sampleRate > 0 ? frames / sampleRate : 0,
    vec,
    centroid, rolloff, flatness, transient
  };
}

// ---------------------------------------------------------------------------
// WAV 元数据写回（RIFF LIST/INFO）
// ---------------------------------------------------------------------------
const INFO_IDS = {
  title: 'INAM',
  artist: 'IART',
  genre: 'IGNR',
  comment: 'ICMT',
  keywords: 'IKEY',
  software: 'ISFT',
  date: 'ICRD',
  engineer: 'IENG',
  technician: 'ITCH',
  source: 'ISRC'
};

function buildInfoChunk(fields) {
  const parts = [];
  for (const [key, id] of Object.entries(INFO_IDS)) {
    const raw = fields && fields[key];
    if (raw == null) continue;
    const text = String(raw);
    if (!text) continue;
    // 3.7.0 统一 UTF-8 编码写回，完整保留中/日/韩等 Unicode 元数据，不再被 latin1 截断损毁
    const body = Buffer.from(text + '\0', 'utf8');
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(body.length, 4);
    parts.push(head, body);
    if (body.length % 2) parts.push(Buffer.alloc(1));
  }
  if (!parts.length) return null;
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(12);
  head.write('LIST', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('INFO', 8, 'latin1');
  return Buffer.concat([head, body]);
}

async function writeWavInfo(filePath, fields, opts = {}) {
  const info = buildInfoChunk(fields);
  if (!info) return { ok: false, reason: 'no-fields' };

  const fh = await fsp.open(filePath, 'r').catch(() => null);
  if (!fh) return { ok: false, reason: 'open-failed' };
  const chunks = [];
  let hasFmt = false;
  let hasData = false;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size < 20) return { ok: false, reason: 'not-wav' };
    const head = Buffer.alloc(12);
    const rdHead = await fh.read(head, 0, 12, 0);
    if (rdHead.bytesRead < 12) return { ok: false, reason: 'not-wav' };
    const magic = head.toString('latin1', 0, 4);
    if (magic === 'RF64' || magic === 'BW64') return { ok: false, reason: 'rf64-unsupported' };
    if (magic !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') {
      return { ok: false, reason: 'not-wav' };
    }
    const riffSize = head.readUInt32LE(4);
    if (riffSize === 0xffffffff) return { ok: false, reason: 'unclosed-riff' };

    let pos = 12;
    let guard = 0;
    while (pos < st.size) {
      if (guard++ > 2048) return { ok: false, reason: 'too-many-chunks' };
      // 尾部单字节对齐填充容忍，其余不足 8 字节则视为截断文件，拒绝原地覆盖
      if (st.size - pos === 1) break;
      if (pos + 8 > st.size) return { ok: false, reason: 'truncated-chunk-header' };
      const ch = Buffer.alloc(8);
      const n = await fh.read(ch, 0, 8, pos).then((r) => r.bytesRead).catch(() => 0);
      if (n < 8) return { ok: false, reason: 'truncated-chunk-header' };
      const id = ch.toString('latin1', 0, 4);
      const size = ch.readUInt32LE(4);
      // 严格校验 RIFF 块 ID、未封口 0xFFFFFFFF 块及越界块，异常直接安全中止不改动原文件
      if (!/^[\x20-\x7e]{4}$/.test(id)) return { ok: false, reason: 'invalid-chunk-id' };
      if (size === 0xffffffff) return { ok: false, reason: 'unclosed-chunk' };
      const dataPos = pos + 8;
      if (dataPos + size > st.size) return { ok: false, reason: 'truncated-chunk' };

      chunks.push({ id, size, pos, dataPos });
      if (id === 'fmt ') hasFmt = true;
      if (id === 'data') hasData = true;
      const pad = size % 2;
      const nextPos = dataPos + size + pad;
      if (nextPos > st.size) {
        if (pad === 1 && dataPos + size === st.size) {
          pos = st.size;
          break;
        }
        return { ok: false, reason: 'truncated-chunk' };
      }
      pos = nextPos;
    }
  } finally {
    await fh.close().catch(() => {});
  }
  if (!chunks.length || !hasFmt || !hasData) return { ok: false, reason: 'incomplete-wav' };

  const tmp = `${filePath}.sb-tmp-${process.pid}-${Date.now()}`;
  const out = await fsp.open(tmp, 'w').catch(() => null);
  if (!out) return { ok: false, reason: 'tmp-failed' };
  let writeOk = false;
  try {
    const header = Buffer.alloc(12);
    header.write('RIFF', 0, 'latin1');
    header.writeUInt32LE(0, 4);
    header.write('WAVE', 8, 'latin1');
    await out.write(header, 0, 12, 0);
    let written = 12;
    const src = await fsp.open(filePath, 'r');
    const cache = Buffer.allocUnsafe(4 << 20);
    try {
      let inserted = false;
      for (const c of chunks) {
        if (c.id === 'LIST' && c.size >= 4) {
          const listTag = Buffer.alloc(4);
          const gotTag = await src.read(listTag, 0, 4, c.dataPos);
          if (gotTag.bytesRead === 4 && listTag.toString('latin1') === 'INFO') {
            continue;
          }
        }
        const chHead = Buffer.alloc(8);
        chHead.write(c.id, 0, 'latin1');
        chHead.writeUInt32LE(c.size, 4);
        await out.write(chHead, 0, 8, written);
        written += 8;
        let left = c.size;
        let at = c.dataPos;
        while (left > 0) {
          const want = Math.min(cache.length, left);
          const got = await src.read(cache, 0, want, at);
          if (!got.bytesRead) throw new Error('unexpected-eof');
          await out.write(cache, 0, got.bytesRead, written);
          written += got.bytesRead;
          at += got.bytesRead;
          left -= got.bytesRead;
        }
        if (c.size % 2) {
          await out.write(Buffer.alloc(1), 0, 1, written);
          written += 1;
        }
        if (!inserted && c.id === 'fmt ') {
          await out.write(info, 0, info.length, written);
          written += info.length;
          inserted = true;
        }
      }
      if (!inserted) {
        await out.write(info, 0, info.length, written);
        written += info.length;
      }
    } finally {
      await src.close().catch(() => {});
    }
    if (written - 8 > 0xFFFFFFFF) {
      throw new Error('wav-exceeds-4gb-riff-limit');
    }
    const fix = Buffer.alloc(4);
    fix.writeUInt32LE(written - 8, 4 - 4);
    await out.write(fix, 0, 4, 4);
    await out.sync().catch(() => {});
    writeOk = true;
  } catch (err) {
    await out.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: String((err && err.message) || 'write-failed') };
  }
  await out.close().catch(() => {});
  if (!writeOk) {
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'write-failed' };
  }

  // 替换原文件前先校验临时 WAV 完整可解析
  let verified = false;
  const vfh = await fsp.open(tmp, 'r').catch(() => null);
  if (vfh) {
    try {
      const vst = await vfh.stat();
      const vinfo = await parseWavFromFile(vfh, vst.size);
      verified = !!(vinfo && vinfo.kind === 'pcm' && vinfo.frames >= 0);
    } finally {
      await vfh.close().catch(() => {});
    }
  }
  if (!verified) {
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'verify-failed' };
  }

  const keepBackup = opts && opts.keepBackup !== false;
  const bak = filePath + '.bak';
  const swapBak = `${filePath}.sb-swap-${process.pid}-${Date.now()}`;
  try {
    if (keepBackup) {
      // 保留一份原文件备份；若尚无 .bak 则保留初始原版，否则更新前先移至临时槽再替换
      if (!fs.existsSync(bak)) {
        await fsp.rename(filePath, bak);
        await fsp.rename(tmp, filePath);
      } else {
        await fsp.rename(filePath, swapBak);
        await fsp.rename(tmp, filePath);
        await fsp.unlink(swapBak).catch(() => {});
      }
    } else {
      await fsp.rename(filePath, swapBak);
      await fsp.rename(tmp, filePath);
      await fsp.unlink(swapBak).catch(() => {});
    }
  } catch {
    if (fs.existsSync(swapBak) && !fs.existsSync(filePath)) {
      await fsp.rename(swapBak, filePath).catch(() => {});
    } else if (fs.existsSync(bak) && !fs.existsSync(filePath)) {
      await fsp.rename(bak, filePath).catch(() => {});
    }
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'replace-failed' };
  }
  const st = await fsp.stat(filePath).catch(() => null);
  return { ok: true, bytes: st ? st.size : 0, infoBytes: info.length, backupPath: keepBackup ? bak : '' };
}

// ---------------------------------------------------------------------------
// 3.7.0 Phase 3: 毫秒级瞬态/静音阈值自动拆条（基于峰值包络，0 改原文件，0 磁盘膨胀）
// ---------------------------------------------------------------------------
function detectSubclipsFromPeaks(peaks, durationHint = 0, opts = {}) {
  const thresholdDb = Number.isFinite(Number(opts.thresholdDb)) ? Math.max(-90, Math.min(-3, Number(opts.thresholdDb))) : -42;
  const minSilenceMs = Number.isFinite(Number(opts.minSilenceMs)) ? Math.max(10, Math.min(10000, Number(opts.minSilenceMs))) : 180;
  const minClipMs = Number.isFinite(Number(opts.minClipMs)) ? Math.max(10, Math.min(30000, Number(opts.minClipMs))) : 80;
  const preRollMs = Number.isFinite(Number(opts.preRollMs)) ? Math.max(0, Math.min(2000, Number(opts.preRollMs))) : 8;
  const tailMs = Number.isFinite(Number(opts.tailMs)) ? Math.max(0, Math.min(5000, Number(opts.tailMs))) : 60;

  if (!peaks || !peaks.data || !(peaks.bins > 0)) {
    return { ok: false, subclips: [], params: { thresholdDb, minSilenceMs, minClipMs, preRollMs, tailMs } };
  }
  const bins = peaks.bins | 0;
  const bps = Number(peaks.binsPerSecond) > 0 ? Number(peaks.binsPerSecond) : PEAK_BINS_PER_SECOND;
  const ch = Math.max(1, Math.min(8, Number(peaks.channels) || 1));
  const data = peaks.data instanceof Int16Array
    ? peaks.data
    : (ArrayBuffer.isView(peaks.data)
      ? new Int16Array(peaks.data.buffer, peaks.data.byteOffset, Math.floor(peaks.data.byteLength / 2))
      : Int16Array.from(peaks.data));
  const duration = Number(durationHint) > 0 ? Number(durationHint) : (bins / bps);
  if (!(duration > 0)) {
    return { ok: false, subclips: [], params: { thresholdDb, minSilenceMs, minClipMs, preRollMs, tailMs } };
  }

  const thrAmp = Math.max(1, Math.round(Math.pow(10, thresholdDb / 20) * 32767));
  const minSilBins = Math.max(1, Math.round((minSilenceMs / 1000) * bps));
  const minClipBins = Math.max(1, Math.round((minClipMs / 1000) * bps));
  const env = new Int32Array(bins);
  for (let b = 0; b < bins; b++) {
    let m = 0;
    const base = b * ch * 2;
    for (let c = 0; c < ch; c++) {
      const lo = Math.abs(data[base + c * 2] || 0);
      const hi = Math.abs(data[base + c * 2 + 1] || 0);
      if (lo > m) m = lo;
      if (hi > m) m = hi;
    }
    env[b] = m;
  }

  const rawSegs = [];
  let inSeg = false;
  let segStart = 0;
  let lastActive = 0;
  for (let b = 0; b < bins; b++) {
    if (env[b] >= thrAmp) {
      if (!inSeg) {
        if (rawSegs.length && (b - rawSegs[rawSegs.length - 1].endBin) < minSilBins) {
          const prev = rawSegs.pop();
          segStart = prev.startBin;
        } else {
          segStart = b;
        }
        inSeg = true;
      }
      lastActive = b;
    } else if (inSeg && (b - lastActive) >= minSilBins) {
      rawSegs.push({ startBin: segStart, endBin: lastActive + 1 });
      inSeg = false;
    }
  }
  if (inSeg) rawSegs.push({ startBin: segStart, endBin: lastActive + 1 });

  const kept = rawSegs.filter((s) => (s.endBin - s.startBin) >= minClipBins);
  const preSec = preRollMs / 1000;
  const tailSec = tailMs / 1000;
  const padded = kept.map((s) => ({
    rawStartBin: s.startBin,
    rawEndBin: s.endBin,
    startSec: Math.max(0, (s.startBin / bps) - preSec),
    endSec: Math.min(duration, (s.endBin / bps) + tailSec)
  }));

  // 相邻子片段加上 Pre-roll / Tail 后若发生重叠，在两段之间的最低能量谷底处干净切开
  for (let i = 1; i < padded.length; i++) {
    const prev = padded[i - 1];
    const cur = padded[i];
    if (prev.endSec > cur.startSec) {
      const b0 = Math.max(0, Math.min(bins - 1, prev.rawEndBin));
      const b1 = Math.max(b0, Math.min(bins - 1, cur.rawStartBin));
      let quietBin = Math.round((b0 + b1) * 0.5);
      let quietVal = 0x7fffffff;
      for (let b = b0; b <= b1; b++) {
        if (env[b] < quietVal) {
          quietVal = env[b];
          quietBin = b;
        }
      }
      const splitSec = Math.max(prev.startSec + 0.005, Math.min(cur.endSec - 0.005, quietBin / bps));
      prev.endSec = splitSec;
      cur.startSec = splitSec;
    }
  }

  const subclips = [];
  for (let i = 0; i < padded.length; i++) {
    const p = padded[i];
    if (p.endSec - p.startSec < Math.max(0.01, (minClipMs / 1000) * 0.5)) continue;
    const sb0 = Math.max(0, Math.floor(p.startSec * bps));
    const sb1 = Math.min(bins, Math.ceil(p.endSec * bps));
    let pkAmp = 0;
    let pkBin = sb0;
    for (let b = sb0; b < sb1; b++) {
      if (env[b] > pkAmp) {
        pkAmp = env[b];
        pkBin = b;
      }
    }
    const subIndex = subclips.length + 1;
    const startSec = Math.round(p.startSec * 10000) / 10000;
    const endSec = Math.round(p.endSec * 10000) / 10000;
    const syncOffset = Math.max(0, Math.min(endSec - startSec, Math.round(((pkBin / bps) - startSec) * 10000) / 10000));
    const peakDb = pkAmp > 0 ? Math.round(20 * Math.log10(pkAmp / 32767) * 10) / 10 : -96;
    subclips.push({
      subIndex,
      startSec,
      endSec,
      durationSec: Math.round((endSec - startSec) * 10000) / 10000,
      peakDb,
      syncOffset,
      label: `#${String(subIndex).padStart(2, '0')}`
    });
  }

  return {
    ok: true,
    subclips,
    params: { thresholdDb, minSilenceMs, minClipMs, preRollMs, tailMs }
  };
}

// ---------------------------------------------------------------------------
// 3.7.0 Phase 3: 全奈奎斯特高分辨率彩色频谱热力图计算（20Hz → Nyquist，支持 50Hz 嗡声与 96k/192k 超声）
// ---------------------------------------------------------------------------
async function computeSpectrogram(pcm, opts = {}) {
  const valid = validatePcmForDecode(pcm);
  if (!valid || !pcm.path) return { ok: false, reason: 'malformed-pcm' };
  const {
    dataOffset, sampleRate, channels, frames,
    blockAlign, bytesPerSample, isFloat, bigEndian
  } = valid;
  if (frames < 128 || !(sampleRate > 0)) return { ok: false, reason: 'too-short' };

  const totalDur = frames / sampleRate;
  const startSec = Math.max(0, Math.min(totalDur, Number(opts.startSec) || 0));
  const endSec = opts.endSec > startSec ? Math.min(totalDur, Number(opts.endSec)) : totalDur;
  const startFrameBase = Math.max(0, Math.min(frames - 1, Math.floor(startSec * sampleRate)));
  const endFrameBase = Math.max(startFrameBase + 1, Math.min(frames, Math.ceil(endSec * sampleRate)));
  const spanFrames = endFrameBase - startFrameBase;

  let fftSize = 4096;
  while (fftSize > 256 && spanFrames < fftSize) fftSize >>= 1;
  const cols = Math.max(96, Math.min(960, Number(opts.cols) || 640));
  const rows = Math.max(96, Math.min(240, Number(opts.rows) || 160));
  const chCount = Math.min(Math.max(1, channels), 8);

  const is8bitUnsigned = !isFloat && bytesPerSample === 1 && !bigEndian &&
                         pcm.container !== 'AIFF' && pcm.container !== 'AIFC';
  const reader = decodeSampleReader(pcm, blockAlign, channels, bytesPerSample,
                                    isFloat, bigEndian, is8bitUnsigned);

  const nyq = sampleRate / 2;
  const fLo = 20;
  const fHi = Math.max(fLo + 50, nyq * 0.995);
  const logLo = Math.log(fLo);
  const logHi = Math.log(fHi);
  const logSpan = Math.max(1e-9, logHi - logLo);
  const linSpan = Math.max(1e-9, fHi - fLo);
  const fracToHz = (u) => {
    const t = Math.max(0, Math.min(1, u));
    let lo = fLo, hi = fHi;
    for (let i = 0; i < 18; i++) {
      const mid = 0.5 * (lo + hi);
      const val = 0.68 * ((Math.log(mid) - logLo) / logSpan) + 0.32 * ((mid - fLo) / linSpan);
      if (val < t) lo = mid; else hi = mid;
    }
    return 0.5 * (lo + hi);
  };
  const halfN = fftSize >> 1;
  const bandStart = new Int32Array(rows);
  const bandEnd = new Int32Array(rows);
  const bandFrac = new Float32Array(rows);
  for (let r = 0; r < rows; r++) {
    const hz0 = fracToHz(r / rows);
    const hz1 = fracToHz((r + 1) / rows);
    const fk0 = (hz0 / nyq) * halfN;
    const fk1 = (hz1 / nyq) * halfN;
    const k0 = Math.max(1, Math.min(halfN - 1, Math.floor(fk0)));
    const k1 = Math.max(k0, Math.min(halfN - 1, Math.ceil(fk1) - 1));
    bandStart[r] = k0;
    bandEnd[r] = k1;
    bandFrac[r] = k0 === k1 ? Math.max(0, Math.min(1, fk0 - k0)) : -1;
  }

  const win = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  }
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const mag = new Float32Array(halfN);
  const out = new Uint8Array(cols * rows);
  const readBuf = Buffer.allocUnsafe(fftSize * blockAlign);
  const normScale = 1 / (fftSize * 0.25);

  const fh = await fsp.open(pcm.path, 'r').catch(() => null);
  if (!fh) return { ok: false, reason: 'open-failed' };
  try {
    const maxStartOffset = Math.max(0, spanFrames - fftSize);
    for (let col = 0; col < cols; col++) {
      const fOff = startFrameBase + (cols > 1 ? Math.round((col * maxStartOffset) / (cols - 1)) : 0);
      const got = await readAt(fh, readBuf, 0, fftSize * blockAlign, dataOffset + fOff * blockAlign);
      const gotFrames = Math.floor(got / blockAlign);
      re.fill(0);
      im.fill(0);
      const invCh = 1 / chCount;
      for (let f = 0; f < gotFrames; f++) {
        let sum = 0;
        const base = f * channels;
        for (let c = 0; c < chCount; c++) {
          const sv = reader(readBuf, base + c);
          if (Number.isFinite(sv)) sum += sv;
        }
        re[f] = (sum * invCh) * win[f];
      }
      fftInPlace(re, im);
      for (let k = 1; k < halfN; k++) {
        mag[k] = Math.hypot(re[k], im[k]) * normScale;
      }
      const colBase = col * rows;
      for (let r = 0; r < rows; r++) {
        const a = bandStart[r];
        const b = bandEnd[r];
        let m = 0;
        if (bandFrac[r] >= 0 && a + 1 < halfN) {
          const t = bandFrac[r];
          m = mag[a] * (1 - t) + mag[a + 1] * t;
        } else {
          for (let k = a; k <= b; k++) {
            if (mag[k] > m) m = mag[k];
          }
        }
        const db = 20 * Math.log10(m + 1e-9);
        const q = Math.max(0, Math.min(255, Math.round(((db + 102) / 102) * 255)));
        out[colBase + r] = q;
      }
    }
  } finally {
    await fh.close().catch(() => {});
  }

  return {
    ok: true,
    cols,
    rows,
    fLo,
    fHi,
    scale: 'hybrid',
    sampleRate,
    duration: totalDur,
    startSec,
    endSec,
    data: out
  };
}

// ---------------------------------------------------------------------------
// 3.7.0 Phase 3: 工业级 BWF bext + iXML（含 <UCS> 与 <SYNC_POINT_LIST>）安全无损写回
// ---------------------------------------------------------------------------
function writeFixedUtf8Field(targetBuf, offset, maxBytes, str) {
  targetBuf.fill(0, offset, offset + maxBytes);
  if (!str) return;
  const clean = String(str).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').trim();
  if (!clean) return;
  let acc = '';
  let byteLen = 0;
  for (const ch of clean) {
    const bLen = Buffer.byteLength(ch, 'utf8');
    if (byteLen + bLen > maxBytes) break;
    acc += ch;
    byteLen += bLen;
  }
  if (acc) targetBuf.write(acc, offset, byteLen, 'utf8');
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildBextChunk(meta = {}, prevBext = null, fmtInfo = null) {
  const now = new Date();
  const isoDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const isoTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;

  const desc = meta.description != null ? String(meta.description) : (prevBext?.description || '');
  const originator = meta.originator != null ? String(meta.originator) : (prevBext?.originator || 'SoundBin 3.7');
  const originatorRef = meta.originatorReference != null ? String(meta.originatorReference) : (prevBext?.originatorReference || '');
  const origDate = (meta.originationDate && /^\d{4}-\d{2}-\d{2}$/.test(meta.originationDate))
    ? meta.originationDate
    : ((prevBext?.originationDate && /\d/.test(prevBext.originationDate)) ? prevBext.originationDate : isoDate);
  const origTime = (meta.originationTime && /^\d{2}:\d{2}:\d{2}$/.test(meta.originationTime))
    ? meta.originationTime
    : ((prevBext?.originationTime && /\d/.test(prevBext.originationTime)) ? prevBext.originationTime : isoTime);

  let timeRef = Number.isFinite(Number(meta.timeRefSamples)) && Number(meta.timeRefSamples) >= 0
    ? Math.round(Number(meta.timeRefSamples))
    : (prevBext?.timeRefSamples || 0);
  if (timeRef < 0 || !Number.isFinite(timeRef)) timeRef = 0;
  const timeRefLow = timeRef >>> 0;
  const timeRefHigh = Math.floor(timeRef / 4294967296) >>> 0;
  const version = Math.max(1, prevBext?.version || 1);

  const sr = (fmtInfo && fmtInfo.sampleRate) || 48000;
  const bits = (fmtInfo && fmtInfo.bitDepth) || 24;
  const ch = (fmtInfo && fmtInfo.channels) || 2;
  const modeStr = ch === 1 ? 'mono' : (ch === 2 ? 'stereo' : `${ch}ch`);
  const sbCodingLine = `A=PCM,F=${sr},W=${bits},M=${modeStr},T=SoundBin 3.7`;
  let coding = prevBext?.codingHistory ? prevBext.codingHistory.trim() : '';
  if (!coding) coding = sbCodingLine + '\r\n';
  else if (!/SoundBin/i.test(coding)) coding = coding + '\r\n' + sbCodingLine + '\r\n';
  else coding = coding + '\r\n';
  const codingBuf = Buffer.from(coding + '\0', 'utf8');

  const bodyLen = 602 + codingBuf.length;
  const body = Buffer.alloc(bodyLen);
  writeFixedUtf8Field(body, 0, 256, desc);
  writeFixedUtf8Field(body, 256, 32, originator);
  writeFixedUtf8Field(body, 288, 32, originatorRef);
  writeFixedUtf8Field(body, 320, 10, origDate);
  writeFixedUtf8Field(body, 330, 8, origTime);
  body.writeUInt32LE(timeRefLow, 338);
  body.writeUInt32LE(timeRefHigh, 342);
  body.writeUInt16LE(version, 346);
  if (prevBext?.umidBuf && prevBext.umidBuf.length === 64) {
    prevBext.umidBuf.copy(body, 348);
  }
  if (prevBext?.loudnessBuf && prevBext.loudnessBuf.length === 10) {
    prevBext.loudnessBuf.copy(body, 412);
  }
  codingBuf.copy(body, 602);

  const head = Buffer.alloc(8);
  head.write('bext', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  const pad = body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([head, body, pad]);
}

function buildIxmlChunk(meta = {}, sampleRate = 48000) {
  const sr = Number(sampleRate) > 0 ? Math.round(Number(sampleRate)) : 48000;
  const ucs = meta.ucs || {};
  const catId = String(ucs.catId || meta.ucsCatId || '').trim();
  const category = String(ucs.category || meta.category || '').trim();
  const subCategory = String(ucs.subCategory || meta.subCategory || '').trim();
  const categoryFull = category && subCategory ? `${category}-${subCategory}` : (category || subCategory);
  const fxName = String(ucs.fxName || meta.fxName || meta.title || '').trim();
  const vendorCategory = String(ucs.vendorCategory || meta.vendorCategory || '').trim();
  const keywords = String(meta.keywords || ucs.keywords || '').trim();
  const designer = String(meta.designer || meta.originator || ucs.designer || '').trim();
  const library = String(meta.library || ucs.library || '').trim();
  const project = String(meta.project || '').trim();
  const note = String(meta.notes || meta.description || '').trim();
  const microphone = String(meta.microphone || '').trim();
  const location = String(meta.location || '').trim();

  let syncSamples = null;
  if (meta.syncPointSamples != null && Number.isFinite(Number(meta.syncPointSamples)) && Number(meta.syncPointSamples) >= 0) {
    syncSamples = Math.round(Number(meta.syncPointSamples));
  } else if (meta.syncPointSec != null && Number.isFinite(Number(meta.syncPointSec)) && Number(meta.syncPointSec) >= 0) {
    syncSamples = Math.round(Number(meta.syncPointSec) * sr);
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<BWFXML>',
    '  <IXML_VERSION>1.5</IXML_VERSION>'
  ];
  if (project) lines.push(`  <PROJECT>${escapeXml(project)}</PROJECT>`);
  if (note) lines.push(`  <NOTE>${escapeXml(note)}</NOTE>`);
  if (catId || category || subCategory || fxName || keywords || designer || library) {
    lines.push('  <UCS>');
    if (catId) lines.push(`    <CatID>${escapeXml(catId)}</CatID>`);
    if (category) lines.push(`    <Category>${escapeXml(category)}</Category>`);
    if (subCategory) lines.push(`    <SubCategory>${escapeXml(subCategory)}</SubCategory>`);
    if (categoryFull) lines.push(`    <CategoryFull>${escapeXml(categoryFull)}</CategoryFull>`);
    if (fxName) lines.push(`    <FXName>${escapeXml(fxName)}</FXName>`);
    if (vendorCategory) lines.push(`    <VendorCategory>${escapeXml(vendorCategory)}</VendorCategory>`);
    if (keywords) lines.push(`    <Keywords>${escapeXml(keywords)}</Keywords>`);
    if (designer) lines.push(`    <Designer>${escapeXml(designer)}</Designer>`);
    if (library) lines.push(`    <Library>${escapeXml(library)}</Library>`);
    lines.push('  </UCS>');
  }
  lines.push('  <USER>');
  if (catId) lines.push(`    <CATID>${escapeXml(catId)}</CATID>`);
  if (category) lines.push(`    <CATEGORY>${escapeXml(category)}</CATEGORY>`);
  if (subCategory) lines.push(`    <SUBCATEGORY>${escapeXml(subCategory)}</SUBCATEGORY>`);
  if (categoryFull) lines.push(`    <CATEGORYFULL>${escapeXml(categoryFull)}</CATEGORYFULL>`);
  if (fxName) lines.push(`    <FXNAME>${escapeXml(fxName)}</FXNAME>`);
  if (note) lines.push(`    <DESCRIPTION>${escapeXml(note)}</DESCRIPTION>`);
  if (keywords) lines.push(`    <KEYWORDS>${escapeXml(keywords)}</KEYWORDS>`);
  if (designer) lines.push(`    <DESIGNER>${escapeXml(designer)}</DESIGNER>`);
  if (library) lines.push(`    <LIBRARY>${escapeXml(library)}</LIBRARY>`);
  if (microphone) lines.push(`    <MICROPHONE>${escapeXml(microphone)}</MICROPHONE>`);
  if (location) lines.push(`    <LOCATION>${escapeXml(location)}</LOCATION>`);
  lines.push('  </USER>');

  if (syncSamples != null) {
    const lo = syncSamples >>> 0;
    const hi = Math.floor(syncSamples / 4294967296) >>> 0;
    lines.push('  <SYNC_POINT_LIST>');
    lines.push('    <SYNC_POINT_COUNT>1</SYNC_POINT_COUNT>');
    lines.push('    <SYNC_POINT>');
    lines.push('      <SYNC_POINT_TYPE>RELATIVE</SYNC_POINT_TYPE>');
    lines.push('      <SYNC_POINT_FUNCTION>SLATE_GENERIC</SYNC_POINT_FUNCTION>');
    lines.push('      <SYNC_POINT_COMMENT>SoundBin Sync Point</SYNC_POINT_COMMENT>');
    lines.push(`      <SYNC_POINT_LOW>${lo}</SYNC_POINT_LOW>`);
    lines.push(`      <SYNC_POINT_HIGH>${hi}</SYNC_POINT_HIGH>`);
    lines.push('      <SYNC_POINT_EVENT_DURATION>0</SYNC_POINT_EVENT_DURATION>');
    lines.push('    </SYNC_POINT>');
    lines.push('  </SYNC_POINT_LIST>');
  }
  lines.push('</BWFXML>');

  const xmlBody = Buffer.from(lines.join('\n') + '\n', 'utf8');
  const head = Buffer.alloc(8);
  head.write('iXML', 0, 'latin1');
  head.writeUInt32LE(xmlBody.length, 4);
  const pad = xmlBody.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([head, xmlBody, pad]);
}

async function writeWavBwfIxml(filePath, payload = {}, opts = {}) {
  if (!opts || opts.confirmWriteOriginal !== true) {
    return { ok: false, reason: 'confirm-required' };
  }
  const fh = await fsp.open(filePath, 'r').catch(() => null);
  if (!fh) return { ok: false, reason: 'open-failed' };
  const chunks = [];
  let hasFmt = false;
  let hasData = false;
  let fmtParsed = null;
  let prevBext = null;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size < 20) return { ok: false, reason: 'not-wav' };
    const head = Buffer.alloc(12);
    const rdHead = await fh.read(head, 0, 12, 0);
    if (rdHead.bytesRead < 12) return { ok: false, reason: 'not-wav' };
    const magic = head.toString('latin1', 0, 4);
    if (magic === 'RF64' || magic === 'BW64') return { ok: false, reason: 'rf64-unsupported' };
    if (magic !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') {
      return { ok: false, reason: 'not-wav' };
    }
    const riffSize = head.readUInt32LE(4);
    if (riffSize === 0xffffffff) return { ok: false, reason: 'unclosed-riff' };

    let pos = 12;
    let guard = 0;
    while (pos < st.size) {
      if (guard++ > 2048) return { ok: false, reason: 'too-many-chunks' };
      if (st.size - pos === 1) break;
      if (pos + 8 > st.size) return { ok: false, reason: 'truncated-chunk-header' };
      const ch = Buffer.alloc(8);
      const n = await fh.read(ch, 0, 8, pos).then((r) => r.bytesRead).catch(() => 0);
      if (n < 8) return { ok: false, reason: 'truncated-chunk-header' };
      const id = ch.toString('latin1', 0, 4);
      const size = ch.readUInt32LE(4);
      if (!/^[\x20-\x7e]{4}$/.test(id)) return { ok: false, reason: 'invalid-chunk-id' };
      if (size === 0xffffffff) return { ok: false, reason: 'unclosed-chunk' };
      const dataPos = pos + 8;
      if (dataPos + size > st.size) return { ok: false, reason: 'truncated-chunk' };

      if (id === 'fmt ' && size >= 16 && size <= 4096) {
        hasFmt = true;
        const fb = Buffer.alloc(Math.min(size, 64));
        const got = await fh.read(fb, 0, fb.length, dataPos).then((r) => r.bytesRead).catch(() => 0);
        fmtParsed = parseFmtChunk(fb, 0, got);
      } else if (id === 'bext' && size >= 256 && size <= (2 << 20)) {
        const bb = Buffer.alloc(size);
        const got = await fh.read(bb, 0, size, dataPos).then((r) => r.bytesRead).catch(() => 0);
        prevBext = parseBextRaw(bb, 0, got);
      } else if (id === 'data') {
        hasData = true;
      }

      chunks.push({ id, size, pos, dataPos });
      const pad = size % 2;
      const nextPos = dataPos + size + pad;
      if (nextPos > st.size) {
        if (pad === 1 && dataPos + size === st.size) {
          pos = st.size;
          break;
        }
        return { ok: false, reason: 'truncated-chunk' };
      }
      pos = nextPos;
    }
  } finally {
    await fh.close().catch(() => {});
  }
  if (!chunks.length || !hasFmt || !hasData) return { ok: false, reason: 'incomplete-wav' };

  const sr = (fmtParsed && fmtParsed.sampleRate) || 48000;
  const writeBext = payload.writeBext !== false;
  const writeIxml = payload.writeIxml !== false;
  const writeInfo = payload.writeInfo !== false;

  const bextChunk = writeBext ? buildBextChunk(payload, prevBext, fmtParsed) : null;
  const ixmlChunk = writeIxml ? buildIxmlChunk(payload, sr) : null;
  const infoChunk = writeInfo ? buildInfoChunk({
    title: payload.fxName || payload.title || '',
    artist: payload.designer || payload.originator || '',
    genre: [payload.ucs?.category || payload.category, payload.ucs?.subCategory || payload.subCategory].filter(Boolean).join('/'),
    comment: payload.description || payload.notes || '',
    keywords: payload.keywords || '',
    software: 'SoundBin 3.7',
    source: payload.library || ''
  }) : null;

  const tmp = `${filePath}.sb-bwf-${process.pid}-${Date.now()}`;
  const out = await fsp.open(tmp, 'w').catch(() => null);
  if (!out) return { ok: false, reason: 'tmp-failed' };
  let writeOk = false;
  try {
    const header = Buffer.alloc(12);
    header.write('RIFF', 0, 'latin1');
    header.writeUInt32LE(0, 4);
    header.write('WAVE', 8, 'latin1');
    await out.write(header, 0, 12, 0);
    let written = 12;

    if (bextChunk) {
      await out.write(bextChunk, 0, bextChunk.length, written);
      written += bextChunk.length;
    }

    const src = await fsp.open(filePath, 'r');
    const cache = Buffer.allocUnsafe(4 << 20);
    try {
      for (const c of chunks) {
        if (writeBext && c.id === 'bext') continue;
        if (writeIxml && (c.id === 'iXML' || c.id === 'ixml')) continue;
        if (writeInfo && c.id === 'LIST' && c.size >= 4) {
          const listTag = Buffer.alloc(4);
          const gotTag = await src.read(listTag, 0, 4, c.dataPos);
          if (gotTag.bytesRead === 4 && listTag.toString('latin1') === 'INFO') continue;
        }
        const chHead = Buffer.alloc(8);
        chHead.write(c.id, 0, 'latin1');
        chHead.writeUInt32LE(c.size, 4);
        await out.write(chHead, 0, 8, written);
        written += 8;
        let left = c.size;
        let at = c.dataPos;
        while (left > 0) {
          const want = Math.min(cache.length, left);
          const got = await src.read(cache, 0, want, at);
          if (!got.bytesRead) throw new Error('unexpected-eof');
          await out.write(cache, 0, got.bytesRead, written);
          written += got.bytesRead;
          at += got.bytesRead;
          left -= got.bytesRead;
        }
        if (c.size % 2) {
          await out.write(Buffer.alloc(1), 0, 1, written);
          written += 1;
        }
        if (c.id === 'fmt ') {
          if (infoChunk) {
            await out.write(infoChunk, 0, infoChunk.length, written);
            written += infoChunk.length;
          }
          if (ixmlChunk) {
            await out.write(ixmlChunk, 0, ixmlChunk.length, written);
            written += ixmlChunk.length;
          }
        }
      }
    } finally {
      await src.close().catch(() => {});
    }
    if (written - 8 > 0xffffffff) throw new Error('wav-exceeds-4gb-riff-limit');
    const fix = Buffer.alloc(4);
    fix.writeUInt32LE(written - 8, 0);
    await out.write(fix, 0, 4, 4);
    await out.sync().catch(() => {});
    writeOk = true;
  } catch (err) {
    await out.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: String((err && err.message) || 'write-failed') };
  }
  await out.close().catch(() => {});
  if (!writeOk) {
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'write-failed' };
  }

  let verified = false;
  const vfh = await fsp.open(tmp, 'r').catch(() => null);
  if (vfh) {
    try {
      const vst = await vfh.stat();
      const vinfo = await parseWavFromFile(vfh, vst.size);
      verified = !!(vinfo && vinfo.kind === 'pcm' && vinfo.frames >= 0 && vinfo.isBWF === !!bextChunk);
    } finally {
      await vfh.close().catch(() => {});
    }
  }
  if (!verified) {
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'verify-failed' };
  }

  const keepBackup = opts.keepBackup !== false;
  const bak = filePath + '.bak';
  const swapBak = `${filePath}.sb-swap-${process.pid}-${Date.now()}`;
  try {
    if (keepBackup) {
      if (!fs.existsSync(bak)) {
        await fsp.rename(filePath, bak);
        await fsp.rename(tmp, filePath);
      } else {
        await fsp.rename(filePath, swapBak);
        await fsp.rename(tmp, filePath);
        await fsp.unlink(swapBak).catch(() => {});
      }
    } else {
      await fsp.rename(filePath, swapBak);
      await fsp.rename(tmp, filePath);
      await fsp.unlink(swapBak).catch(() => {});
    }
  } catch {
    if (fs.existsSync(swapBak) && !fs.existsSync(filePath)) {
      await fsp.rename(swapBak, filePath).catch(() => {});
    } else if (fs.existsSync(bak) && !fs.existsSync(filePath)) {
      await fsp.rename(bak, filePath).catch(() => {});
    }
    await fsp.unlink(tmp).catch(() => {});
    return { ok: false, reason: 'replace-failed' };
  }
  const st = await fsp.stat(filePath).catch(() => null);
  return {
    ok: true,
    bytes: st ? st.size : 0,
    bextBytes: bextChunk ? bextChunk.length : 0,
    ixmlBytes: ixmlChunk ? ixmlChunk.length : 0,
    backupPath: keepBackup ? bak : ''
  };
}

module.exports = {
  AUDIO_EXTS,
  PEAK_BINS_PER_SECOND,
  isAudioExt,
  isDecodableExt,
  isGhostAudioFile,
  decodeMetaBytes,
  readFloat80,
  inspect,
  computePeaks,
  computeAudioSig,
  readWindow,
  readTags,
  readWavCues,
  parseWavCueChunk,
  parseAdtlList,
  combineWavCues,
  detectSubclipsFromPeaks,
  computeSpectrogram,
  extractCover,
  aiffToWav,
  writeWavRegion,
  writeWavChannel,
  channelLayout,
  analyzeDeep,
  computeSpectralFeatures,
  writeWavInfo,
  writeWavBwfIxml,
  cacheKey
};
