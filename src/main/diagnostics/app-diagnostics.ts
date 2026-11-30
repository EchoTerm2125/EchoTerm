/* ═══════════════════════════════════════════════════════════════════════════
   EchoTerm — Main-process diagnostics
   Turns Electron crash/lifecycle signals into safe log breadcrumbs so the
   next crash (even a hard native abort) can be classified: shutdown teardown,
   mid-session main crash, renderer/GPU crash, hang or external kill.
   Never logs argv, URLs, terminal data or IPC payloads.
   ═══════════════════════════════════════════════════════════════════════════ */

import type { App } from 'electron';

import type { FileLogger } from '../infrastructure/file-logger';

export interface AppDiagnosticsDeps {
  getSessionCount(): number;
  getWindowCount(): number;
}

function uptimeSec(): number {
  return Math.round(process.uptime());
}

function memorySnapshot(): Record<string, number> {
  const usage = process.memoryUsage();
  const toMB = (bytes: number) => Math.round(bytes / (1024 * 1024));
  return {
    rssMB: toMB(usage.rss),
    heapUsedMB: toMB(usage.heapUsed),
    externalMB: toMB(usage.external),
  };
}

const RENDERER_CONSOLE_PREFIXES: Array<[string, string]> = [
  ['Session snapshot failed:', 'session-snapshot'],
  ['Session snapshot save failed:', 'session-save'],
  ['Restore failed:', 'restore'],
  ['Failed to load update settings:', 'update-settings-load'],
  ['Update install failed:', 'update-install'],
  ['Failed to save update settings:', 'update-settings-save'],
  ['Auto-update error:', 'auto-update'],
  ['Failed to load app info:', 'app-info'],
  ['i18n:', 'i18n'],
];

/**
 * Reduce renderer console text to a static code. The raw message can embed
 * paths, hosts or connection details, so only the code is ever persisted.
 */
export function classifyRendererConsoleMessage(message: string): string {
  if (typeof message !== 'string') return 'other';
  for (const [prefix, code] of RENDERER_CONSOLE_PREFIXES) {
    if (message.startsWith(prefix)) return code;
  }
  return 'other';
}

export function installAppDiagnostics(app: App, logger: FileLogger, deps: AppDiagnosticsDeps): void {
  // ─── Child process (GPU / utility) deaths ────────────────────────────────
  app.on('child-process-gone', (_event, details) => {
    logger.warn('process.child-gone', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name,
      serviceName: details.serviceName,
    });
  });

  // ─── Shutdown lifecycle breadcrumbs ──────────────────────────────────────
  const logLifecycle = (event: string) => () => {
    logger.info(`app.${event}`, {
      sessionCount: deps.getSessionCount(),
      windowCount: deps.getWindowCount(),
      uptimeSec: uptimeSec(),
    });
  };
  app.on('before-quit', logLifecycle('before-quit'));
  app.on('will-quit', logLifecycle('will-quit'));
  app.on('quit', (_event, exitCode) => {
    logger.info('app.quit', {
      sessionCount: deps.getSessionCount(),
      windowCount: deps.getWindowCount(),
      uptimeSec: uptimeSec(),
      exitCode,
    });
  });

  // ─── Renderer / web contents health ──────────────────────────────────────
  app.on('web-contents-created', (_event, contents) => {
    const id = contents.id;

    contents.on('render-process-gone', (_goneEvent, details) => {
      logger.error('webcontents.render-gone', {
        id,
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });

    contents.on('unresponsive', () => {
      logger.warn('webcontents.unresponsive', { id });
    });

    contents.on('responsive', () => {
      logger.info('webcontents.responsive', { id });
    });

    contents.on('preload-error', (_preloadEvent, _preloadPath, error) => {
      logger.error('webcontents.preload-error', { id, error });
    });

    contents.on('did-fail-load', (_failEvent, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      // The URL is deliberately omitted: it can carry user paths or hosts
      logger.error('webcontents.fail-load', {
        id,
        errorCode,
        errorDescription,
        isMainFrame,
      });
    });

    contents.on('console-message', (details) => {
      if (details.level !== 'error') return;
      // sourceId (URL) and the raw message are deliberately omitted
      logger.error('renderer.console-error', {
        id,
        code: classifyRendererConsoleMessage(details.message),
        line: details.lineNumber,
      });
    });

    contents.on('did-finish-load', () => {
      logger.info('webcontents.loaded', { id });
    });

    contents.on('destroyed', () => {
      logger.info('webcontents.destroyed', { id });
    });
  });

  // ─── Window session end (OS logoff / shutdown) ──────────────────────────
  app.on('browser-window-created', (_event, win) => {
    win.on('session-end', () => {
      logger.warn('window.session-end');
    });
  });

  // ─── Heartbeat: proves the main process was alive up to the last tick ───
  const heartbeat = setInterval(() => {
    logger.info('app.heartbeat', {
      uptimeSec: uptimeSec(),
      ...memorySnapshot(),
      sessionCount: deps.getSessionCount(),
      windowCount: deps.getWindowCount(),
    });
  }, 5 * 60 * 1000);
  const timer = heartbeat as unknown as { unref?: () => void };
  if (typeof timer.unref === 'function') timer.unref();
}
