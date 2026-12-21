/** The decoy SSH server and its control API (docs/12-phase-ssh-watch.md). */
export const SERVICE_NAME = "ssh-trap";
export const DEFAULT_SSH_PORT = 2222;
export const DEFAULT_CONTROL_PORT = 3200;

export {
  DEFAULT_IDENT,
  DEFAULT_WEAK_PAIRS,
  identSoftware,
  parseWeakPairs,
  readSshTrapConfig,
  type SshTrapConfig,
  type WeakPair,
} from "./config.js";
export { buildControlApp, type ControlDeps } from "./control.js";
export {
  CANARY_AWS_KEY_ID,
  CANARY_AWS_SECRET,
  CANARY_DB_PASSWORD,
  buildFakeFs,
  listDir,
  resolvePath,
} from "./fake-fs.js";
export {
  createReadableKey,
  generateHostKey,
  isReadableKey,
  loadHostKeys,
  type HostKeyKind,
  type HostKeys,
  type KeyGenerator,
  type LoadHostKeysOptions,
} from "./host-keys.js";
export { LineEditor, type EditorEvent } from "./line-editor.js";
export { parseLine, stripRedirects, tokenize } from "./parse.js";
export { RestrictionStore } from "./restrictions.js";
export { passwordHash, printable, sanitise } from "./sanitise.js";
export { DecoyServer, type DecoyOptions } from "./server.js";
export { runLine } from "./shell.js";
export { fsForUser, newShellState, prompt, type ShellContext } from "./shell-context.js";
export { SshLog } from "./ssh-log.js";
export { start, type RunningSshTrap } from "./main.js";
