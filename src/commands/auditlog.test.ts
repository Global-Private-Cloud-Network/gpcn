// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'fs';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';

vi.mock('../api/client.js', () => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  // Mirrors the real signature: (status, message). A bare Error subclass here
  // turns the status code into the message and hides a passing fix.
  ApiError: class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { verifyChecksums, redactUrls, downloadFile } = await import('./auditlogexport.js');
const { registerAuditLog } = await import('./auditlog.js');
const client = await import('../api/client.js');
const { Command } = await import('commander');

/** Runs one audit-log command against the mocked client. */
async function runCommand(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerAuditLog(program);
  await program.parseAsync(['node', 'gpcn', 'audit-log', ...argv]);
}

let dir: string;

/** Writes a file and returns its path plus the digest the bundle would carry. */
function writeFile(name: string, contents: string): { file: string; digest: string } {
  const file = path.join(dir, name);
  writeFileSync(file, contents);
  return { file, digest: createHash('sha256').update(contents).digest('hex') };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gpcn-audit-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = 0;
});

/**
 * Each file paired with the name the manifest calls it by.
 *
 * The two are the same here and deliberately not the same in the export,
 * where a file is verified while it is still staged under `<name>.staged`,
 * before anything it would replace has been touched.
 */
const named = (files: string[]) => files.map((file) => ({ path: file, name: path.basename(file) }));

const NEWLINE = '\n';

describe('verifyChecksums', () => {
  it('accepts a faithful download', () => {
    const events = writeFile('events.jsonl', '{"action":"vm.create.succeeded"}\n');
    const manifest = writeFile('checksums.txt', `${events.digest}  events.jsonl\n`);
    expect(() => {
      verifyChecksums(named([events.file, manifest.file]));
    }).not.toThrow();
  });

  it('fails a truncated download rather than reporting success', () => {
    // A half-written export is a plausible-looking file. An audit bundle exists
    // to be evidence, so a silent partial copy is the failure that matters.
    const events = writeFile('events.jsonl', '{"action":"vm.create.succeeded"}\n');
    const manifest = writeFile('checksums.txt', `${events.digest}  events.jsonl\n`);
    writeFileSync(events.file, '{"action":"vm.crea');

    expect(() => {
      verifyChecksums(named([events.file, manifest.file]));
    }).toThrow();
  });

  it('reads the binary-marked form sha256sum writes', () => {
    // `sha256sum` marks binary reads with a leading asterisk on the filename.
    const events = writeFile('events.jsonl', 'line\n');
    const manifest = writeFile('checksums.txt', `${events.digest} *events.jsonl\n`);
    expect(() => {
      verifyChecksums(named([events.file, manifest.file]));
    }).not.toThrow();
  });

  it('says nothing on stdout when the caller asked for a document', () => {
    // On stdout, the success line puts a sentence in front of the document
    // `export download --output json` writes, and nothing downstream can
    // parse it.
    const events = writeFile('events.jsonl', 'line\n');
    const manifest = writeFile('checksums.txt', `${events.digest}  events.jsonl\n`);
    const said: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    try {
      verifyChecksums(named([events.file, manifest.file]), true);
    } finally {
      spy.mockRestore();
    }
    expect(said).toEqual([]);
  });

  it('still speaks when the output is a table', () => {
    // The other half: silencing it always would remove the only confirmation
    // an interactive caller gets that the bundle was checked at all.
    const events = writeFile('events.jsonl', 'line\n');
    const manifest = writeFile('checksums.txt', `${events.digest}  events.jsonl\n`);
    const said: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    try {
      verifyChecksums(named([events.file, manifest.file]));
    } finally {
      spy.mockRestore();
    }
    expect(said.join('\n')).toMatch(/Verified 1 file/);
  });

  it('does nothing when the bundle carries no checksum file', () => {
    const events = writeFile('events.jsonl', 'line\n');
    expect(() => {
      verifyChecksums(named([events.file]));
    }).not.toThrow();
  });
});

describe('redactUrls', () => {
  it('keeps presigned download URLs out of piped output', () => {
    // Each URL grants read access to the tenant's exported audit data for as
    // long as it is valid, so it behaves like a credential.
    const redacted = redactUrls({
      id: 'e1',
      files: [{ name: 'events.jsonl', url: 'https://store.test/events.jsonl?X-Amz-Signature=abc' }],
    });
    expect(redacted.files?.[0].url).not.toContain('X-Amz-Signature');
    expect(redacted.files?.[0].name).toBe('events.jsonl');
  });

  it('leaves a job with no files alone', () => {
    expect(redactUrls({ id: 'e1', status: 'running' })).toEqual({ id: 'e1', status: 'running' });
  });
});

