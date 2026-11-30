/* ═══════════════════════════════════════════════════════════════════════════
   EchoTerm — Terminal controller: shell session IPC (interface adapter)
   Translates terminal/shell IPC calls into use case invocations.
   ═══════════════════════════════════════════════════════════════════════════ */

import os from 'os';

import type { DialogService } from '../../domain/ports/dialog-service';
import type { ShellDetector } from '../../domain/ports/shell-detector';
import type { SpawnShellSession } from '../../application/use-cases/spawn-shell-session';
import { sessionEvents } from './session-registry';
import type { LogFn, SendToRenderer, SessionRegistry } from './session-registry';

const SAFE_SHELL_KEYS = new Set(['powershell', 'cmd', 'gitbash', 'ssh', 'wsl']);

/** IPC values are untrusted; only known shell identifiers may be persisted. */
function safeShellKey(value: unknown): string {
  return typeof value === 'string' && SAFE_SHELL_KEYS.has(value) ? value : '<unknown>';
}

/** Only positive integers are meaningful session ids. */
function safeId(value: unknown): number | '<invalid>' {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : '<invalid>';
}

/** Undefined/null mean "no id requested"; anything else is validated. */
function safeRequestedId(value: unknown): number | '<invalid>' | null {
  if (value === undefined || value === null) return null;
  return safeId(value);
}

export class TerminalController {
  constructor(
    private readonly spawnShellSession: SpawnShellSession,
    private readonly shells: ShellDetector,
    private readonly dialogs: DialogService,
    private readonly registry: SessionRegistry,
    private readonly send: SendToRenderer,
    private readonly log?: LogFn,
  ) {}

  getDefaultShells() {
    return {
      shells: this.shells.listShellKeys(),
      gitBashPath: this.shells.getGitBashPath(),
    };
  }

  async locateGitBash() {
    const result = await this.dialogs.pickExistingFile({
      title: 'Locate Git Bash (bash.exe)',
      filters: [{ name: 'bash.exe', extensions: ['exe'] }],
      defaultPath: 'C:\\Program Files\\Git',
    });
    if (!result.canceled && result.filePath) {
      this.shells.setGitBashPath(result.filePath);
      return { path: result.filePath };
    }
    return { path: null };
  }

  spawn(shellKey: string, sessionId?: number) {
    this.log?.('info', 'pty.spawn-request', {
      shellKey: safeShellKey(shellKey),
      requestedId: safeRequestedId(sessionId),
    });
    // Restore reserves ids for Panes it creates before their session starts;
    // starting under that id is what keeps the Pane's identity stable.
    const id = Number.isInteger(sessionId) && (sessionId as number) > 0
      ? (sessionId as number)
      : this.registry.createId();
    const events = sessionEvents(this.registry, id, this.send);
    const result = this.spawnShellSession.execute(shellKey, id, os.homedir(), events);
    if ('error' in result) {
      this.log?.('warn', 'pty.spawn-failed', {
        shellKey: safeShellKey(shellKey),
        errorCode: result.errorCode ?? '<none>',
        error: result.error,
      });
      return { error: result.error, errorCode: result.errorCode };
    }
    this.registry.register(id, { handle: result.handle, shell: shellKey });
    this.log?.('info', 'pty.spawn', { id: safeId(result.id), shell: safeShellKey(result.shell) });
    return { id: result.id, shell: result.shell };
  }

  write(id: number, data: string): void {
    const session = this.registry.get(id);
    if (!session) return;
    try {
      session.handle.write(data);
    } catch (error) {
      // A dead pty must not surface as an uncaughtException in main
      this.log?.('warn', 'pty.write-error', { id: safeId(id), error });
    }
  }

  resize(id: number, cols: number, rows: number): void {
    const session = this.registry.get(id);
    if (!session) return;
    try {
      session.handle.resize(cols, rows);
    } catch (error) {
      this.log?.('warn', 'pty.resize-error', { id: safeId(id), error });
    }
  }

  kill(id: number): void {
    const session = this.registry.get(id);
    this.log?.('info', 'pty.kill-request', { id: safeId(id), found: !!session });
    if (session) {
      try {
        session.handle.kill();
      } catch (error) {
        this.log?.('warn', 'pty.kill-error', { id: safeId(id), error });
      }
      this.registry.remove(id);
    }
  }
}
