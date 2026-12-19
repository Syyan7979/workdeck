/**
 * Artifact preview classification, safe filename/ZIP entry handling and a
 * bounded ZIP central-directory reader (read-only metadata, never extraction).
 *
 * Previews are intentionally narrow: inert Markdown/text/JSON, ZIP entry
 * metadata, and bounded raster images (PNG/JPEG/WebP/GIF). HTML, SVG,
 * executable files, MIME spoofs and oversized images fall back to metadata
 * only. Nothing in this module executes or extracts file contents.
 */
import path from 'node:path';
import { AppError } from '../errors.js';

export const PREVIEW_TEXT_MAX_BYTES = 64 * 1024;
export const PREVIEW_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const ZIP_MAX_ENTRIES = 200;
export const ZIP_MAX_CENTRAL_DIRECTORY_BYTES = 4 * 1024 * 1024;
const ZIP_EOCD_TAIL_BYTES = 65_557;

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  ini: 'text/plain',
  cfg: 'text/plain',
  conf: 'text/plain',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  zip: 'application/zip',
  pdf: 'application/pdf',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  css: 'text/css',
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  zsh: 'application/x-sh',
  ps1: 'application/x-powershell',
  bat: 'application/x-msdos-program',
  cmd: 'application/x-msdos-program',
  exe: 'application/x-msdownload',
  dll: 'application/x-msdownload',
  so: 'application/x-sharedlib',
  dylib: 'application/x-mach-binary',
  bin: 'application/octet-stream',
  wasm: 'application/wasm',
  jar: 'application/java-archive',
};

export function lastExtensionOf(name: string): string {
  const base = path.posix.basename(name);
  const index = base.lastIndexOf('.');
  if (index <= 0 || index === base.length - 1) return '';
  return base.slice(index + 1).toLowerCase();
}

export function detectMimeForName(name: string): string {
  const extension = lastExtensionOf(name);
  return EXTENSION_MIME[extension] ?? 'application/octet-stream';
}

const ACTIVE_EXTENSIONS = new Set([
  'html',
  'htm',
  'xhtml',
  'svg',
  'js',
  'mjs',
  'cjs',
  'xml',
  'xsl',
  'xslt',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'com',
  'msi',
  'jar',
  'class',
  'wasm',
]);

const ACTIVE_MIME =
  /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|application\/ecmascript|text\/ecmascript|application\/x-sh|application\/x-powershell|application\/x-msdos-program|application\/x-msdownload|application\/x-sharedlib|application\/x-mach-binary|application\/java-archive|application\/wasm)$/i;

const TEXT_EXTENSIONS = new Set([
  'md',
  'markdown',
  'txt',
  'text',
  'log',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
]);

const TEXT_MIME = /^(text\/plain|text\/markdown|text\/csv|text\/tab-separated-values|application\/json|application\/x-ndjson|application\/yaml|application\/x-yaml|application\/toml)$/i;

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export function isExecutableMode(mode: number): boolean {
  return (mode & 0o111) !== 0;
}

export function isActiveArtifact(name: string, mime: string): boolean {
  return ACTIVE_EXTENSIONS.has(lastExtensionOf(name)) || ACTIVE_MIME.test(mime);
}

export type PreviewCategory = 'text' | 'zip' | 'image' | 'unsupported';

export interface PreviewClassification {
  category: PreviewCategory;
  mime: string;
  imageMime: string | null;
}

export function classifyPreview(name: string, mime: string, mode: number): PreviewClassification {
  const extension = lastExtensionOf(name);
  const detected = detectMimeForName(name);
  const effectiveMime = mime !== '' ? mime : detected;
  if (isExecutableMode(mode) || isActiveArtifact(name, effectiveMime) || isActiveArtifact(name, detected)) {
    return { category: 'unsupported', mime: effectiveMime, imageMime: null };
  }
  if (extension === 'zip' || effectiveMime === 'application/zip' || detected === 'application/zip') {
    return { category: 'zip', mime: 'application/zip', imageMime: null };
  }
  const imageMime = IMAGE_MIME_BY_EXTENSION[extension];
  if (imageMime !== undefined) {
    return { category: 'image', mime: imageMime, imageMime };
  }
  if (TEXT_EXTENSIONS.has(extension) || TEXT_MIME.test(effectiveMime)) {
    return { category: 'text', mime: effectiveMime, imageMime: null };
  }
  return { category: 'unsupported', mime: effectiveMime, imageMime: null };
}

/** Detect active HTML/SVG markup at the start of a previewed text head. */
export function sniffActiveMarkup(head: Buffer): string | null {
  const prefix = head
    .subarray(0, 1024)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (prefix.startsWith('<!doctype html') || prefix.startsWith('<html')) return 'text/html';
  if (prefix.startsWith('<svg')) return 'image/svg+xml';
  return null;
}

export function rasterMimeForMagic(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function stripControlChars(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += char;
  }
  return out;
}