describe('download stall protection', () => {
  it('times out an export download that never completes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        (_url: string, init: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new Error('This operation was aborted'));
            });
          }),
      ),
    );

    await expect(downloadFile('https://store.test/events.jsonl', path.join(dir, 'events.jsonl'), 25)).rejects.toThrow(
      /timed out/i,
    );
  });
});

describe('presigned URLs in the export create document', () => {
  const SIGNED = 'https://store.test/events.jsonl?X-Amz-Signature=deadbeef';

  /** The create POST, then the polls `--wait` makes, ending completed with a signed URL. */
  function mockExport() {
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      // A manifest as well as the data file. Listed alone, the data file
      // makes verifyChecksums return before it can print, so the quiet
      // argument at that call site is unreachable from a command-level test.
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [
          { name: 'events.jsonl', url: SIGNED },
          { name: 'checksums.txt', url: 'https://store.test/checksums.txt?X-Amz-Signature=deadbeef' },
        ],
      },
    });
  }

  it('does not print them from the create command', async () => {
    // The wiring, not the helper. `export get` and `export create --output
    // json` each have to call it, and a test of redactUrls alone passes
    // whether or not `export create` does.
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
    mockExport();
    try {
      await runCommand([
        'export',
        'create',
        '--start',
        '2026-09-01',
        '--end',
        '2026-09-30',
        '--wait',
        '--output',
        'json',
      ]);
    } finally {
      spy.mockRestore();
    }
    const out = logged.join('\n');
    expect(out).not.toContain('X-Amz-Signature');
    expect(out).not.toContain('deadbeef');
    const doc = JSON.parse(out);
    expect(doc.files[0].name).toBe('events.jsonl');
    expect(doc.files[0].url).toContain('--show-urls');
  });

  it('names a leftover file from an earlier export, whatever the format', async () => {
    // A file the new export does not list sits in the directory looking like
    // part of it. It is left alone deliberately — the caller chose the
    // directory — but it has to be named, whatever the output format. A
    // caller reading JSON is precisely the one who
    // will not be looking in the directory.
    const warned: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [{ name: 'events.jsonl', url: 'https://store.test/events.jsonl' }],
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('new events'));
              controller.close();
            },
          }),
        }),
      ),
    );

    // Left over from an export with more files in it.
    writeFileSync(path.join(dir, 'old-part-2.jsonl'), 'earlier');

    try {
      await runCommand([
        'export',
        'create',
        '--start',
        '2026-09-01',
        '--end',
        '2026-09-30',
        '--wait',
        '--out',
        dir,
        '--output',
        'json',
      ]);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }

    expect(warned.join(NEWLINE)).toMatch(/old-part-2/);
    // And it is still there.
    expect(readFileSync(path.join(dir, 'old-part-2.jsonl'), 'utf8')).toBe('earlier');
  });

  it('does not claim two exports when the first rename is the one that fails', async () => {
    // Nothing was replaced, so the directory holds exactly what it held
    // before. Saying it is mixed sends the caller to check evidence that is
    // intact, on the word of the command that was supposed to protect it.
    const said: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [{ name: 'only.jsonl', url: 'https://store.test/only.jsonl' }],
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('new'));
              controller.close();
            },
          }),
        }),
      ),
    );

    // The only rename fails: its destination is an occupied directory.
    mkdirSync(path.join(dir, 'only.jsonl'));
    writeFileSync(path.join(dir, 'only.jsonl', 'occupied'), 'x');

    try {
      await expect(
        runCommand(['export', 'create', '--start', '2026-09-01', '--end', '2026-09-30', '--wait', '--out', dir]),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      err.mockRestore();
      vi.unstubAllGlobals();
    }

    expect(said.join(NEWLINE)).not.toMatch(/two exports/);
    expect(said.join(NEWLINE)).toMatch(/unchanged/);
    // And no stray quote in the sentence either way.
    expect(said.join(NEWLINE)).not.toMatch(/written'':/);
    expect(existsSync(path.join(dir, 'only.jsonl.staged'))).toBe(false);
  });

  it('says which files it replaced when a rename fails part way through', async () => {
    // Renaming is where the staging finally commits, and it is not one
    // operation. If the second rename fails the first has already replaced
    // what it overwrote, and nothing can put that back — so the directory
    // holds two exports and the only thing left to do is say so, and clear
    // the staged files that never made it.
    const said: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [
          { name: 'events.jsonl', url: 'https://store.test/events.jsonl' },
          { name: 'second.jsonl', url: 'https://store.test/second.jsonl' },
        ],
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('new'));
              controller.close();
            },
          }),
        }),
      ),
    );

    // The second rename fails for a real reason rather than a mocked one:
    // its destination is a directory with something in it, which no rename
    // can replace. No checksums.txt is in the bundle, so verification passes
    // over it and the rename loop is reached.
    mkdirSync(path.join(dir, 'second.jsonl'));
    writeFileSync(path.join(dir, 'second.jsonl', 'occupied'), 'x');

    try {
      await expect(
        runCommand(['export', 'create', '--start', '2026-09-01', '--end', '2026-09-30', '--wait', '--out', dir]),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      err.mockRestore();
      vi.unstubAllGlobals();
    }

    // It named the file it did replace, rather than leaving the split to be
    // discovered later.
    expect(said.join(NEWLINE)).toMatch(/events\.jsonl/);
    expect(said.join(NEWLINE)).toMatch(/two exports/);
    // And the staged copy that never landed is gone.
    expect(existsSync(path.join(dir, 'second.jsonl.staged'))).toBe(false);
  });

  it('keeps the earlier bundle when a re-download arrives complete and wrong', async () => {
    // Staging covers a failed transfer. A transfer that succeeds and carries
    // the wrong bytes needs the checksums read before the rename: read after
    // it, the command detects the corruption, fails, and has already
    // overwritten the copy it detected it against. For evidence
    // that is the one outcome worse than a download that errors.
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [
          { name: 'events.jsonl', url: 'https://store.test/events.jsonl' },
          { name: 'checksums.txt', url: 'https://store.test/checksums.txt' },
        ],
      },
    });

    const first = path.join(dir, 'events.jsonl');
    const second = path.join(dir, 'checksums.txt');
    writeFileSync(first, 'earlier events');
    writeFileSync(second, 'earlier manifest');

    // Both transfers succeed. The manifest names a digest the events file
    // does not have, which is what a truncated or corrupted 200 looks like.
    const served: Record<string, string> = {
      events: 'corrupted',
      checksums: `${'0'.repeat(64)}  events.jsonl${NEWLINE}`,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(url.includes('checksums') ? served.checksums : served.events),
              );
              controller.close();
            },
          }),
        }),
      ),
    );

    try {
      await expect(
        runCommand(['export', 'create', '--start', '2026-09-01', '--end', '2026-09-30', '--wait', '--out', dir]),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }

    // The mismatch cost the download and nothing else.
    expect(readFileSync(first, 'utf8')).toBe('earlier events');
    expect(readFileSync(second, 'utf8')).toBe('earlier manifest');
    expect(existsSync(`${first}.staged`)).toBe(false);
    expect(existsSync(`${second}.staged`)).toBe(false);
    expect(logged.join(NEWLINE)).not.toMatch(/events\.jsonl/);
  });

  it('leaves a whole earlier bundle alone when one file of a re-download fails', async () => {
    // With each file downloaded onto its final name, a failure part way
    // through leaves new copies beside old ones. The directory then reads as a
    // complete export and is two exports mixed, which for evidence is worse
    // than an obvious failure.
    const logged: string[] = [];
    // Recorded, not discarded. A spy that drops what it is given would let
    // the assertion that nothing was reported as written pass whatever the
    // command said.
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(client.post).mockResolvedValue({ success: true, data: { jobId: 'exp-1' } });
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: {
        id: 'exp-1',
        status: 'completed',
        files: [
          { name: 'events.jsonl', url: 'https://store.test/events.jsonl' },
          { name: 'checksums.txt', url: 'https://store.test/checksums.txt' },
        ],
      },
    });

    // An earlier, complete bundle already in the directory.
    const first = path.join(dir, 'events.jsonl');
    const second = path.join(dir, 'checksums.txt');
    writeFileSync(first, 'earlier events');
    writeFileSync(second, 'earlier manifest');

    // The first file downloads, the second is refused.
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.includes('checksums')
          ? Promise.resolve({ ok: false, status: 403, body: null })
          : Promise.resolve({
              ok: true,
              status: 200,
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('new events'));
                  controller.close();
                },
              }),
            }),
      ),
    );

    try {
      await expect(
        runCommand(['export', 'create', '--start', '2026-09-01', '--end', '2026-09-30', '--wait', '--out', dir]),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
      warn.mockRestore();
      vi.unstubAllGlobals();
    }

    // Neither file was replaced, and nothing staged was left behind.
    expect(readFileSync(first, 'utf8')).toBe('earlier events');
    expect(readFileSync(second, 'utf8')).toBe('earlier manifest');
    expect(existsSync(`${first}.staged`)).toBe(false);
    expect(existsSync(`${second}.staged`)).toBe(false);
    // And nothing was announced as written, because nothing was.
    expect(logged.join(NEWLINE)).not.toMatch(/events\.jsonl/);
  });
  it('writes one document and no prose when a download is asked for as JSON', async () => {
    // The helper takes `quiet` and is pinned for it. This pins the call site
    // that passes it: dropped there, the rest of the suite stays green while
    // `export create --out <dir> --output json` prints a line per file and a
    // verification line in front of the document.
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
    mockExport();
    // One file, fetched over a stubbed transport, with a manifest that
    // matches so verification takes its reporting path rather than failing.
    const body = 'line' + '\n';
    const digest = createHash('sha256').update(body).digest('hex');
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve({
          ok: true,
          status: 200,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              const text = url.includes('checksums') ? digest + '  events.jsonl' + '\n' : body;
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          }),
        }),
      ),
    );
    try {
      await runCommand([
        'export',
        'create',
        '--start',
        '2026-09-01',
        '--end',
        '2026-09-30',
        '--wait',
        '--out',
        dir,
        '--output',
        'json',
      ]);
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }

    expect(logged).toHaveLength(1);
    expect(() => JSON.parse(logged[0])).not.toThrow();
  });
  it('prints them when the caller asks for them', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(' '));
    });
    mockExport();
    try {
      await runCommand([
        'export',
        'create',
        '--start',
        '2026-09-01',
        '--end',
        '2026-09-30',
        '--wait',
        '--show-urls',
        '--output',
        'json',
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(logged.join('\n')).toContain('X-Amz-Signature');
  });

  it('redacts them the way export get does', () => {
    // `export get --output json` redacted these from the start; `export create
    // --output json`, added later, emitted the record whole. A presigned URL is
    // a bearer credential for the entire export, and the create path is the one
    // a script is most likely to pipe somewhere.
    const job = {
      id: 'e1',
      status: 'completed' as const,
      files: [{ name: 'events.jsonl', url: 'https://store.test/events.jsonl?X-Amz-Signature=deadbeef' }],
    };
    const redacted = redactUrls(job);
    expect(JSON.stringify(redacted)).not.toContain('X-Amz-Signature');
    expect(redacted.files?.[0].name).toBe('events.jsonl');
    // The original is not mutated: the caller still has the real URL to fetch.
    expect(job.files[0].url).toContain('X-Amz-Signature');
  });

  it('rides out a dropped connection while waiting for the export', async () => {
    // A blip in the middle of a wait is not the export failing: the wait
    // retries a transient poll answer and goes on to read the finished export.
    mockExport();
    vi.mocked(client.get).mockRejectedValueOnce(new client.ApiError(0, 'Network error: connection reset'));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const done = runCommand(['export', 'create', '--start', '2026-09-01', '--end', '2026-09-30', '--wait']);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
    } finally {
      vi.useRealTimers();
    }
    expect(vi.mocked(client.get)).toHaveBeenCalledTimes(2);
    expect(process.exitCode).not.toBe(1);
  });
});

