// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import readline from 'readline';
import { CliExit } from './exit.js';

const CTRL_C = String.fromCharCode(3);
const BACKSPACE = String.fromCharCode(8);
const DEL = String.fromCharCode(127);
/**
 * CSI escape sequences: arrow keys and friends, and the bracketed-paste markers
 * a terminal wraps around pasted text. Both are terminal bookkeeping, never key
 * material, and both arrive inside the same chunk as the paste itself.
 */
const CSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[~A-Za-z]', 'g');
/** Stands in for each character of a hidden value, so typing shows progress. */
const MASK = '*';

interface HiddenInput {
  value: string;
  done: boolean;
  canceled: boolean;
}

export const emptyHiddenInput = (): HiddenInput => ({ value: '', done: false, canceled: false });

/**
 * Folds one chunk of raw-mode stdin into the value typed so far.
 *
 * A chunk is not a keystroke. A pasted API key arrives whole, usually with its
 * trailing newline attached and wrapped in paste markers, so treating the chunk
 * as a single character appended the terminator to the key instead of ending
 * the prompt.
 */
export function consumeHiddenChunk(state: HiddenInput, chunk: string): HiddenInput {
  let value = state.value;
  for (const ch of chunk.replace(CSI, '')) {
    if (ch === '\r' || ch === '\n') return { value, done: true, canceled: false };
    if (ch === CTRL_C) return { value: '', done: true, canceled: true };
    if (ch === DEL || ch === BACKSPACE) {
      value = value.slice(0, -1);
      continue;
    }
    // Anything else below space is a control character, not input.
    if (ch < ' ') continue;
    value += ch;
  }
  return { value, done: false, canceled: false };
}

/**
 * The characters to echo when the value goes from `before` to `after`: one mask
 * character per character added, or an erase per character removed.
 *
 * Erasing takes three characters, not one. A lone backspace moves the cursor
 * left without clearing what is under it, so the mask has to be overwritten
 * with a space and the cursor moved back again.
 */
export function maskEcho(before: string, after: string): string {
  const delta = after.length - before.length;
  if (delta > 0) return MASK.repeat(delta);
  return (BACKSPACE + ' ' + BACKSPACE).repeat(-delta);
}

/**
 * Asks a question on the terminal. With `hidden`, what the user types is shown
 * as mask characters rather than in clear, so an API key does not sit in the
 * terminal scrollback.
 *
 * The hidden path creates no readline interface with an output, because one
 * echoes every character it reads.
 *
 * Stdin decides the path, not stdout: raw mode is a property of the input, and
 * `gpcn auth init > log` has a terminal on stdin and a file on stdout. The
 * question and the mask go to whichever of stdout and stderr is a terminal,
 * and nowhere when neither is. Piped stdin is read as one line with no echo.
 *
 * No path leaves the input holding the event loop open: a pipe is referenced
 * only while a question is outstanding, a terminal is released by closing the
 * interface (which also leaves raw mode), and the raw hidden path pauses the
 * stream it resumed. Otherwise a command that asked for a secret would finish
 * its work and then wait for Ctrl-C.
 */

/**
 * One line reader for the whole process, for every input that is not a raw-mode
 * terminal.
 *
 * `auth init` asks two or three questions: the key, the tenant, and the
 * endpoint only when the profile has none. Building a readline per question
 * consumes stdin with the first and leaves the second waiting on a stream that
 * has already ended, so a piped key is read, discarded, and the command exits
 * 0 having saved nothing. One interface, reused, reads every line.
 */
interface LineSource {
  next: () => Promise<string>;
  /** Asks the question through readline itself, on a terminal. */
  ask: (question: string) => void;
  /** What the interface will repaint when the line is redrawn. */
  asked: () => string;
  /** Takes the lines read but not yet asked for, leaving the reader empty. */
  drain: () => string[];
  close: () => void;
}

let sharedReader: LineSource | undefined;

