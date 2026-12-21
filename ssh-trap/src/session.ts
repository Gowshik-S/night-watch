/**
 * One SSH session channel on the decoy: a pty is accepted, a shell gets the MOTD, a prompt and the
 * fake shell; an exec request runs its command string through the same fake shell. Every other
 * request (X11, agent forwarding, sftp and other subsystems, env) is refused or ignored.
 */
import type { ServerChannel, Session } from "ssh2";
import { LineEditor, type EditorEvent } from "./line-editor.js";
import { runLine } from "./shell.js";
import { newShellState, prompt, type ShellContext, type ShellState } from "./shell-context.js";
import { motd } from "./system-info.js";

export interface SessionHooks {
  readonly ctx: ShellContext;
  /** Records a command (typed at the prompt, or sent with exec). */
  readonly onCommand: (via: "shell" | "exec", command: string) => void;
  /** The user logged out: the connection ends. */
  readonly onLogout: () => void;
  /** Waits before a pretend network failure is printed. */
  readonly wait: (ms: number) => Promise<void>;
  /** Reports a failure inside the session (the session ends, never the server). */
  readonly onError: (error: unknown) => void;
}

/** Writes to a channel that may already be closed. */
function send(stream: ServerChannel, text: string): void {
  if (text === "" || !stream.writable) return;
  stream.write(text);
}

/** Ends a channel with an exit status, if it is still open. */
function finish(stream: ServerChannel, code: number): void {
  if (!stream.writable) return;
  stream.exit(code);
  stream.end();
}

async function runExec(stream: ServerChannel, command: string, hooks: SessionHooks): Promise<void> {
  hooks.onCommand("exec", command);
  const result = runLine(command, newShellState(hooks.ctx), hooks.ctx);
  if ((result.waitMs ?? 0) > 0) await hooks.wait(result.waitMs ?? 0);
  if (result.output !== "") send(stream, `${result.output}\n`);
  finish(stream, result.code);
}

class InteractiveShell {
  private readonly state: ShellState;
  private readonly editor: LineEditor;
  private queue: Promise<void> = Promise.resolve();
  private done = false;

  constructor(
    private readonly stream: ServerChannel,
    private readonly pty: boolean,
    private readonly hooks: SessionHooks,
  ) {
    this.state = newShellState(hooks.ctx);
    this.editor = new LineEditor(pty);
  }

  start(): void {
    const { ctx } = this.hooks;
    if (this.pty) {
      send(this.stream, this.lines(motd(ctx.now(), ctx.loginMs - 15 * 3_600_000)));
      send(this.stream, prompt(this.state, ctx));
    }
    this.stream.on("data", (data: Buffer) => {
      for (const event of this.editor.feed(data)) {
        this.queue = this.queue.then(() => this.handle(event)).catch(this.hooks.onError);
      }
    });
  }

  private lines(text: string): string {
    return this.pty ? text.replaceAll("\n", "\r\n") : text;
  }

  private prompt(): void {
    if (this.pty && !this.done) send(this.stream, prompt(this.state, this.hooks.ctx));
  }

  private logout(): void {
    if (this.done) return;
    this.done = true;
    send(this.stream, this.lines("logout\n"));
    finish(this.stream, 0);
    this.hooks.onLogout();
  }

  private async handle(event: EditorEvent): Promise<void> {
    if (this.done) return;
    switch (event.kind) {
      case "echo":
        send(this.stream, event.text);
        return;
      case "interrupt":
        send(this.stream, this.pty ? "^C\r\n" : "");
        this.prompt();
        return;
      case "eof":
        this.logout();
        return;
      case "line":
        await this.line(event.text);
    }
  }

  private async line(raw: string): Promise<void> {
    if (this.pty) send(this.stream, "\r\n");
    const text = raw.trim();
    if (text === "") {
      this.prompt();
      return;
    }
    this.state.history.push(text);
    this.hooks.onCommand("shell", text);
    const result = runLine(text, this.state, this.hooks.ctx);
    if ((result.waitMs ?? 0) > 0) await this.hooks.wait(result.waitMs ?? 0);
    if (result.output !== "") send(this.stream, this.lines(`${result.output}\n`));
    if (result.exit === true) this.logout();
    else this.prompt();
  }
}

/**
 * Answers a channel request. ssh2 passes no accept or reject function when the client asked for no
 * reply, although its types say it always does.
 */
function answer(reply: (() => void) | undefined): void {
  reply?.();
}

/** Serves one session channel until the client closes it or logs out. */
export function serveSession(session: Session, hooks: SessionHooks): void {
  let pty = false;
  let started = false;
  session.on("pty", (accept) => {
    pty = true;
    answer(accept);
  });
  session.on("window-change", (accept) => {
    answer(accept);
  });
  session.on("signal", (accept) => {
    answer(accept);
  });
  // Refused, like an OpenSSH server with these features off.
  for (const request of ["env", "x11", "auth-agent", "subsystem", "sftp"] as const)
    session.on(request, (_accept: unknown, reject: () => void) => {
      answer(reject);
    });
  session.on("shell", (accept, reject) => {
    if (started) {
      answer(reject);
      return;
    }
    started = true;
    const stream = accept();
    stream.on("error", hooks.onError);
    new InteractiveShell(stream, pty, hooks).start();
  });
  session.on("exec", (accept, reject, info) => {
    if (started) {
      answer(reject);
      return;
    }
    started = true;
    const stream = accept();
    stream.on("error", hooks.onError);
    runExec(stream, info.command, hooks).catch(hooks.onError);
  });
}