describe('download transport', () => {
  it('refuses a presigned URL that is not https, before fetching it', async () => {
    // The URL is the server's, and the file is an audit record. It goes out
    // without the API key, so the only protection it has is the transport.
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(downloadFile('http://store.test/events.jsonl', path.join(dir, 'events.jsonl'))).rejects.toThrow(
      'Refusing to download events.jsonl over http; https only.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('streams the body to disk and reports the size it wrote', async () => {
    // Buffering the whole body first holds a year of events in memory before
    // a byte reaches the disk. The body is read as a stream in chunks, and the
    // size is what arrived, counted on the way through.
    // The control is inverted deliberately. Enqueuing every chunk up front
    // asserts only the resulting file and the byte count, and a fully
    // buffering implementation produces both — so a test built that way passes
    // against the buffering it is meant to catch. Here the body withholds
    // everything after the first chunk until that chunk is on disk, so an
    // implementation that collects the whole body before writing never
    // receives the rest.
    const chunks = ['first line\n', 'second line\n', 'third line\n'];
    const dest = path.join(dir, 'streamed.jsonl');
    // The bytes land beside the destination and are moved onto it at the end,
    // so what proves streaming is the partial file growing.
    const partial = `${dest}.partial`;
    const onDisk = () => (existsSync(partial) ? statSync(partial).size : 0);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 0) {
          controller.enqueue(new TextEncoder().encode(chunks[0]));
          sent = 1;
          return;
        }
        // Generous on purpose. What this waits for is a first chunk reaching
        // the disk, and a loaded CI box can take a while over it — so a tight
        // budget here accuses a correct implementation of buffering. A
        // buffering one never writes at all, so it fails whatever the number.
        const deadline = Date.now() + 30_000;
        while (onDisk() === 0) {
          if (Date.now() > deadline) {
            controller.error(new Error('the body was buffered: nothing reached the disk before it ended'));
            return;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        if (sent < chunks.length) {
          controller.enqueue(new TextEncoder().encode(chunks[sent]));
          sent += 1;
          return;
        }
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 200 })));
    const size = await downloadFile('https://store.test/streamed.jsonl', dest);
    const written = readFileSync(dest, 'utf8');
    expect(written).toBe(chunks.join(''));
    expect(size).toBe(Buffer.byteLength(written));
  });

  it('asks fetch to refuse redirects rather than follow them', async () => {
    // The https check runs once, on the URL it was handed. Under fetch's
    // default `follow`, a 302 from the presigned host to an http location
    // downgrades the transfer and nothing checks the new one. It reaches the
    // integrity claim too: checksums.txt arrives over the same hop, so a
    // bundle rewritten consistently still reports as verified.
    //
    // Asserted on the option rather than against a live redirect on purpose.
    // downloadFile refuses a non-https URL before fetching, so a plain-http
    // loopback server never gets as far as redirecting, and an https loopback
    // would need a self-signed certificate whose TLS failure would reject for
    // the wrong reason and pass this test while proving nothing.
    const fetchMock = vi.fn().mockResolvedValue(new Response('x', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await downloadFile('https://store.test/events.jsonl', path.join(dir, 'events.jsonl'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });

  it('writes nothing when the transfer is refused before it starts', async () => {
    // fetch rejects before the destination is ever opened. What this pins is
    // that the refusal reaches the caller as fetch raised it, not replaced by
    // the cleanup, and that neither the destination nor the partial file is
    // left behind. The case below covers the guarantee for a transfer that
    // breaks part way through.
    const dest = path.join(dir, 'redirected.jsonl');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed: unexpected redirect')));
    await expect(downloadFile('https://store.test/redirected.jsonl', dest)).rejects.toThrow(
      'fetch failed: unexpected redirect',
    );
    expect(existsSync(`${dest}.partial`)).toBe(false);
    expect(existsSync(dest)).toBe(false);
  });

  it('leaves an earlier export alone when the transfer is refused', async () => {
    // Re-running a download into the directory an earlier run filled. An
    // expired link answers 403, and removing the destination on failure takes
    // away the evidence file already saved there. Nothing touches the
    // destination until there is a whole file to put on it.
    const dest = path.join(dir, 'events.jsonl');
    writeFileSync(dest, 'an earlier, complete export');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, body: null }));

    await expect(downloadFile('https://store.test/events.jsonl', dest)).rejects.toThrow();

    expect(existsSync(dest)).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('an earlier, complete export');
  });

  it('leaves an earlier export alone when the transfer breaks mid-stream', async () => {
    // The same guarantee on the other failure shape: a connection that drops
    // after some bytes have arrived must not replace a good file with a
    // truncated one, or with nothing.
    const dest = path.join(dir, 'events2.jsonl');
    writeFileSync(dest, 'an earlier, complete export');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('the first half'));
        controller.error(new Error('connection reset'));
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, body }));

    await expect(downloadFile('https://store.test/events2.jsonl', dest)).rejects.toThrow();

    expect(readFileSync(dest, 'utf8')).toBe('an earlier, complete export');
    expect(existsSync(`${dest}.partial`)).toBe(false);
  });
  it('leaves no partial file when the transfer breaks part way through', async () => {
    // The guarantee the case above claims and cannot test. An export exists
    // to be evidence, and a truncated file is a complete-looking one: a later
    // step reading the directory cannot tell them apart, and the digest that
    // would have caught it lives in a manifest the same broken transfer may
    // never have fetched.
    const dest = path.join(dir, 'truncated.jsonl');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('the first half'));
        controller.error(new Error('connection reset'));
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, body }));

    await expect(downloadFile('https://store.test/truncated.jsonl', dest)).rejects.toThrow();

    expect(existsSync(dest)).toBe(false);
  });
});

describe('audit-log events --all', () => {
  it('says only your own events are shown, as a single page does', async () => {
    vi.mocked(client.get).mockResolvedValue({
      success: true,
      data: [{ id: 'event-1', occurredAt: '2026-12-01T00:00:00Z', event: { category: 'auth', action: 'login' } }],
      meta: { total: 1, hasNextPage: false, auditScope: { tier: 'self' } },
    });
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });

    await runCommand(['events', '--all']);

    expect(warned.join('\n')).toContain('Showing only your own events');
  });
});
