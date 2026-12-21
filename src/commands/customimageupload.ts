// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// `gpcn custom-image upload`: stage a local image file through a multipart
// upload, finalize it, and optionally deploy it once staged.

import { Command } from 'commander';
import { closeSync, openSync, readSync, statSync } from 'fs';
import path from 'path';
import ora from 'ora';
import chalk from 'chalk';
import { get, post, put, del, ApiError } from '../api/client.js';
import { describeApiError, handleError } from '../lib/errors.js';
import { printOutput, printSuccess, printError, printInfo, printWarn, type OutputFormat } from '../lib/output.js';
import { runUpload, UploadedPart, DEFAULT_CONCURRENCY } from '../lib/upload.js';
import { isTransientPollError } from '../lib/jobs.js';
import { sleep } from '../lib/sleep.js';
import { CliError, fail } from '../lib/exit.js';
import { parseTimeoutSeconds, positiveInt, outputOption, collectList } from '../lib/options.js';
import type { CustomImageDetail, UploadCompleted, UploadPartUrls, UploadSession } from '../api/contract.js';
import { deployImage } from './customimagedeploy.js';
import { hardwareFields } from './customimagehardware.js';

/**
 * Extension → storage format, mirroring the API's own inference.
 *
 * A Map rather than an object literal so a miss types as `undefined`: indexing
 * a Record widens to the value type, and the unknown-extension check would then
 * be flagged as dead code and be tempting to delete.
 */
const FORMAT_BY_EXTENSION = new Map<string, 'qcow2' | 'raw' | 'iso'>([
  ['.qcow2', 'qcow2'],
  ['.raw', 'raw'],
  ['.img', 'raw'],
  ['.iso', 'iso'],
]);

/** The four bytes every QCOW2 file opens with: "QFI" and 0xFB. */
const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb]);

/**
 * Whether the file is QCOW2 by its content, whatever it is called.
 *
 * Linux cloud images are often QCOW2 files named `.img`, and the API reads
 * that extension as raw and refuses the file once all of it has arrived. Raw
 * has no signature of its own, so this is the one format worth recognizing.
 */
