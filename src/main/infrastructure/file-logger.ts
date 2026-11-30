/* ═══════════════════════════════════════════════════════════════════════════
   EchoTerm — Infrastructure adapter: privacy-safe diagnostic file log
   Appends one JSON object per line so the last line survives a hard native
   abort. Every string is scrubbed of paths, the OS user and the hostname
   before it reaches disk; the logger itself never throws.
   ═══════════════════════════════════════════════════════════════════════════ */

import fs from 'fs';
import path from 'path';

const LOG_FILE_NAME = 'echoterm.log';
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_MAX_FILES = 3;
const TEXT_LIMIT = 300;
const STACK_LIMIT = 3000;
const ARRAY_LIMIT = 20;
const DEPTH_LIMIT = 2;
const KEY_LIMIT = 30;
const KEY_TEXT_LIMIT = 60;
const URL_PATTERN = /\b(?:https?|ftp|file):\/\/[^\s"'<>]+/gi;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface LoggerSecrets {
  homeDir: string;
  username: string;
  hostname: string;
  userDataPath: string;
  appDataPath?: string;
}

export interface LoggerOptions {
  maxBytes?: number;
  maxFiles?: number;
}

type LogLevel = 'info' | 'warn' | 'error';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceAll(haystack: string, needle: string, token: string): string {
  if (!needle) return haystack;
  return haystack.replace(new RegExp(escapeRegExp(needle), 'gi'), () => token);
}

/** Both separator styles, so a Windows path logged with '/' is still scrubbed. */
function pathVariants(value: string): string[] {
  return [value, value.replace(/\\/g, '/'), value.replace(/\//g, '\\')];
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

/**
 * Replace machine-identifying substrings with placeholders. Exported for tests.
 * Longer, path-like secrets are replaced first so they win over the home dir.
 */
export function sanitizeText(text: string, secrets: LoggerSecrets): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  // URLs can carry credentials, query tokens and hosts — scrub them first.
  let out = text.replace(URL_PATTERN, '<url>');

  const pathSecrets: Array<[string | undefined, string]> = [
    [secrets?.userDataPath, '<userData>'],
    [secrets?.appDataPath, '<appData>'],
    [secrets?.homeDir, '~'],
  ];
  for (const [secret, token] of pathSecrets) {
    if (!secret) continue;
    for (const variant of pathVariants(secret)) out = replaceAll(out, variant, token);
  }

  // Hostname before username: a machine name often embeds the user name, and
  // replacing the longer token first keeps the hostname fully scrubbed.
  if (secrets?.hostname) out = replaceAll(out, secrets.hostname, '<host>');
  if (secrets?.username) out = replaceAll(out, secrets.username, '<user>');
  return out;
}

function normalizeSecrets(secrets: LoggerSecrets | undefined): LoggerSecrets {
  return {
    homeDir: typeof secrets?.homeDir === 'string' ? secrets.homeDir : '',
    username: typeof secrets?.username === 'string' ? secrets.username : '',
    hostname: typeof secrets?.hostname === 'string' ? secrets.hostname : '',
    userDataPath: typeof secrets?.userDataPath === 'string' ? secrets.userDataPath : '',
    appDataPath: typeof secrets?.appDataPath === 'string' ? secrets.appDataPath : undefined,
  };
}

function isErrorLike(value: unknown): value is Error & { code?: unknown } {
  return value instanceof Error || (
    typeof value === 'object' && value !== null &&
    typeof (value as { message?: unknown }).message === 'string' &&
    typeof (value as { name?: unknown }).name === 'string'
  );
}

/** Keys are persisted, so scrub and cap them too; refuse prototype-shaped keys. */
function sanitizeKey(key: string, secrets: LoggerSecrets): string | null {
  if (FORBIDDEN_KEYS.has(key)) return null;
  const safe = truncate(sanitizeText(key, secrets), KEY_TEXT_LIMIT);
  return safe.length > 0 ? safe : null;
}

function serializeError(error: Error & { code?: unknown }, secrets: LoggerSecrets): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: truncate(sanitizeText(String(error.name || 'Error'), secrets), TEXT_LIMIT),
    message: truncate(sanitizeText(String(error.message ?? ''), secrets), TEXT_LIMIT),
  };
  if (error.code !== undefined && error.code !== null) {
    out.code = truncate(sanitizeText(String(error.code), secrets), TEXT_LIMIT);
  }
  if (typeof error.stack === 'string') {
    out.stack = truncate(sanitizeText(error.stack, secrets), STACK_LIMIT);
  }
  return out;
}