/**
 * Lines read but not yet asked for, held across a close.
 *
 * Closing the interface is the only thing that takes a terminal out of raw
 * mode and gives the handle back, and it also discards whatever readline has
 * already read. A paste arrives as one chunk and readline splits it into
 * every line it holds at once, so those two facts collide: closing loses the
 * lines behind the answer, and not closing leaves an interface attached that
 * nothing will ever shut.
 *
 * Keeping it attached is worse than the swallowed line. The command sits
 * there after it has finished, because the handle is still referenced — and a
 * hidden prompt that follows shares stdin with a live readline, which echoes,
 * so an API key typed after a pasted line goes to the terminal in clear. So
 * the reader always closes, and the lines it had not handed out travel here
 * to the next one.
 */
let carried: string[] = [];

function lineReader(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream): LineSource {
  if (sharedReader) return sharedReader;

  // `terminal: false` off a pipe is what stops readline echoing the input back
  // out. On a terminal the echo is the user seeing what they type.
  const rl = readline.createInterface(
    stdin.isTTY ? { input: stdin, output: stdout } : { input: stdin, terminal: false },
  );

  // A pipe delivers every line in one chunk, and readline emits them all in one
  // tick and then closes. Whoever asks second would otherwise find the line
  // already gone and the interface shut, so lines are queued as they arrive
  // rather than read on demand.
  //
  // Seeded with whatever the last reader had not handed out, and taken from
  // `carried` rather than copied, so nothing is answered twice.
  const queued: string[] = carried.splice(0);
  const waiting: ((line: string) => void)[] = [];
  let ended = false;

  rl.on('line', (line: string) => {
    const next = waiting.shift();
    if (next) next(line);
    else queued.push(line);
  });
  rl.on('close', () => {
    ended = true;
    // Anyone still waiting gets an empty answer. Stdin ending is an answer of
    // nothing, not a reason to hang.
    while (waiting.length > 0) waiting.shift()?.('');
  });

  sharedReader = {
    ask: (question: string) => {
      rl.setPrompt(question);
      rl.prompt();
    },
    asked: () => rl.getPrompt(),
    drain: () => queued.splice(0),
    next: () =>
      new Promise<string>((resolve) => {
        // Referenced while a question is outstanding and released when it is
        // answered. The open input, not the pending promise, keeps Node
        // running, so a reader left referenced holds the command until its
        // producer closes the pipe. Doing it here covers every caller and
        // every refusal path.
        //
        // A pipe only. On a terminal the interface owns the handle and
        // `resetPromptReader()` releases it; an unref here would leave a
        // later `confirm()` or hidden prompt in the same process holding no
        // handle, and Node would exit part-way through its question.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- ref/unref are absent on the plain streams tests hand in, whatever the types claim
        if (!stdin.isTTY) stdin.ref?.();
        const deliver = (line: string) => {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above
          if (!stdin.isTTY) stdin.unref?.();
          resolve(line);
        };
        const line = queued.shift();
        if (line !== undefined) deliver(line);
        else if (ended) deliver('');
        else waiting.push(deliver);
      }),
    close: () => {
      rl.close();
      // Closing is what takes a terminal back out of raw mode, and the pause
      // releases the handle either way. A pipe's release is `deliver`'s
      // unref rather than this, which is why a producer holding the pipe open
      // does not hold the command, whether or not anything closes the reader.
      // A later question builds a fresh interface, which resumes the stream
      // again.
      stdin.pause();
    },
  };
  return sharedReader;
}

/**
 * What the line reader repaints when it redraws the line.
 *
 * The question is the interface's own prompt, not text written out before the
 * interface exists; otherwise the prompt stays at its default and any redraw
 * replaces the question with '> '. That is invisible in the written output —
 * the question appears either way — so this is what tells the two apart.
 */
export function currentQuestion(): string | undefined {
  return sharedReader?.asked();
}

/**
 * Closes the shared reader and drops it.
 *
 * On the production path this is what takes a terminal back out of raw
 * mode once a question is answered. A test also calls it to hand the next
 * call a different stdin.
 */
