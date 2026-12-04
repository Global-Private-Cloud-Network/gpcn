// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The export commands of `gpcn audit-log`: create, list and get a bulk
// export, wait for it, and download and verify its files.

import { Command } from 'commander';
import { readFileSync, readdirSync, mkdirSync, existsSync, statSync, createWriteStream, rmSync, renameSync } from 'fs';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import { createHash } from 'crypto';
import path from 'path';
import { get, post, ApiError } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printKeyValue,
  printOutput,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printWriteResult,
} from '../lib/output.js';
import { resolveUserId } from '../lib/resolveIdentity.js';
import { pollUntil } from '../lib/poll.js';
import { CliError, fail } from '../lib/exit.js';
import { toIsoDatetime } from '../lib/when.js';
import { parseTimeoutSeconds, outputOption } from '../lib/options.js';
import type { AuditExportCreated, AuditExportJob } from '../api/contract.js';

/**
 * Downloads one export file. Presigned, so the API key must not be sent — and
 * bounded, so a stalled transfer fails instead of hanging the command.
 */
export async function downloadFile(url: string, destPath: string, timeoutMs = 10 * 60 * 1000): Promise<number> {
  const partialPath = `${destPath}.partial`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    // The URL is the server's, not the caller's, and the file is an audit
    // record. It is fetched without the API key, and only over https.
    if (!url.startsWith('https://')) {
      throw new CliError(`Refusing to download ${path.basename(destPath)} over ${url.split(':')[0]}; https only.`);
    }
    // `redirect: 'error'`, the same choice the API client makes and for the
    // same reason. The https check above tests the URL it was handed, once, so
    // under the default `follow` a 302 to an http location downgrades the
    // transfer and nothing checks again. That reaches the integrity claim too:
    // the digests live in checksums.txt, which arrives over the same hop, so a
    // bundle rewritten consistently still reports as verified. A presigned URL
    // is final and has no honest reason to redirect.
    const response = await fetch(url, { signal: controller.signal, redirect: 'error' });
    if (!response.ok || response.body === null) {
      throw new ApiError(response.status, `Download failed: HTTP ${response.status} for ${path.basename(destPath)}`);
    }
    // Streamed to disk. Buffering the whole body first holds an export in
    // memory in full before a byte is written, and an export can be as large
    // as a year of events.
    let size = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        callback(null, chunk);
      },
    });
    // The DOM and Node stream types disagree on the reader's signature, and
    // neither describes what undici hands back better than the other.
    // Written beside the destination and moved onto it only once the whole
    // body has landed. Written straight to the destination, a transfer that
    // breaks part way through leaves a complete-looking file, and removing
    // that file on failure destroys whatever was already at the path — so a
    // 403 on an expired link, or a dropped connection, takes away the export
    // an earlier run saved there. Here the destination is untouched until
    // there is a whole file to put on it.
    await pipeline(
      Readable.fromWeb(response.body as unknown as WebReadableStream),
      counted,
      createWriteStream(partialPath),
    );
    renameSync(partialPath, destPath);
    return size;
  } catch (err) {
    // Only the half-written file, never the destination. An export exists to
    // be evidence, and a later step reading the directory cannot tell a
    // truncated file from a whole one.
    try {
      rmSync(partialPath, { force: true });
    } catch {
      // Best effort. The transfer already failed, and a removal that also
      // fails must not replace the error the caller needs to see.
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- assigned in the timer callback, which control-flow narrowing cannot see
    if (timedOut) {
      throw new ApiError(408, `Download timed out after ${timeoutMs / 1000}s: ${path.basename(destPath)}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads an export's files and returns where each one landed.
 *
 * `quiet` suppresses the per-file line, which goes to stdout and would
 * otherwise sit inside a JSON document. The paths are returned either way, so
 * a quiet caller can put them in that document instead of losing them.
 */
async function saveExportFiles(job: AuditExportJob, outDir: string, quiet = false): Promise<string[]> {
  const files = job.files ?? [];
  if (files.length === 0) {
    printWarn('The export reports no files.');
    return [];
  }

  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  if (!statSync(outDir).isDirectory()) {
    printError(`--out must be a directory: ${outDir}`);
    fail();
  }

  // Staged first, then moved into place together. With each file downloaded
  // onto its final name, a failure part way through leaves the new copies of
  // the files that have arrived beside the old copies of the ones that have
  // not. The directory then looks like a complete export and is two exports
  // mixed, which for evidence is worse than an obvious failure.
  const staged: { from: string; to: string; name: string; size: number }[] = [];
  const discard = (entries: { from: string }[]) => {
    for (const { from } of entries) {
      try {
        rmSync(from, { force: true });
      } catch {
        // Best effort. Whatever went wrong is what the caller needs to see,
        // and a removal that also fails must not replace it.
      }
    }
  };
  try {
    for (const file of files) {
      if (!file.url || !file.name) continue;
      // basename only: the name comes from the server, and a path in it would
      // otherwise write outside the directory the caller chose.
      const dest = path.join(outDir, path.basename(file.name));
      const stagedPath = `${dest}.staged`;
      const size = await downloadFile(file.url, stagedPath);
      staged.push({ from: stagedPath, to: dest, name: path.basename(file.name), size });
    }
  } catch (err) {
    discard(staged);
    throw err;
  }

  // Verified while the old bundle is still in place. Checked after the
  // rename, a transfer that arrives complete and wrong — a 200 carrying
  // truncated or corrupted bytes — has already replaced the copy it is
  // about to be judged against, so the command fails and destroys the good
  // evidence on its way out. Checked here, a mismatch costs the download and
  // nothing else.
  try {
    verifyChecksums(
      staged.map(({ from, name }) => ({ path: from, name })),
      quiet,
    );
  } catch (err) {
    discard(staged);
    throw err;
  }

  const written: string[] = [];
  try {
    for (const { from, to, size } of staged) {
      renameSync(from, to);
      written.push(to);
      if (!quiet) printSuccess(`${to} (${size} bytes)`);
    }
  } catch (err) {
    // Nothing can put this back: the files already renamed have overwritten
    // the copies they replaced. Say which ones, because a directory holding
    // two exports and no record of the split is the outcome the staging
    // exists to avoid, and clear the staged files that never made it.
    discard(staged.filter(({ to }) => !written.includes(to)));
    const replaced = written.map((file) => path.basename(file));
    // Only two exports if one of them actually landed. A first rename that
    // fails has replaced nothing, and telling the caller their evidence is
    // mixed when it is intact sends them to check a directory that is fine.
    printError(
      replaced.length > 0
        ? `Only part of the export was written: ${replaced.join(', ')} replaced. ` +
            `${outDir} now holds files from two exports.`
        : `The export was not written. Nothing was replaced, so the files already in ${outDir} are unchanged.`,
    );
    throw err;
  }

  // Files the manifest does not name are from an earlier export, and they
  // sit in the directory looking like part of this one. Named rather than
  // removed: the caller chose this directory and may keep other things in
  // it, and deleting evidence to tidy up is not this command's call.
  const kept = new Set(written.map((file) => path.basename(file)));
  const strangers = readdirSync(outDir).filter((name) => !kept.has(name) && !name.endsWith('.staged'));
  // Said whatever the format is. `quiet` silences the per-file progress
  // lines because those go to stdout and would sit inside the document,
  // but this goes to stderr and is not progress: a caller reading JSON is
  // exactly the one who will not look in the directory, and leftover files
  // beside an audit export are what the warning exists for.
  if (strangers.length > 0) {
    printWarn(`Not part of this export, left in place: ${strangers.join(', ')}`);
  }
  return written;
}

/**
 * Checks the downloaded files against the bundle's own `checksums.txt`.
 *
 * An audit export exists to be evidence, and evidence nobody checked is just a
 * file. The bundle ships the digests, so verifying them costs one pass over
 * bytes already on disk — and a truncated download is otherwise a plausible
 * complete-looking file.
 */
export function verifyChecksums(written: { path: string; name: string }[], quiet = false): void {
  const manifest = written.find((f) => f.name === 'checksums.txt');
  if (!manifest) return;

  const expected = new Map<string, string>();
  for (const line of readFileSync(manifest.path, 'utf8').split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (match) expected.set(match[2], match[1].toLowerCase());
  }
  if (expected.size === 0) return;

  const mismatched: string[] = [];
  let checked = 0;
  for (const file of written) {
    const digest = expected.get(file.name);
    if (digest === undefined) continue;
    const actual = createHash('sha256').update(readFileSync(file.path)).digest('hex');
    checked += 1;
    if (actual !== digest) mismatched.push(file.name);
  }

  if (mismatched.length > 0) {
    printError(`Checksum mismatch: ${mismatched.join(', ')}. The download is not a faithful copy.`);
    fail();
  }
  // Suppressed under a machine-readable format, like every other success line
  // on this path. On stdout unconditionally, it puts a sentence at the start
  // of the document a script parses. A mismatch still speaks, on stderr, because
  // that is a failure rather than progress.
  if (!quiet) printSuccess(`Verified ${checked} file(s) against checksums.txt.`);
}

export function registerAuditLogExport(group: Command): void {
  const exports = group.command('export').description('Bulk audit-log exports');

  exports
    .command('create')
    .description('Request an export of a date range')
    .requiredOption('--start <when>', 'Window start: ISO-8601, or YYYY-MM-DD for midnight UTC')
    .requiredOption('--end <when>', 'Window end: ISO-8601, or YYYY-MM-DD for midnight UTC')
    .option('--format <fmt>', 'jsonl_bundle or pdf_summary', 'jsonl_bundle')
    // The filters below apply to pdf_summary only. A jsonl_bundle is verified
    // against signed daily manifests, so it has to contain every row in the
    // window; the API rejects a filtered one.
    .option('--category <name>', 'Restrict to one category (pdf_summary only)')
    .option('--action <action>', 'Restrict to one action (pdf_summary only)')
    .option('--outcome <outcome>', 'success, failure or denied (pdf_summary only)')
    .option('--actor <user>', 'User ID or email address (pdf_summary only)')
    .option('--target-type <type>', 'Resource type (pdf_summary only)')
    .option('--target-id <id>', 'Resource ID (pdf_summary only)')
    .option('--wait', 'Wait for the export to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .option('--out <dir>', 'Download the files here once complete (implies --wait)')
    .option('--show-urls', 'Include the presigned download URLs in the output')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        if (opts.format !== 'jsonl_bundle' && opts.format !== 'pdf_summary') {
          printError(`Unknown format '${opts.format}'. Use: jsonl_bundle, pdf_summary`);
          fail();
        }

        const filters: Record<string, unknown> = {};
        if (opts.category) filters.category = opts.category;
        if (opts.action) filters.action = opts.action;
        if (opts.outcome) filters.outcome = opts.outcome;
        if (opts.actor) filters.actorUserId = await resolveUserId(opts.actor);
        if (opts.targetType) filters.targetType = opts.targetType;
        if (opts.targetId) filters.targetId = opts.targetId;

        const body: Record<string, unknown> = {
          windowStart: toIsoDatetime(opts.start),
          windowEnd: toIsoDatetime(opts.end),
          format: opts.format,
        };
        if (Object.keys(filters).length > 0) body.filters = filters;

        // Create answers with `jobId`; every later read of the same record
        // calls it `id`.
        const res = await post<AuditExportCreated>('audit-logs/exports', body);
        const exportId = res.data?.jobId;
        if (!exportId) {
          printError('The API did not return an export job.');
          fail();
        }
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`Export requested: ${exportId}`);

        if (opts.out === undefined && opts.wait !== true) {
          // Nothing has been waited for, so the export id is all there is to
          // give: the record itself is not ready to report.
          printWriteResult(fmt, { exportId }, () => printInfo(`Check it with: gpcn audit-log export get ${exportId}`));
          return;
        }

        const finished = await waitForExport(exportId, opts.timeout);
        if (!quiet) printExport(finished);
        const saved = opts.out !== undefined ? await saveExportFiles(finished, opts.out, quiet) : undefined;
        // The downloaded paths are the point of --out, so they go in the
        // document rather than being printed beside it. The presigned URLs are
        // redacted exactly as `export get` redacts them: they are bearer
        // credentials for the whole export, and unredacted this path emits
        // them whole into pipes and CI logs.
        if (quiet) {
          const doc = opts.showUrls === true ? finished : redactUrls(finished);
          printOutput(fmt, saved ? { ...doc, savedFiles: saved } : doc, [], []);
        }
      } catch (err) {
        handleError(err);
      }
    });

  exports
    .command('list')
    .description('List the bulk export jobs this tenant has requested, with the state of each')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<AuditExportJob[]>('audit-logs/exports');
        const jobs = Array.isArray(res.data) ? res.data : [];
        printOutput(
          opts.output as OutputFormat,
          res.data,
          ['ID', 'Status', 'Format', 'Window', 'Rows', 'Created'],
          jobs.map((j) => [
            j.id ?? '—',
            j.status ?? '—',
            j.format ?? '—',
            `${j.windowStart ?? '—'} → ${j.windowEnd ?? '—'}`,
            j.rowCount ?? '—',
            j.createdAt ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  exports
    .command('get <export-id>')
    .description('Show an export job, and optionally download it')
    .option('--out <dir>', 'Download the files here')
    .option('--show-urls', 'Include the presigned download URLs in the output')
    .addOption(outputOption())
    .action(async (exportId, opts) => {
      try {
        const res = await get<AuditExportJob>(`audit-logs/exports/${exportId}`);
        const job = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        if (fmt !== 'table') {
          printOutput(fmt, opts.showUrls === true ? job : redactUrls(job), [], []);
          return;
        }

        printExport(job);
        if (opts.out !== undefined) {
          if (job.status !== 'completed') {
            printError(`Nothing to download: the export is ${job.status ?? 'in an unknown state'}.`);
            fail();
          }
          await saveExportFiles(job, opts.out);
        }
      } catch (err) {
        handleError(err);
      }
    });
}

/**
 * Replaces the presigned download URLs with a placeholder.
 *
 * Each one grants read access to the tenant's exported audit data for as long
 * as it is valid, so it behaves like a credential and does not belong in
 * piped output or a CI log by default. `--out` downloads the files; `--show-urls`
 * asks for them deliberately.
 */
export function redactUrls(job: AuditExportJob): AuditExportJob {
  if (!job.files) return job;
  return {
    ...job,
    files: job.files.map((f) => ({ ...f, url: f.url ? '<presigned url — pass --show-urls>' : f.url })),
  };
}

function printExport(job: AuditExportJob): void {
  printKeyValue({
    ID: job.id ?? '—',
    Status: job.status ?? '—',
    Format: job.format ?? '—',
    Window: `${job.windowStart ?? '—'} → ${job.windowEnd ?? '—'}`,
    Rows: job.rowCount ?? '—',
    Files: job.files?.length ?? 0,
    Created: job.createdAt ?? '—',
    Completed: job.completedAt ?? '—',
    Error: job.error ?? '—',
  });
}

/**
 * Polls an export until it completes or fails.
 *
 * Export jobs are not resource jobs — they carry their own status and are not
 * visible to `gpcn job`, so this cannot reuse waitForJob.
 */
async function waitForExport(exportId: string, timeoutSeconds: number): Promise<AuditExportJob> {
  const job = await pollUntil(
    async () => (await get<AuditExportJob>(`audit-logs/exports/${exportId}`)).data ?? {},
    (j) => j.status === 'completed' || j.status === 'failed',
    { intervalMs: 5000, deadline: Date.now() + timeoutSeconds * 1000 },
  );
  if (job === undefined) {
    throw new CliError(`Export ${exportId} did not finish within ${timeoutSeconds}s.`);
  }
  if (job.status === 'failed') {
    throw new CliError(`Export failed: ${job.error ?? 'no reason given'}`);
  }
  return job;
}