function sanitizeValue(
  value: unknown,
  secrets: LoggerSecrets,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null) return null;
  const kind = typeof value;

  if (kind === 'string') return truncate(sanitizeText(value as string, secrets), TEXT_LIMIT);
  if (kind === 'number') return Number.isFinite(value as number) ? value : String(value);
  if (kind === 'boolean') return value;
  if (kind === 'undefined') return undefined;
  if (kind === 'bigint') return truncate(String(value), TEXT_LIMIT);
  if (kind === 'function' || kind === 'symbol') return `<${kind}>`;

  if (isErrorLike(value)) return serializeError(value, secrets);

  const object = value as object;
  if (seen.has(object)) return '<circular>';
  if (depth >= DEPTH_LIMIT) return Array.isArray(object) ? '[array]' : '[object]';

  seen.add(object);
  try {
    if (Array.isArray(object)) {
      return object
        .slice(0, ARRAY_LIMIT)
        .map((entry) => sanitizeValue(entry, secrets, depth + 1, seen));
    }
    if (ArrayBuffer.isView(object)) {
      return `[binary ${(object as ArrayBufferView).byteLength} bytes]`;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(object).slice(0, KEY_LIMIT)) {
      const safeKey = sanitizeKey(key, secrets);
      if (safeKey === null) continue;
      const sanitized = sanitizeValue(
        (object as Record<string, unknown>)[key],
        secrets,
        depth + 1,
        seen,
      );
      if (sanitized !== undefined) out[safeKey] = sanitized;
    }
    return out;
  } finally {
    seen.delete(object);
  }
}

export class FileLogger {
  private readonly logFilePath: string;
  private readonly secrets: LoggerSecrets;
  private readonly maxBytes: number;
  private readonly maxFiles: number;

  constructor(dir: string, secrets: LoggerSecrets, options: LoggerOptions = {}) {
    this.logFilePath = path.join(dir, LOG_FILE_NAME);
    this.secrets = normalizeSecrets(secrets);
    this.maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_MAX_BYTES;
    this.maxFiles = typeof options.maxFiles === 'number' && options.maxFiles >= 1
      ? Math.floor(options.maxFiles)
      : DEFAULT_MAX_FILES;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // Best effort: the log dir may be unwritable, writes will simply no-op
    }
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.write('error', event, fields);
  }

  private write(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
    try {
      this.rotateIfNeeded();

      const record: Record<string, unknown> = {
        ts: new Date().toISOString(),
        lvl: level,
        ev: truncate(sanitizeText(event, this.secrets), KEY_TEXT_LIMIT),
      };

      if (fields) {
        const seen = new WeakSet<object>();
        for (const key of Object.keys(fields).slice(0, KEY_LIMIT)) {
          const safeKey = sanitizeKey(key, this.secrets);
          if (safeKey === null) continue;
          const sanitized = sanitizeValue(fields[key], this.secrets, 0, seen);
          if (sanitized !== undefined) record[safeKey] = sanitized;
        }
      }

      let line: string;
      try {
        line = JSON.stringify(record);
      } catch {
        line = JSON.stringify({
          ts: record.ts,
          lvl: level,
          ev: record.ev,
          error: '<unserializable>',
        });
      }

      fs.appendFileSync(this.logFilePath, `${line}\n`, 'utf-8');
    } catch {
      // A logging failure must never affect the app
    }
  }

  private rotateIfNeeded(): void {
    try {
      const stats = fs.statSync(this.logFilePath);
      if (stats.size <= this.maxBytes) return;
    } catch {
      return; // No file yet — nothing to rotate
    }

    try {
      if (this.maxFiles <= 1) {
        fs.truncateSync(this.logFilePath, 0);
        return;
      }

      const oldest = `${this.logFilePath}.${this.maxFiles - 1}`;
      try {
        fs.unlinkSync(oldest);
      } catch {
        // Oldest generation may not exist yet
      }

      for (let index = this.maxFiles - 2; index >= 1; index--) {
        try {
          fs.renameSync(`${this.logFilePath}.${index}`, `${this.logFilePath}.${index + 1}`);
        } catch {
          // Generation missing — skip
        }
      }

      fs.renameSync(this.logFilePath, `${this.logFilePath}.1`);
    } catch {
      // Rotation is best effort; appending matters more than keeping history
    }
  }
}
