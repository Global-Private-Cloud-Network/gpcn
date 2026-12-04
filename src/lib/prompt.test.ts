// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import {
  consumeHiddenChunk,
  currentQuestion,
  emptyHiddenInput,
  maskEcho,
  prompt,
  resetPromptReader,
} from './prompt.js';
import { CliExit } from './exit.js';

const ESC = String.fromCharCode(27);
const CTRL_C = String.fromCharCode(3);
const DEL = String.fromCharCode(127);
const BACKSPACE = String.fromCharCode(8);

/** Feeds chunks in order, the way stdin delivers them in raw mode. */
function feed(...chunks: string[]) {
  let state = emptyHiddenInput();
  for (const c of chunks) state = consumeHiddenChunk(state, c);
  return state;
}

describe('hidden prompt input', () => {
  it('accumulates typed characters without finishing', () => {
    const state = feed('g', 'p', 'c', 'n');
    expect(state).toEqual({ value: 'gpcn', done: false, canceled: false });
  });

  it('finishes on Enter, keeping the value clean', () => {
    const state = feed('gpcn_secret', '\r');
    expect(state).toEqual({ value: 'gpcn_secret', done: true, canceled: false });
  });

  it('takes a pasted key that arrives as one chunk with its newline attached', () => {
    // A paste is one chunk, not one keystroke, so a handler reading keystrokes
    // appends the terminator to the key instead of ending the prompt.
    const state = feed('gpcn_pastedkey\r');
    expect(state).toEqual({ value: 'gpcn_pastedkey', done: true, canceled: false });
  });

  it('ignores anything after the terminator in the same chunk', () => {
    const state = feed('gpcn_key\rtrailing');
    expect(state.value).toBe('gpcn_key');
    expect(state.done).toBe(true);
  });

  it('strips bracketed-paste markers the terminal wraps around a paste', () => {
    const state = feed(`${ESC}[200~gpcn_bracketed${ESC}[201~\r`);
    expect(state).toEqual({ value: 'gpcn_bracketed', done: true, canceled: false });
  });

  it('ignores arrow keys and other escape sequences', () => {
    const state = feed('gpcn', `${ESC}[A`, `${ESC}[D`, '_key');
    expect(state.value).toBe('gpcn_key');
  });

  it('handles backspace and delete', () => {
    expect(feed('gpcnX', BACKSPACE).value).toBe('gpcn');
    expect(feed('gpcnY', DEL).value).toBe('gpcn');
    expect(feed('a', BACKSPACE, BACKSPACE).value).toBe('');
  });

  it('cancels on Ctrl-C and keeps nothing', () => {
    const state = feed('gpcn_secret', CTRL_C);
    expect(state).toEqual({ value: '', done: true, canceled: true });
  });

  it('drops stray control characters rather than storing them', () => {
    const state = feed(`gpcn${String.fromCharCode(1)}_key${String.fromCharCode(0)}`);
    expect(state.value).toBe('gpcn_key');
  });

  it('accepts a newline terminator as well as a carriage return', () => {
    expect(feed('gpcn_key\n').done).toBe(true);
    expect(feed('gpcn_key\n').value).toBe('gpcn_key');
  });
});

describe('hidden prompt masking', () => {
  const ERASE = BACKSPACE + ' ' + BACKSPACE;

  it('masks one character per character typed', () => {
    expect(maskEcho('', 'g')).toBe('*');
    expect(maskEcho('gpc', 'gpcn')).toBe('*');
  });

  it('masks a whole pasted value at once', () => {
    expect(maskEcho('', 'gpcn_key')).toBe('********');
  });

  it('erases a mask when a character is removed', () => {
    expect(maskEcho('gpcn', 'gpc')).toBe(ERASE);
    expect(maskEcho('gpcn', 'gp')).toBe(ERASE + ERASE);
  });

  it('writes nothing when the value is unchanged', () => {
    // An arrow key or a paste marker moves no characters into the value.
    expect(maskEcho('gpcn', 'gpcn')).toBe('');
  });

  it('never contains any of the value it stands for', () => {
    expect(maskEcho('', 'gpcn_supersecret')).not.toContain('s');
  });
});

