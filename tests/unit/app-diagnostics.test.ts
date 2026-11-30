// Tests for src/main/diagnostics/app-diagnostics.ts (no electron runtime)
import { classifyRendererConsoleMessage } from '../../src/main/diagnostics/app-diagnostics';

describe('classifyRendererConsoleMessage', () => {
  it.each([
    ['Session snapshot failed: boom', 'session-snapshot'],
    ['Session snapshot save failed: disk full', 'session-save'],
    ['Restore failed: bad json', 'restore'],
    ['Failed to load update settings: offline', 'update-settings-load'],
    ['Update install failed: quit', 'update-install'],
    ['Failed to save update settings: readonly', 'update-settings-save'],
    ['Auto-update error: network', 'auto-update'],
    ['Failed to load app info: ipc', 'app-info'],
    ['i18n: missing locale', 'i18n'],
  ])('maps %j to %j', (message, code) => {
    expect(classifyRendererConsoleMessage(message)).toBe(code);
  });

  it('returns other for arbitrary text', () => {
    expect(classifyRendererConsoleMessage('Uncaught TypeError: x is undefined')).toBe('other');
    expect(classifyRendererConsoleMessage('')).toBe('other');
  });

  it('matches prefixes case-sensitively', () => {
    expect(classifyRendererConsoleMessage('restore failed: lowercase')).toBe('other');
    expect(classifyRendererConsoleMessage('I18N: uppercase')).toBe('other');
  });

  it('matches only at the start of the message', () => {
    expect(classifyRendererConsoleMessage('prefix Restore failed: no')).toBe('other');
    expect(classifyRendererConsoleMessage('i18n: suffix')).toBe('i18n');
  });
});