function isQcow2(filePath: string): boolean {
  const head = Buffer.alloc(QCOW2_MAGIC.length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  return head.equals(QCOW2_MAGIC);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/**
 * Byte-progress reporting for an upload.
 *
 * Same reasoning as the job spinner: ora emits color codes whether or not a
 * terminal is attached, so a piped or CI run gets plain start/finish lines
 * instead of a redrawn progress bar.
 */
function createUploadProgress(label: string, totalBytes: number, quiet: boolean) {
  // Same rule as the job spinner: a machine-readable run gets no progress at
  // all, because every one of these lines lands on stdout in front of the
  // document the caller is about to parse.
  if (quiet) {
    return { update: () => undefined, succeed: () => undefined, fail: () => undefined };
  }

  if (process.stdout.isTTY) {
    const spinner = ora(`${label} 0%`).start();
    return {
      update: (loaded: number) => {
        const pct = totalBytes > 0 ? Math.floor((loaded / totalBytes) * 100) : 100;
        spinner.text = `${label} ${pct}% ${chalk.dim(`(${formatBytes(loaded)} / ${formatBytes(totalBytes)})`)}`;
      },
      succeed: (text: string) => spinner.succeed(text),
      fail: (text: string) => spinner.fail(text),
    };
  }

  printInfo(`${label} ${formatBytes(totalBytes)}...`);
  return {
    update: () => undefined,
    succeed: (text: string) => {
      printSuccess(text);
    },
    fail: (text: string) => {
      printError(text);
    },
  };
}

export function registerCustomImageUpload(group: Command): void {
  group
    .command('upload <file>')
    .description('Upload a disk image or ISO and stage it for deployment')
    .option('--name <name>', 'Display name (default: the filename without its extension)')
    .option('--description <text>', 'Description')
    .option('--type <type>', 'Image type: template, iso (default: inferred from the extension)')
    .option('--os-family <family>', 'OS family: linux, windows, other', 'linux')
    .option('--firmware <mode>', 'Boot firmware: bios or uefi', 'bios')
    .option('--disk-controller <type>', 'Root disk controller of VMs from this image: virtio or sata', 'virtio')
    .option('--network-adapter <type>', 'Network card of VMs from this image: virtio or e1000', 'virtio')
    .option('--hotplug <yes|no>', 'Whether VMs from this image support network hotplug', 'yes')
    .option('--concurrency <n>', 'Parts uploaded in parallel', positiveInt('concurrency'), DEFAULT_CONCURRENCY)
    .option('--deploy <dc>', 'Deploy to a data center once staged (repeatable, or comma-separated)', collectList, [])
    .option('--wait', 'Wait for the deployment jobs started by --deploy')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 1800)
    .option('--keep-failed', 'Leave the pending image behind if the upload fails')
    .addOption(outputOption())
    .action(async (file, opts) => {
      let imageId: string | undefined;
      try {
        // Decided before anything is written, because every line below lands on
        // stdout in front of the document. Piped, the caller would get three
        // lines of prose and then the JSON, so a parse of the piped output
        // would fail on every run — and the `Custom image staged` line is
        // suppressed under this flag, so the document is all there is.
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        const filePath = path.resolve(file);
        let stat;
        try {
          stat = statSync(filePath);
        } catch {
          printError(`File not found: ${filePath}`);
          fail();
        }
        if (!stat.isFile()) {
          printError(`Not a file: ${filePath}`);
          fail();
        }
        if (stat.size === 0) {
          printError('File is empty.');
          fail();
        }

        const filename = path.basename(filePath);
        const extension = path.extname(filename).toLowerCase();
        const namedFormat = FORMAT_BY_EXTENSION.get(extension);
        if (!namedFormat) {
          printError(`Unrecognized extension '${extension || filename}'. Allowed: .qcow2, .raw, .img, .iso`);
          fail();
        }
        const format = namedFormat === 'raw' && isQcow2(filePath) ? 'qcow2' : namedFormat;

        // Inferred so `--type` is only needed to correct the inference, and
        // checked here because the API rejects the mismatch anyway — better to
        // say so before uploading gigabytes.
        const imageType: string = opts.type ?? (format === 'iso' ? 'iso' : 'template');
        if (imageType !== 'template' && imageType !== 'iso') {
          printError(`Unknown image type '${imageType}'. Use: template, iso`);
          fail();
        }
        if (imageType === 'iso' && format !== 'iso') {
          printError(`--type iso needs a .iso file; '${filename}' is ${format}.`);
          fail();
        }
        if (imageType === 'template' && format === 'iso') {
          printError(`A .iso file is installer media, so it uploads as --type iso, not template.`);
          fail();
        }

        const osFamily: string = opts.osFamily;
        if (!['linux', 'windows', 'other'].includes(osFamily)) {
          printError(`Unknown OS family '${osFamily}'. Use: linux, windows, other`);
          fail();
        }

        const name: string = opts.name ?? path.basename(filename, path.extname(filename));

        // Sent explicitly rather than relying on the API default, which is
        // UEFI. Images in the wild are more often BIOS, so an upload that says
        // nothing gets BIOS here and the flag is how you ask for UEFI.
        if (opts.firmware !== 'bios' && opts.firmware !== 'uefi') {
          printError(`Unknown firmware '${opts.firmware}'. Use: bios, uefi`);
          fail();
        }
        if (opts.hotplug !== 'yes' && opts.hotplug !== 'no') {
          printError(`--hotplug takes yes or no, not '${opts.hotplug}'.`);
          fail();
        }

        const hardware = hardwareFields(opts);

        const initBody: Record<string, unknown> = {
          name,
          imageType,
          osFamily,
          filename,
          format,
          contentLength: stat.size,
          uefi: opts.firmware === 'uefi',
          ...hardware,
        };
        if (opts.description) initBody.description = opts.description;

        const init = await post<UploadSession>('resource/custom-images', initBody);
        const session = init.data;
        if (!session?.imageId || !Array.isArray(session.parts) || session.parts.length === 0) {
          printError('The API did not return an upload session.');
          fail();
        }
        imageId = session.imageId;

        if (!quiet)
          printInfo(`Image ${session.imageId} — ${session.parts.length} part(s) of ${formatBytes(session.partSize)}`);

        const progress = createUploadProgress(`Uploading ${filename}`, stat.size, quiet);
        const controller = new AbortController();
        let loaded = 0;

        let uploaded: UploadedPart[];
        try {
          uploaded = await runUpload({
            filePath,
            fileSize: stat.size,
            partSize: session.partSize,
            parts: session.parts,
            concurrency: opts.concurrency,
            signal: controller.signal,
            refreshPartUrl: async (partNumber) => {
              const refreshed = await post<Partial<UploadPartUrls>>(
                `resource/custom-images/${session.imageId}/refresh-part-urls`,
                { partNumbers: [partNumber] },
              );
              const fresh = refreshed.data?.parts?.find((p) => p.partNumber === partNumber);
              if (!fresh) throw new CliError(`No refreshed URL for part ${partNumber}`);
              return fresh.url;
            },
            onBytes: (delta) => {
              loaded += delta;
              progress.update(loaded);
            },
          });
        } catch (err) {
          progress.fail('Upload failed.');
          throw err;
        }
        progress.succeed(`Uploaded ${formatBytes(stat.size)} in ${uploaded.length} part(s).`);

        // The API validates the assembled object (size cap, magic bytes) during
        // this call and answers 422 if it is not a disk image of the declared
        // format, so a 200 here is what actually confirms the image is staged.
        const state = await completeMultipart(session.imageId, uploaded);

        if (!quiet) printSuccess(`Custom image staged: ${session.imageId} (state: ${state})`);
        imageId = undefined;

        // Hotplug is not part of the upload body — the API records every new
        // image as hotplug-disabled — so it takes a follow-up update, and that
        // field is manage-level. A key without that permission still uploaded a
        // perfectly good image, so this reports the gap instead of failing.
        if (opts.hotplug === 'yes') {
          try {
            await put(`resource/custom-images/${session.imageId}`, { networkHotplug: true });
          } catch (err) {
            const reason = describeApiError(err);
            printWarn(`Image staged, but network hotplug could not be enabled: ${reason}`);
            if (!quiet) printInfo(`Set it later with: gpcn custom-image update ${session.imageId} --hotplug yes`);
          }
        }

        const datacenters: string[] = opts.deploy;
        let deployments: { datacenterId: string; jobId: string }[] = [];
        if (datacenters.length > 0) {
          deployments = await deployImage(session.imageId, datacenters, {
            wait: opts.wait === true,
            timeout: opts.timeout,
            quiet,
          });
        } else if (!quiet) {
          printInfo(`Deploy it with: gpcn custom-image deploy ${session.imageId} --datacenter <dc>`);
        }

        // The id goes out as a document, so a job that uploads an image and
        // then wants to deploy it need not match on "Custom image staged:
        // <uuid>" — the scraping this flag exists to remove. The command is
        // called `upload`, which is why the guard that requires --output on
        // every create does not see it.
        if (quiet) printOutput(fmt, { imageId: session.imageId, state, deployments }, [], []);
      } catch (err) {
        // A pending image holds a half-written object and blocks nothing but
        // clutters the tenant's library, so clear it unless asked not to.
        if (imageId && opts.keepFailed !== true) {
          try {
            await del(`resource/custom-images/${imageId}`);
            printInfo(`Cleaned up the pending image ${imageId}.`);
          } catch {
            printWarn(
              `Could not clean up pending image ${imageId}. Remove it with: gpcn custom-image delete ${imageId}`,
            );
          }
        }
        handleError(err);
      }
    });
}

/**
 * Finalizes the multipart upload, surviving one transient network failure.
 *
 * The bytes are already in the store by this point, so a dropped response here
 * is the most expensive possible failure: the cleanup path would delete a
 * pending image whose upload had fully succeeded. One retry is safe — the
 * endpoint guards on state — and a 409 on the retry is checked against the
 * image itself, because it is exactly what a lost success response looks like.
 */
async function completeMultipart(imageId: string, uploaded: UploadedPart[]): Promise<string> {
  const body = { parts: uploaded.map((p) => ({ partNumber: p.partNumber, etag: p.etag })) };

  try {
    const res = await post<UploadCompleted>(`resource/custom-images/${imageId}/complete-multipart`, body);
    return res.data?.state ?? 'staged';
  } catch (err) {
    if (!(err instanceof ApiError) || !isTransientPollError(err)) throw err;

    await sleep(1000);
    try {
      const res = await post<UploadCompleted>(`resource/custom-images/${imageId}/complete-multipart`, body);
      return res.data?.state ?? 'staged';
    } catch (retryErr) {
      if (retryErr instanceof ApiError && retryErr.status === 409) {
        const check = await get<CustomImageDetail>(`resource/custom-images/${imageId}`);
        if (check.data?.state === 'staged') return 'staged';
      }
      throw retryErr;
    }
  }
}