describe('hidden prompt does not echo', () => {
  const real = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
  const swap = (name: 'stdin' | 'stdout' | 'stderr', value: unknown) =>
    Object.defineProperty(process, name, { value, configurable: true });

  /**
   * A terminal on stdin: raw mode available, chunks arrive as they are typed.
   *
   * `pause` and `setRawMode` are recorded, not ignored. A fake that omits
   * both cannot catch a prompt that leaves stdin resumed and hangs the
   * command, or one that leaves the terminal in raw mode where ^C is not a
   * signal.
   */
  const ttyStdin = () => {
    const paused: true[] = [];
    const rawModes: boolean[] = [];
    const unrefs: true[] = [];
    return Object.assign(new EventEmitter(), {
      isTTY: true,
      ref: () => undefined,
      unref: () => unrefs.push(true),
      unrefCount: () => unrefs.length,
      setRawMode: (on: boolean) => rawModes.push(on),
      rawModes: () => rawModes,
      resume: () => undefined,
      setEncoding: () => undefined,
      pause: () => paused.push(true),
      pausedCount: () => paused.length,
    });
  };

  beforeEach(() => {
    // The reader is cached for the whole process, so one built here is
    // handed to every test after it whatever stdin they swap in. Reset before
    // each case, none inherits what the last one left.
    resetPromptReader();
  });

  afterEach(() => {
    resetPromptReader();
    swap('stdin', real.stdin);
    swap('stdout', real.stdout);
    swap('stderr', real.stderr);
  });

  it('writes the question and a mask, never the key itself', async () => {
    // What this guards: a readline interface attached to stdout echoes every
    // character it reads, so the API key is typed in clear and stays in the
    // terminal scrollback.
    const written: string[] = [];
    const stdin = ttyStdin();
    swap('stdout', { isTTY: true, write: (s: string) => written.push(s) });
    swap('stdin', stdin);

    const answer = prompt('GPCN API key: ', true);
    stdin.emit('data', 'gpcn_supersecret\r');

    expect(await answer).toBe('gpcn_supersecret');
    expect(written).toEqual(['GPCN API key: ', '*'.repeat('gpcn_supersecret'.length), '\n']);
    expect(written.join('')).not.toContain('supersecret');
  });

  it('masks as it goes and erases on backspace', async () => {
    const written: string[] = [];
    const stdin = ttyStdin();
    swap('stdout', { isTTY: true, write: (s: string) => written.push(s) });
    swap('stdin', stdin);

    const answer = prompt('Key: ', true);
    stdin.emit('data', 'g');
    stdin.emit('data', 'X');
    stdin.emit('data', BACKSPACE);
    stdin.emit('data', 'pcn\r');

    expect(await answer).toBe('gpcn');
    expect(written).toEqual(['Key: ', '*', '*', BACKSPACE + ' ' + BACKSPACE, '***', '\n']);
  });

  it('leaves no data listener behind once answered', async () => {
    const stdin = ttyStdin();
    swap('stdout', { isTTY: true, write: () => undefined });
    swap('stdin', stdin);

    const answer = prompt('Key: ', true);
    stdin.emit('data', 'abc\r');
    await answer;
    expect(stdin.listenerCount('data')).toBe(0);
  });

  it('keeps the key out of a redirected stdout', async () => {
    // `gpcn auth init > log`: a terminal on stdin, a file on stdout. Asking
    // whether stdout is a terminal would fall through to readline, which
    // echoes the typed key into the file. The mask goes to stderr, which is
    // still the terminal, and stdout gets nothing.
    const toStdout: string[] = [];
    const toStderr: string[] = [];
    const stdin = ttyStdin();
    swap('stdout', { isTTY: false, write: (s: string) => toStdout.push(s) });
    swap('stderr', { isTTY: true, write: (s: string) => toStderr.push(s) });
    swap('stdin', stdin);

    const answer = prompt('GPCN API key: ', true);
    stdin.emit('data', 'gpcn_supersecret\r');

    expect(await answer).toBe('gpcn_supersecret');
    expect(toStdout).toEqual([]);
    expect(toStderr.join('')).toContain('GPCN API key: ');
    expect(toStderr.join('')).not.toContain('supersecret');
  });

  it('reads a piped key without echoing it anywhere', async () => {
    // CI feeds the key on stdin and captures both output streams. Nothing
    // typed is a terminal, so nothing is shown, and the key is read as one line.
    const { Readable } = await import('stream');
    const toStdout: string[] = [];
    const toStderr: string[] = [];
    swap('stdin', Object.assign(Readable.from(['gpcn_piped\n']), { isTTY: false }));
    swap('stdout', { isTTY: false, write: (s: string) => toStdout.push(s) });
    swap('stderr', { isTTY: false, write: (s: string) => toStderr.push(s) });

    expect(await prompt('GPCN API key: ', true)).toBe('gpcn_piped');
    expect(toStdout.join('') + toStderr.join('')).not.toContain('gpcn_piped');
  });

  it('pauses stdin, so the command can exit once it has its answer', async () => {
    // A resumed stdin holds the event loop open. Left resumed, every command
    // that asks for a secret finishes its work and then sits there until
    // Ctrl-C.
    const stdin = ttyStdin();
    swap('stdout', { isTTY: true, write: () => undefined });
    swap('stdin', stdin);

    const answer = prompt('Key: ', true);
    stdin.emit('data', 'abc\r');
    await answer;
    expect(stdin.pausedCount()).toBe(1);
  });

  it('unwinds cleanly on Ctrl-C instead of throwing out of the event handler', async () => {
    // succeed() throws. Thrown from inside a stdin 'data' handler that is an
    // uncaught exception, so a cancel path calling it gives the user a stack
    // trace and exit 1 where a clean exit 0 is intended. The cancel path
    // rejects instead, which the awaiting command's catch can actually see.
    const stdin = ttyStdin();
    swap('stdout', { isTTY: true, write: () => undefined });
    swap('stdin', stdin);
    process.exitCode = 1;

    const answer = prompt('Key: ', true);
    stdin.emit('data', CTRL_C);
    await expect(answer).rejects.toBeInstanceOf(CliExit);
    expect(process.exitCode).toBe(0);
    expect(stdin.pausedCount()).toBe(1);
    process.exitCode = 0;
  });

  it('answers two questions from one piped stdin', async () => {
    // `auth init` asks for the key and then the tenant ID. A readline per
    // question consumes stdin with the first and leaves the second waiting on
    // a stream that has already ended: the piped key is read, discarded, and
    // the command exits 0 having saved nothing.
    const { Readable } = await import('stream');
    resetPromptReader();
    swap('stdin', Object.assign(Readable.from(['gpcn_piped\ntenant-123\n']), { isTTY: false }));
    swap('stdout', { isTTY: false, write: () => undefined });
    swap('stderr', { isTTY: false, write: () => undefined });

    expect(await prompt('GPCN API key: ', true)).toBe('gpcn_piped');
    expect(await prompt('Default tenant ID: ')).toBe('tenant-123');
    resetPromptReader();
  });

  it('leaves a terminal stdin paused on the plain path too, not only the hidden one', async () => {
    // What this guards: on a terminal stdin never ends, so a cached readline
    // interface left running would hold a ref'd handle open and the event loop
    // would never drain. `auth init` would read both answers, write the
    // profile, print its success lines, and then sit there until the operator
    // interrupted a command that had already worked.
    //
    // The pause assertion above covers the raw-mode branch only, which is a
    // different code path and could not have seen this.
    resetPromptReader();
    const stdin = ttyStdin();
    swap('stdin', stdin);
    // readline in terminal mode subscribes to its output, so this one has to
    // be a stream and not the plain object the raw-mode cases can get away with.
    swap('stdout', Object.assign(new EventEmitter(), { isTTY: true, write: () => true, columns: 80 }));
    swap('stderr', { isTTY: true, write: () => undefined });

    const answer = prompt('Default tenant ID: ');
    stdin.emit('data', 'tenant-123\n');

    expect(await answer).toBe('tenant-123');
    expect(stdin.pausedCount()).toBeGreaterThan(0);
    resetPromptReader();
  });

  it('keeps a pasted second line, rather than closing it away', async () => {
    // Closing the interface is what takes the tty out of raw mode, and it
    // also drops whatever readline has already read. A terminal usually has
    // nothing read ahead — but a paste arrives as one chunk and readline
    // splits it into every line it holds at once, so closing after the first
    // answer swallows the second and the next question sits waiting for a
    // line that has already been delivered.
    const stdin = ttyStdin();
    swap('stdin', stdin);
    swap('stdout', Object.assign(new EventEmitter(), { isTTY: true, write: () => true, columns: 80 }));
    swap('stderr', { isTTY: true, write: () => undefined });

    const first = prompt('Key: ');
    stdin.emit('data', 'pasted-key' + '\n' + 'pasted-tenant' + '\n');
    expect(await first).toBe('pasted-key');

    // Snapshotted here, not at the end: taken afterwards it is satisfied by
    // the close following the second answer, and says nothing about the gap
    // between the two, which is the whole of what it is asserting.
    const betweenTheTwo = [...stdin.rawModes()];
    expect(betweenTheTwo[betweenTheTwo.length - 1]).toBe(false);

    const second = prompt('Tenant: ');
    expect(await second).toBe('pasted-tenant');
  });

  it('closes the reader when more was pasted than was asked for', async () => {
    // Carrying the queued lines is what lets the reader close every time.
    // Keeping it attached while lines are queued does not work: nothing ever
    // closes an interface whose queue is never drained, so the terminal
    // handle stays referenced and the command sits there after it has
    // finished — and a hidden prompt that follows shares stdin with a live
    // readline, which echoes, so a key typed after a pasted line goes to the
    // terminal in clear.
    const stdin = ttyStdin();
    swap('stdin', stdin);
    swap('stdout', Object.assign(new EventEmitter(), { isTTY: true, write: () => true, columns: 80 }));
    swap('stderr', { isTTY: true, write: () => undefined });

    // One question, two lines. The second is never asked for.
    const only = prompt('Tenant: ');
    stdin.emit('data', 'ent-1' + '\n' + '\n');
    expect(await only).toBe('ent-1');

    // The interface is gone: the stream was paused and raw mode dropped,
    // neither of which happens while one is still attached.
    expect(stdin.pausedCount()).toBeGreaterThan(0);
    expect(stdin.rawModes()).toContain(false);
    expect(currentQuestion()).toBeUndefined();
  });

  it('leaves a terminal referenced, so a later question is not cut short', async () => {
    // The release belongs to the pipe. Unreferencing a terminal outlives the
    // question that did it, because nothing refs the stream again except the
    // next question through this same reader — so a later `confirm()` or
    // hidden prompt would hold no handle and the process would exit 0 with
    // its question still on screen.
    const stdin = ttyStdin();
    swap('stdin', stdin);
    swap('stdout', Object.assign(new EventEmitter(), { isTTY: true, write: () => true, columns: 80 }));
    swap('stderr', { isTTY: true, write: () => undefined });

    const answer = prompt('Default tenant ID: ');
    stdin.emit('data', 'tenant-123' + '\n');
    expect(await answer).toBe('tenant-123');

    expect(stdin.unrefCount()).toBe(0);
  });

  it('asks the question through readline, so a redraw does not lose it', async () => {
    // Written out with stdout.write before the interface is built, the
    // question leaves the interface's own prompt at its default. Any redraw —
    // a backspace, an arrow key, a line that wraps — then repaints the line
    // as '> ' and the question the user is answering disappears.
    const written: string[] = [];
    const stdin = ttyStdin();
    swap('stdin', stdin);
    swap(
      'stdout',
      Object.assign(new EventEmitter(), {
        isTTY: true,
        write: (t: string) => {
          written.push(t);
          return true;
        },
        columns: 80,
      }),
    );
    swap('stderr', { isTTY: true, write: () => undefined });

    const answer = prompt('Default tenant ID: ');

    // Asserted while the question is outstanding, which is when a redraw
    // happens and the only time it matters. The interface is closed once the
    // answer is in, so the terminal leaves raw mode.
    expect(currentQuestion()).toBe('Default tenant ID: ');

    stdin.emit('data', 'tenant-123' + '\n');
    expect(await answer).toBe('tenant-123');
    // Written out either way, so that alone proves nothing.
    expect(written.join('')).toContain('Default tenant ID: ');
  });

  it('gives the terminal back out of raw mode once it has the answer', async () => {
    // A readline over a terminal puts stdin in raw mode, where the tty stops
    // turning ^C into a signal, and only closing the interface puts that
    // back. Pausing alone left the terminal raw for the rest of the command,
    // so an interactive `auth init` against a slow API ignored Ctrl-C through
    // every retry of the verification.
    resetPromptReader();
    const stdin = ttyStdin();
    swap('stdin', stdin);
    swap('stdout', Object.assign(new EventEmitter(), { isTTY: true, write: () => true, columns: 80 }));
    swap('stderr', { isTTY: true, write: () => undefined });

    const answer = prompt('Default tenant ID: ');
    stdin.emit('data', 'tenant-123' + '\n');
    expect(await answer).toBe('tenant-123');

    // Raw while the question was outstanding, and handed back afterwards.
    expect(stdin.rawModes()).toContain(true);
    expect(stdin.rawModes().at(-1)).toBe(false);
    resetPromptReader();
  });
  it('reads a second piped line that arrives after the first was answered', async () => {
    // The shape the existing piped cases cannot see: theirs use
    // Readable.from([...]), which has already ended by the time the first
    // answer resolves, so a paused stream and a live one behave the same.
    //
    // Here the second line is pushed only once the first is in hand. Pausing
    // a pipe is permanent — nothing resumes it, because only the terminal
    // branch asks through readline — so no further line event arrives and no
    // end event either, which means the close handler never resolves the
    // waiter with an empty answer. With stdin paused nothing holds the event
    // loop open, so a paused pipe leaves `echo "$KEY" | gpcn auth init`
    // printing the tenant question and exiting 0 having saved nothing.
    const { Readable } = await import('stream');
    resetPromptReader();
    const stdin = Object.assign(new Readable({ read: () => undefined }), { isTTY: false });
    swap('stdin', stdin);
    swap('stdout', { isTTY: false, write: () => undefined });
    swap('stderr', { isTTY: false, write: () => undefined });

    stdin.push('gpcn_piped' + '\n');
    expect(await prompt('GPCN API key: ', true)).toBe('gpcn_piped');

    // Only now, which is what a producer with any latency between its two
    // lines does.
    const second = prompt('Default tenant ID: ');
    stdin.push('ent-1' + '\n');
    await expect(
      Promise.race([second, new Promise((resolve) => setTimeout(() => resolve('<NEVER DELIVERED>'), 1500))]),
    ).resolves.toBe('ent-1');
    resetPromptReader();
  });

  it('still answers an empty string when a piped stdin ends mid-question', async () => {
    // The same race, ended rather than continued: a producer that closes
    // after one line. A paused stream never emits end either, so this hung
    // just as the case above did.
    const { Readable } = await import('stream');
    resetPromptReader();
    const stdin = Object.assign(new Readable({ read: () => undefined }), { isTTY: false });
    swap('stdin', stdin);
    swap('stdout', { isTTY: false, write: () => undefined });
    swap('stderr', { isTTY: false, write: () => undefined });

    stdin.push('gpcn_piped' + '\n');
    expect(await prompt('GPCN API key: ', true)).toBe('gpcn_piped');

    const second = prompt('Default tenant ID: ');
    stdin.push(null);
    await expect(
      Promise.race([second, new Promise((resolve) => setTimeout(() => resolve('<NEVER DELIVERED>'), 1500))]),
    ).resolves.toBe('');
    resetPromptReader();
  });
  it('stops holding a pipe open the moment it has an answer', async () => {
    // A pending promise does not keep Node running; the open input does. So
    // a command that has read everything it asked for stays alive until its
    // producer closes the pipe, unless the pipe is released.
    //
    // The reference is taken again for the next question, so nothing exits
    // while one is outstanding, and that is the half a release alone would
    // break.
    const { Readable } = await import('stream');
    resetPromptReader();
    const refs: string[] = [];
    const stdin = Object.assign(new Readable({ read: () => undefined }), {
      isTTY: false,
      ref: () => refs.push('ref'),
      unref: () => refs.push('unref'),
    });
    swap('stdin', stdin);
    swap('stdout', { isTTY: false, write: () => undefined });
    swap('stderr', { isTTY: false, write: () => undefined });

    const first = prompt('GPCN API key: ', true);
    // Referenced while the question is outstanding and nothing has answered.
    expect(refs).toEqual(['ref']);

    stdin.push('gpcn_piped' + '\n');
    expect(await first).toBe('gpcn_piped');
    // Released as soon as the answer is in hand.
    expect(refs).toEqual(['ref', 'unref']);

    const second = prompt('Default tenant ID: ');
    // And referenced again for the next one.
    expect(refs).toEqual(['ref', 'unref', 'ref']);
    stdin.push('ent-1' + '\n');
    expect(await second).toBe('ent-1');
    expect(refs).toEqual(['ref', 'unref', 'ref', 'unref']);
    resetPromptReader();
  });
  it('gives an empty answer, not a hang, when piped input runs out', async () => {
    const { Readable } = await import('stream');
    resetPromptReader();
    swap('stdin', Object.assign(Readable.from(['only-one-line\n']), { isTTY: false }));
    swap('stdout', { isTTY: false, write: () => undefined });
    swap('stderr', { isTTY: false, write: () => undefined });

    expect(await prompt('First: ', true)).toBe('only-one-line');
    expect(await prompt('Second: ', true)).toBe('');
    resetPromptReader();
  });
});
