/* ═══════════════════════════════════════════════════════════════════════════
   EchoTerm — Active terminal/SSH session registry (main-process state)
   ═══════════════════════════════════════════════════════════════════════════ */

import type { PtyProcessHandle } from '../../domain/ports/pty-gateway';
import type { SessionEvents } from '../../application/session-events';

export type SendToRenderer = (channel: string, ...args: unknown[]) => void;

export type LogLevel = 'info' | 'warn' | 'error';

export type LogFn = (level: LogLevel, event: string, fields?: Record<string, unknown>) => void;

export interface Session {
  handle: PtyProcessHandle;
  shell: string;
}

export class SessionRegistry {
  private readonly sessions = new Map<number, Session>();
  private nextId = 1;

  constructor(private readonly log?: LogFn) {}

  createId(): number {
    return this.nextId++;
  }

  /**
   * Hand out ids for Panes that do not have a session yet (Restore). Advancing
   * the counter keeps later spawns from colliding with the reserved range.
   */
  reserveIds(count: number): number[] {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) ids.push(this.nextId++);
    return ids;
  }

  register(id: number, session: Session): void {
    this.sessions.set(id, session);
    this.log?.('info', 'pty.register', { id, shell: session.shell, total: this.sessions.size });
  }

  get(id: number): Session | undefined {
    return this.sessions.get(id);
  }

  count(): number {
    return this.sessions.size;
  }

  remove(id: number): void {
    this.sessions.delete(id);
    this.log?.('info', 'pty.remove', { id, total: this.sessions.size });
  }

  killAll(): void {
    this.log?.('info', 'pty.kill-all', { count: this.sessions.size });
    for (const [, session] of this.sessions) {
      session.handle.kill();
    }
    this.sessions.clear();
  }
}

/** Per-session event wiring: forward output to the renderer, drop the session on exit. */
export function sessionEvents(registry: SessionRegistry, id: number, send: SendToRenderer): SessionEvents {
  return {
    onData: (data) => send('terminal:data', id, data),
    onExit: () => {
      registry.remove(id);
      send('terminal:exit', id);
    },
  };
}