export function resetPromptReader(): void {
  sharedReader?.close();
  sharedReader = undefined;
  // Anything read ahead goes with it. `prompt` takes the lines it wants to
  // keep before calling this and puts them back afterwards; a test calling
  // it gets a clean reader, rather than one holding a previous test's paste.
  carried = [];
}

/**
 * Asks a question and returns the answer.
 *
 * `trim` defaults to true, which is right for a pasted API key: a paste picks
 * up surrounding whitespace and a key has none in it. It is wrong for a
 * passphrase, where a leading or trailing space is part of the secret, as
 * `--passphrase` and `--passphrase-file` keep it. The caller decides.
 */
export function prompt(question: string, hidden = false, trim = true): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream;
  const stdout = process.stdout as NodeJS.WriteStream;
  const stderr = process.stderr as NodeJS.WriteStream;

  // A terminal to show the question and the mask on. A redirected stream is
  // not one, and gets nothing.
  const echo: { write: (s: string) => unknown } | undefined = stdout.isTTY ? stdout : stderr.isTTY ? stderr : undefined;

  // Raw mode, and therefore masking, needs a terminal on the input. Everything
  // else reads a line: a pipe has nothing to hide from, and a visible question
  // is answered in the clear by definition.
  if (!hidden || !stdin.isTTY) {
    // The question goes to the terminal for a hidden prompt, and to stdout
    // for an ordinary one, which is where readline would have put it.
    //
    // On a terminal readline asks it, rather than this writing it out first.
    // Written out, the question leaves the interface's own prompt at its
    // default, so any redraw — a backspace, an arrow key, a line that wraps —
    // repaints the line as '> ' and the question the user is answering
    // disappears.
    const reader = lineReader(stdin, stdout);
    if (hidden) echo?.write(question);
    else if (stdin.isTTY) reader.ask(question);
    else stdout.write(question);
    return reader.next().then((line) => {
      // A terminal only. Terminal stdin never ends, so a cached interface
      // would hold the event loop open and `auth init` would hang after it
      // finished; closing is also the only way out of raw mode, where Ctrl-C
      // does not raise SIGINT. So the interface always closes, and the lines
      // readline had read but not handed out go to `carried` first. Kept
      // attached instead, it would hang the command and share stdin with a
      // later hidden prompt, which would then echo the key.
      //
      // A pipe is not closed here. Nothing resumes it (`ask` is the terminal
      // branch), so a paused pipe emits no more lines and no `end`, and
      // `echo "$KEY" | gpcn auth init` would exit 0 having saved nothing.
      // `deliver`'s unref releases it instead.
      if (stdin.isTTY) {
        const rest = reader.drain();
        resetPromptReader();
        carried = rest;
      }
      return trim ? line.trim() : line;
    });
  }

  return new Promise((resolve, reject) => {
    echo?.write(question);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- setRawMode is absent on some TTY-like streams, whatever the types claim
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let state = emptyHiddenInput();
    stdin.on('data', function handler(chunk: string) {
      const before = state.value;
      state = consumeHiddenChunk(state, chunk);
      // Ctrl-C clears the value, and redrawing the line for an abandoned prompt
      // is noise on top of the cancellation.
      if (!state.canceled) echo?.write(maskEcho(before, state.value));
      if (!state.done) return;
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above
      stdin.setRawMode?.(false);
      stdin.removeListener('data', handler);
      // Leaving stdin resumed holds the event loop open, so the command hangs
      // after it has finished its work.
      stdin.pause();
      echo?.write('\n');
      // Rejecting rather than throwing: `succeed()` throws, and a throw inside
      // this event handler is an uncaught exception, not something the command
      // can catch. The caller's `catch` sees CliExit and unwinds cleanly.
      if (state.canceled) {
        process.exitCode = 0;
        reject(new CliExit(0));
        return;
      }
      resolve(trim ? state.value.trim() : state.value);
    });
  });
}
