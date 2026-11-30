// Tests for src/main/infrastructure/file-logger.ts (real files, no electron)
import fs from 'fs';
import os from 'os';
import path from 'path';

import { FileLogger, type LoggerSecrets } from '../../src/main/infrastructure/file-logger';

const SECRETS: LoggerSecrets = {
  homeDir: path.join(os.tmpdir(), 'echoterm-secret-home'),
  username: 'qtester',
  hostname: 'qt-host-01',
  userDataPath: path.join(os.tmpdir(), 'echoterm-secret-home', 'AppData', 'EchoTerm'),
  appDataPath: path.join(os.tmpdir(), 'echoterm-secret-home', 'AppData'),
};

let dir: string;
let logger: FileLogger;
let logPath: string;

function records(): Array<Record<string, unknown>> {
  const raw = fs.readFileSync(logPath, 'utf-8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function recordFor(event: string): Record<string, unknown> {
  const found = records().find((entry) => entry.ev === event);
  expect(found).toBeDefined();
  return found as Record<string, unknown>;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoterm-logger-'));
  logPath = path.join(dir, 'echoterm.log');
  logger = new FileLogger(dir, SECRETS);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('FileLogger', () => {
  it('writes a JSON line and scrubs paths, username and hostname from errors', () => {
    logger.error('test.event', {
      error: new Error(`boom ${SECRETS.homeDir} ${SECRETS.username} ${SECRETS.hostname}`),
    });

    const record = recordFor('test.event');
    expect(record.lvl).toBe('error');
    expect(typeof record.ts).toBe('string');

    const error = record.error as { name: string; message: string; stack?: string };
    expect(error.name).toBe('Error');
    expect(error.message).not.toContain(SECRETS.homeDir);
    expect(error.message).not.toContain(SECRETS.username);
    expect(error.message).not.toContain(SECRETS.hostname);
    expect(error.message).toContain('~');
    expect(error.message).toContain('<user>');
    expect(error.message).toContain('<host>');

    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(SECRETS.username);
    expect(serialized).not.toContain(SECRETS.hostname);
  });

  it('truncates long string values to at most 300 characters', () => {
    logger.info('test.long', { text: 'x'.repeat(1000) });

    const record = recordFor('test.long');
    expect(typeof record.text).toBe('string');
    expect((record.text as string).length).toBeLessThanOrEqual(300);
  });

  it('rotates the log before appending once maxBytes is exceeded', () => {
    const small = new FileLogger(dir, SECRETS, { maxBytes: 300, maxFiles: 2 });
    for (let index = 0; index < 10; index++) {
      small.info('test.rotate', { payload: 'y'.repeat(200) });
    }

    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.existsSync(`${logPath}.2`)).toBe(false);
    const files = fs.readdirSync(dir).filter((name) => name.startsWith('echoterm.log'));
    expect(files.length).toBeLessThanOrEqual(2);
  });

  it('never persists raw paths, username or hostname in any form', () => {
    const appData = SECRETS.appDataPath as string;
    const variants = [
      SECRETS.userDataPath,
      SECRETS.userDataPath.replace(/\\/g, '/'),
      appData,
      appData.replace(/\\/g, '/'),
      SECRETS.homeDir,
      SECRETS.homeDir.replace(/\\/g, '/'),
    ];

    logger.error('test.raw-error', { error: new Error(variants.join(' | ')) });
    logger.info('test.raw-string', {
      userData: variants[0],
      userDataForward: variants[1],
      appData: variants[2],
      appDataForward: variants[3],
      home: variants[4],
      homeForward: variants[5],
      owner: SECRETS.username.toUpperCase(),
      machine: SECRETS.hostname.toUpperCase(),
    });

    const raw = fs.readFileSync(logPath, 'utf-8');
    const lowered = raw.toLowerCase();

    for (const secret of [SECRETS.userDataPath, appData, SECRETS.homeDir, SECRETS.username, SECRETS.hostname]) {
      expect(lowered).not.toContain(secret.toLowerCase());
      expect(lowered).not.toContain(secret.replace(/\\/g, '/').toLowerCase());
    }

    expect(raw).toContain('<userData>');
    expect(raw).toContain('<appData>');
    expect(raw).toContain('<host>');
    expect(raw).toContain('<user>');
    expect(raw).toContain('~');

    for (const line of raw.split('\n').filter((entry) => entry.trim().length > 0)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('redacts URLs with credentials and query tokens', () => {
    logger.info('test.url', {
      text: 'request https://user:pass@example.com/path?token=abc failed',
    });

    const raw = fs.readFileSync(logPath, 'utf-8');
    expect(raw).not.toContain('user:pass');
    expect(raw).not.toContain('example.com');
    expect(raw).not.toContain('token=abc');
    expect(raw).toContain('<url>');
  });

  it('scrubs nested values and serializes circular structures', () => {
    const node: Record<string, unknown> = {
      name: SECRETS.username,
      machine: SECRETS.hostname,
    };
    node.self = node;

    logger.info('test.circular', { payload: node });

    const raw = fs.readFileSync(logPath, 'utf-8');
    expect(raw.toLowerCase()).not.toContain(SECRETS.username.toLowerCase());
    expect(raw.toLowerCase()).not.toContain(SECRETS.hostname.toLowerCase());

    const serialized = JSON.stringify(recordFor('test.circular'));
    expect(serialized).toContain('<circular>');
    expect(serialized).toContain('<user>');
    expect(serialized).toContain('<host>');
  });

  it('sanitizes field keys and skips prototype-shaped keys', () => {
    const fields: Record<string, unknown> = {
      [`owner-${SECRETS.username}`]: 'value',
      nested: { [`machine-${SECRETS.hostname}`]: 'inner' },
    };
    Object.defineProperty(fields, '__proto__', {
      value: 'polluted',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    logger.info('test.keys', fields);

    const record = recordFor('test.keys');
    expect(record['owner-<user>']).toBe('value');
    expect(record.nested).toEqual({ 'machine-<host>': 'inner' });

    const raw = fs.readFileSync(logPath, 'utf-8');
    expect(raw.toLowerCase()).not.toContain(SECRETS.username.toLowerCase());
    expect(raw.toLowerCase()).not.toContain(SECRETS.hostname.toLowerCase());
    expect(raw).not.toContain('__proto__');
    expect(raw).not.toContain('polluted');
  });

  it('scrubs the event name before persisting it', () => {
    logger.info(`ev-${SECRETS.username}-${SECRETS.hostname}`, { ok: true });

    expect(records()[0].ev).toBe('ev-<user>-<host>');
  });

  it('keeps every rotated file valid JSON and appends the newest record to the base file', () => {
    const small = new FileLogger(dir, SECRETS, { maxBytes: 300, maxFiles: 3 });
    for (let index = 0; index < 12; index++) {
      small.info('test.rotate-json', { payload: `${index}-${'y'.repeat(200)}` });
    }

    const files = [logPath, `${logPath}.1`, `${logPath}.2`];
    expect(fs.existsSync(files[1])).toBe(true);
    expect(fs.existsSync(files[2])).toBe(true);

    for (const file of files) {
      const lines = fs
        .readFileSync(file, 'utf-8')
        .split('\n')
        .filter((line) => line.trim().length > 0);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    }

    const base = records();
    expect(base.length).toBeGreaterThan(0);
    expect(base[base.length - 1].ev).toBe('test.rotate-json');
    expect((base[base.length - 1].payload as string).startsWith('11-')).toBe(true);
  });
});
