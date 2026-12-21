/**
 * A small shell line parser for the fake shell: splits a line into commands joined by `;`, `&&`
 * and `||`, each a pipeline of stages joined by `|`, each stage a list of words with `'` and `"`
 * quotes removed. Hand-written scanning, no regular expressions. Nothing parsed here is ever run.
 */
export type Joiner = ";" | "&&" | "||";

export interface ParsedCommand {
  /** How this command joins the previous one (`;` for the first). */
  readonly joiner: Joiner;
  /** The pipeline's stages, each a list of words. */
  readonly stages: readonly (readonly string[])[];
}

/** Most commands one line may hold; the rest are ignored. */
export const MAX_COMMANDS = 16;

/** Splits text into words, honouring single and double quotes. */
export function tokenize(text: string): string[] {
  const words: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === " " || char === "\t") {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) words.push(current);
  return words;
}

/** Splits on `;`, `&&`, `||` and `|` outside quotes; `|` pieces get the joiner `|`. */
function split(line: string): { joiner: Joiner | "|"; text: string }[] {
  const pieces: { joiner: Joiner | "|"; text: string }[] = [];
  let joiner: Joiner | "|" = ";";
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i] ?? "";
    const next = line[i + 1] ?? "";
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    let found: Joiner | "|" | undefined;
    if ((char === "&" && next === "&") || (char === "|" && next === "|")) {
      found = char === "&" ? "&&" : "||";
      i += 1;
    } else if (char === ";") found = ";";
    else if (char === "|") found = "|";
    if (found === undefined) {
      current += char;
      continue;
    }
    pieces.push({ joiner, text: current });
    joiner = found;
    current = "";
  }
  pieces.push({ joiner, text: current });
  return pieces;
}

/** Parses one line into at most MAX_COMMANDS commands. A trailing `&` (background) is dropped. */
export function parseLine(line: string): ParsedCommand[] {
  const commands: { joiner: Joiner; stages: string[][] }[] = [];
  for (const piece of split(line)) {
    const raw = piece.text.trim();
    const text = raw.endsWith("&") ? raw.slice(0, -1) : raw;
    const words = tokenize(text);
    const last = commands.at(-1);
    if (piece.joiner === "|" && last !== undefined) {
      if (words.length > 0) last.stages.push(words);
      continue;
    }
    if (words.length === 0) continue;
    commands.push({ joiner: piece.joiner === "|" ? ";" : piece.joiner, stages: [words] });
  }
  return commands.slice(0, MAX_COMMANDS);
}

/** A redirect found in a stage: where output would go, or undefined when there is none. */
export interface Redirect {
  readonly words: string[];
  /** The `>` or `>>` target; stderr redirects (`2>`) are dropped. */
  readonly target: string | undefined;
}

/** Removes redirects from a stage's words, keeping the stdout target. */
export function stripRedirects(words: readonly string[]): Redirect {
  const kept: string[] = [];
  let target: string | undefined;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word.startsWith("2>") || word === "&>" || word.startsWith("<")) {
      if (word === "2>" || word === "&>" || word === "<") i += 1;
      continue;
    }
    if (word === ">" || word === ">>") {
      target = words[i + 1];
      i += 1;
    } else if (word.startsWith(">")) {
      target = word.startsWith(">>") ? word.slice(2) : word.slice(1);
    } else kept.push(word);
  }
  return { words: kept, target };
}