/** Safe attachment Content-Disposition with an ASCII fallback + RFC 5987 name. */
export function contentDispositionAttachment(rawName: string): string {
  const withoutPath = rawName.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = stripControlChars(withoutPath)
    .replace(/["\\]/g, '_')
    .trim();
  const safe = cleaned === '' || cleaned === '.' || cleaned === '..' ? 'artifact' : cleaned;
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** MIME for a download response. Active HTML/SVG/executable always become octet-stream. */
export function safeDownloadMime(name: string, storedMime: string | null): string {
  const detected = detectMimeForName(name);
  if (isActiveArtifact(name, storedMime ?? '') || isActiveArtifact(name, detected)) {
    return 'application/octet-stream';
  }
  const candidate = storedMime ?? detected;
  if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(candidate) && !ACTIVE_MIME.test(candidate)) return candidate;
  return detected !== '' && !ACTIVE_MIME.test(detected) ? detected : 'application/octet-stream';
}

export function sanitizeZipSegment(raw: string, fallback: string): string {
  let value = raw
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? '';
  value = stripControlChars(value)
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  value = value.replace(/^\.+$/, '');
  value = value.replace(/[. ]+$/g, '');
  if (value === '' || value === '.' || value === '..') return fallback;
  return value;
}

export function sanitizeZipGroupName(raw: string | null): string {
  const fallback = 'project';
  if (raw === null || raw.trim() === '') return fallback;
  const first = raw.replace(/\\/g, '/').split('/').filter((part) => part !== '').pop() ?? '';
  return sanitizeZipSegment(first, fallback);
}

/**
 * Collision-safe relative ZIP entry names grouped by terminal name (or
 * project). Case-insensitive collision tracking avoids unsafe extraction on
 * case-insensitive filesystems.
 */
export function buildZipEntryNames(
  items: ReadonlyArray<{ displayName: string; groupName: string | null }>,
): string[] {
  const used = new Set<string>();
  return items.map((item) => {
    const group = sanitizeZipGroupName(item.groupName);
    const rawBase = sanitizeZipSegment(item.displayName, 'artifact');
    const dot = rawBase.lastIndexOf('.');
    const stem = dot > 0 ? rawBase.slice(0, dot) : rawBase;
    const extension = dot > 0 ? rawBase.slice(dot) : '';
    let candidateName = rawBase;
    let counter = 2;
    let candidate = `${group}/${candidateName}`;
    while (used.has(candidate.toLowerCase())) {
      candidateName = `${stem} (${counter})${extension}`;
      candidate = `${group}/${candidateName}`;
      counter += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

// ---------------------------------------------------------------------------
// ZIP central directory metadata (no extraction, bounded)
// ---------------------------------------------------------------------------

export interface ZipPreviewEntry {
  name: string;
  sizeBytes: number;
  compressedBytes?: number;
}

export interface ZipPreviewResult {
  entries: ZipPreviewEntry[];
  truncated: boolean;
}

function unsupportedZip(message: string): never {
  throw new AppError('ARTIFACT_PREVIEW_UNSUPPORTED', message);
}

function safeUInt64(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    unsupportedZip('This archive is too large to preview metadata safely.');
  }
  return Number(value);
}

function parseZip64Extra(
  extra: Buffer,
  uncompressed32: number,
  compressed32: number,
): { sizeBytes: number; compressedBytes: number } {
  let sizeBytes = uncompressed32;
  let compressedBytes = compressed32;
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const dataStart = offset + 4;
    if (dataStart + size > extra.length) break;
    if (headerId === 0x0001) {
      let pointer = dataStart;
      if (uncompressed32 === 0xffffffff && pointer + 8 <= dataStart + size) {
        sizeBytes = safeUInt64(extra, pointer);
        pointer += 8;
      }
      if (compressed32 === 0xffffffff && pointer + 8 <= dataStart + size) {
        compressedBytes = safeUInt64(extra, pointer);
      }
      break;
    }
    offset = dataStart + size;
  }
  if (sizeBytes === 0xffffffff || compressedBytes === 0xffffffff) {
    unsupportedZip('This ZIP64 archive is missing size metadata for an entry.');
  }
  return { sizeBytes, compressedBytes };
}

export interface ZipRangeReadOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ZipPreviewReadOptions {
  /** Overall deadline across all target metadata reads (EOCD, ZIP64, central). */
  timeoutMs?: number;
}

/**
 * Read ZIP entry metadata from the central directory. Only the EOCD tail and
 * bounded central directory bytes are requested from the target; entry data
 * is never read or extracted. Entry count, directory size and total read time
 * are capped and the `truncated` flag reports when a bound was reached.
 */
export async function readZipCentralDirectory(
  fileSize: number,
  readRange: (offset: number, length: number) => Promise<Buffer>,
  options: ZipPreviewReadOptions = {},
): Promise<ZipPreviewResult> {
  if (fileSize < 22) unsupportedZip('This file is not a readable ZIP archive.');
  const deadline = options.timeoutMs === undefined ? null : Date.now() + options.timeoutMs;
  const boundedRead = async (offset: number, length: number): Promise<Buffer> => {
    if (deadline === null) return readRange(offset, length);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      unsupportedZip('This archive metadata preview timed out.');
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        readRange(offset, length),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new AppError('ARTIFACT_PREVIEW_UNSUPPORTED', 'This archive metadata preview timed out.'));
          }, remainingMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const tailLength = Math.min(fileSize, ZIP_EOCD_TAIL_BYTES);
  const tailStart = fileSize - tailLength;
  const tail = await boundedRead(tailStart, tailLength);
  if (tail.length < 22) unsupportedZip('This file is not a readable ZIP archive.');

  let eocdOffsetInTail = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) !== 0x06054b50) continue;
    const commentLength = tail.readUInt16LE(index + 20);
    if (index + 22 + commentLength <= tail.length) {
      eocdOffsetInTail = index;
      break;
    }
  }
  if (eocdOffsetInTail < 0) unsupportedZip('This file has no ZIP end-of-central-directory record.');

  const diskNumber = tail.readUInt16LE(eocdOffsetInTail + 4);
  const centralStartDisk = tail.readUInt16LE(eocdOffsetInTail + 6);
  const entriesOnDisk = tail.readUInt16LE(eocdOffsetInTail + 8);
  let totalEntries = tail.readUInt16LE(eocdOffsetInTail + 10);
  let centralSize = tail.readUInt32LE(eocdOffsetInTail + 12);
  let centralOffset = tail.readUInt32LE(eocdOffsetInTail + 16);
  if (diskNumber !== 0 || centralStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    unsupportedZip('Multi-disk ZIP archives are not supported for preview.');
  }

  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    const eocdAbsolute = tailStart + eocdOffsetInTail;
    if (eocdAbsolute < 20) unsupportedZip('This ZIP64 archive is malformed.');
    const locator = await boundedRead(eocdAbsolute - 20, 20);
    if (locator.length < 20 || locator.readUInt32LE(0) !== 0x07064b50) {
      unsupportedZip('This ZIP64 archive is missing its locator record.');
    }
    const zip64Offset = safeUInt64(locator, 8);
    if (zip64Offset > fileSize || fileSize - zip64Offset < 56) {
      unsupportedZip('This ZIP64 archive is malformed.');
    }
    const record = await boundedRead(zip64Offset, 56);
    if (record.length < 56 || record.readUInt32LE(0) !== 0x06064b50) {
      unsupportedZip('This ZIP64 archive is malformed.');
    }
    const diskNumber64 = record.readUInt32LE(16);
    const centralStartDisk64 = record.readUInt32LE(20);
    if (diskNumber64 !== 0 || centralStartDisk64 !== 0) {
      unsupportedZip('Multi-disk ZIP archives are not supported for preview.');
    }
    const entriesOnDisk64 = safeUInt64(record, 24);
    totalEntries = safeUInt64(record, 32);
    centralSize = safeUInt64(record, 40);
    centralOffset = safeUInt64(record, 48);
    if (entriesOnDisk64 !== totalEntries) {
      unsupportedZip('Multi-disk ZIP archives are not supported for preview.');
    }
  }

  if (centralOffset > fileSize || centralSize > fileSize - centralOffset) {
    unsupportedZip('This ZIP archive has an invalid central directory.');
  }

  let truncated = totalEntries > ZIP_MAX_ENTRIES || centralSize > ZIP_MAX_CENTRAL_DIRECTORY_BYTES;
  const readSize = Math.min(centralSize, ZIP_MAX_CENTRAL_DIRECTORY_BYTES);
  const central = readSize === 0 ? Buffer.alloc(0) : await boundedRead(centralOffset, readSize);
  const entries: ZipPreviewEntry[] = [];
  let position = 0;
  let parsed = 0;
  while (parsed < totalEntries && parsed < ZIP_MAX_ENTRIES && position + 46 <= central.length) {
    if (central.readUInt32LE(position) !== 0x02014b50) {
      if (parsed === 0) unsupportedZip('This ZIP archive has an invalid central directory entry.');
      truncated = true;
      break;
    }
    const compressed32 = central.readUInt32LE(position + 20);
    const uncompressed32 = central.readUInt32LE(position + 24);
    const nameLength = central.readUInt16LE(position + 28);
    const extraLength = central.readUInt16LE(position + 30);
    const commentLength = central.readUInt16LE(position + 32);
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (position + recordLength > central.length) {
      truncated = true;
      break;
    }
    const nameStart = position + 46;
    const extraStart = nameStart + nameLength;
    const extraEnd = extraStart + extraLength;
    const nameBytes = central.subarray(nameStart, extraStart);
    const name = nameBytes.toString('utf8');
    if (name === '') {
      parsed += 1;
      position += recordLength;
      continue;
    }
    let sizeBytes = uncompressed32;
    let compressedBytes = compressed32;
    if (uncompressed32 === 0xffffffff || compressed32 === 0xffffffff) {
      const extra = central.subarray(extraStart, extraEnd);
      const zip64 = parseZip64Extra(extra, uncompressed32, compressed32);
      sizeBytes = zip64.sizeBytes;
      compressedBytes = zip64.compressedBytes;
    }
    entries.push({ name, sizeBytes, compressedBytes });
    parsed += 1;
    position += recordLength;
  }
  if (parsed < totalEntries) truncated = true;
  return { entries, truncated };
}
