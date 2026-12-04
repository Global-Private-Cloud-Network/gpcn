// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, patch, del, apiRequest } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import {
  printKeyValue,
  printOutput,
  printSuccess,
  printError,
  writeSecretFile,
  assertSecretDestination,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveSshKeyId } from '../lib/resolveCompute.js';
import { readSecretOption } from '../lib/secretInput.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fail } from '../lib/exit.js';
import { positiveInt, outputOption } from '../lib/options.js';

import type { SshKeyAlgorithm, SshKeyCreated, SshKeyDetail, SshKeyItem } from '../api/contract.js';

export function registerSshKey(program: Command): void {
  const sshKey = program.command('ssh-key').description('SSH key library management');

  sshKey
    .command('algorithms')
    .description('List algorithm codes accepted by: ssh-key create --generate --algorithm <code>')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<Partial<SshKeyAlgorithm>[]>('resource/ssh-keys/algorithms');
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['Code', 'Name', 'Description'],
          items.map((a) => [a.code ?? '—', a.displayName ?? '—', a.description ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('list')
    .description('List the SSH keys in the library, which vm create --ssh-key builds machines with')
    .option('--search <query>', 'Search by name')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await getPageOrAll<Partial<SshKeyItem>>(
          'resource/ssh-keys',
          {
            search: opts.search,
            page: opts.page,
            limit: opts.limit,
          },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Algorithm', 'Fingerprint', 'Created'],
          items.map((k) => [
            k.id ?? '—',
            k.name ?? '—',
            k.algorithmDisplayName ?? k.algorithm ?? '—',
            k.fingerprint ?? '—',
            k.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'SSH keys');
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('get <key>')
    .description('Show one SSH key in the library, including its public key and when it was added')
    .addOption(outputOption())
    .action(async (keyArg, opts) => {
      try {
        const keyId = await resolveSshKeyId(keyArg);
        const res = await get<SshKeyDetail>(`resource/ssh-keys/${keyId}`);
        const d: Partial<SshKeyDetail> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Algorithm: d.algorithmDisplayName ?? d.algorithm ?? '—',
          Fingerprint: d.fingerprint ?? '—',
          'Public Key': d.publicKey ? d.publicKey.slice(0, 60) + '...' : '—',
          Created: d.createdAt ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('create')
    .description('Upload an existing SSH public key, or generate a new key pair')
    .requiredOption('--name <name>', 'Key name (e.g. my-laptop)')
    .option('--public-key <key>', 'SSH public key string (upload)')
    .option('--public-key-file <path>', 'Path to a public key file (upload)')
    .option('--generate', 'Generate a new key pair server-side instead of uploading')
    .option('--algorithm <code>', 'Algorithm code for --generate (see: gpcn ssh-key algorithms)')
    .option(
      '--passphrase [passphrase]',
      'Passphrase to protect a generated private key. Given with no value, prompts for it without echo',
    )
    .option('--passphrase-file <path>', 'Read the passphrase from the first line of a file')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // The API takes a discriminated union: either an upload carrying a
        // public key, or a generate carrying an algorithm. Never both.
        let pubKey = opts.publicKey;
        if (!pubKey && opts.publicKeyFile) {
          const raw = opts.publicKeyFile as string;
          const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
          pubKey = fs.readFileSync(expanded, 'utf8').trim();
        }

        if (opts.generate && pubKey) {
          printError('Use either --generate or a public key, not both.');
          fail();
        }

        const pemPath = path.resolve(`${path.basename(opts.name)}.pem`);
        let body: Record<string, unknown>;
        if (opts.generate) {
          if (!opts.algorithm) {
            printError('--algorithm is required with --generate. List options with: gpcn ssh-key algorithms');
            fail();
          }
          body = { type: 'generate', name: opts.name, algorithm: opts.algorithm };
          // The private key is returned once, so its destination is checked
          // before the request that mints it, and `basename` keeps a name
          // like `../../x` from placing the file outside the working directory.
          // Advice this command can actually take: the destination comes from
          // --name, so "choose another path" names an option that does not
          // exist here.
          assertSecretDestination(pemPath, 'Remove it, run from another directory, or use a different --name.');
          const passphrase = await readSecretOption(opts.passphrase, opts.passphraseFile, {
            flag: 'passphrase',
            label: 'Passphrase',
          });
          if (passphrase) body.passphrase = passphrase;
        } else {
          if (!pubKey) {
            printError('Provide --public-key, --public-key-file, or --generate.');
            fail();
          }
          body = { type: 'upload', name: opts.name, publicKey: pubKey };
        }

        const res = await post<SshKeyCreated>('resource/ssh-keys', body);
        const d: Partial<SshKeyCreated> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`SSH key '${opts.name}' created.`);
        const kv: Record<string, string> = { ID: d.id ?? '—' };
        let privateKeyFile: string | undefined;
        let privateKeyMode: string | null = null;
        if (d.privateKey) {
          // Never echo a private key to stdout, where it lands in scrollback,
          // shell history and CI logs. Write it to a file and report the path.
          const contents = d.privateKey.endsWith('\n') ? d.privateKey : d.privateKey + '\n';
          // The achieved mode, not the requested one: chmod is a no-op on
          // Windows, so a caller checking permissions needs what actually
          // landed. Discarded here, the document named the path and said
          // nothing about who can read it.
          const written = writeSecretFile(pemPath, contents, quiet);
          privateKeyFile = pemPath;
          privateKeyMode = written.mode || null;
        }
        // --generate answers with the private key in the body. Emitting the
        // response as-is would print it, undoing the whole point of writing
        // it to a 0600 file — and into a pipe or a CI log, at that. The
        // caller gets the path instead.
        // Copy and remove, rather than destructuring the key into a name
        // nothing reads: the deletion is the point and should be legible as
        // one. Copying the rest keeps fields the API may add later.
        const safe: Record<string, unknown> = { ...d };
        delete safe.privateKey;
        printWriteResult(fmt, { ...safe, privateKeyFile: privateKeyFile ?? null, privateKeyMode }, () =>
          printKeyValue(kv),
        );
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('delete <key...>')
    .description('Delete one or more SSH keys')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (keyArgs: string[], opts) => {
      try {
        const label = bulkLabel('SSH key', 'SSH keys', keyArgs);
        await requireConfirm(`Delete ${label}?`, opts.yes);
        const ids = await Promise.all(keyArgs.map((a) => resolveSshKeyId(a)));
        assertBatchSize(ids, 'SSH key');

        if (ids.length === 1) {
          await del(`resource/ssh-keys/${ids[0]}`);
          printSuccess('SSH key deleted.');
          return;
        }
        // The bulk route is a DELETE that carries a body, which del() cannot
        // express — it takes query parameters, not a payload — so this goes
        // through apiRequest directly.
        const res = await apiRequest<BulkResponse>('DELETE', 'resource/ssh-keys/bulk/delete', { ids });
        // This one answers { success: true } with no body, so there is no
        // per-key detail to read — the count sent is the count deleted.
        reportBulk(res.data, 'deleted', 'SSH key', ids.length);
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('rename <key>')
    .description('Rename a key in the library. Only the label changes, and the key material is untouched')
    .requiredOption('--name <name>', 'New name, 1 to 30 characters and unique within the tenant')
    .action(async (keyArg, opts) => {
      try {
        const keyId = await resolveSshKeyId(keyArg);
        await put(`resource/ssh-keys/${keyId}`, { name: opts.name });
        printSuccess(`SSH key renamed to '${opts.name}'.`);
      } catch (err) {
        handleError(err);
      }
    });

  sshKey
    .command('set-default <key>')
    .description('Make this the tenant default SSH key')
    .action(async (keyArg) => {
      try {
        const keyId = await resolveSshKeyId(keyArg);
        // Setting a default clears the previous one, so this is a change to the
        // tenant rather than to the key alone.
        await patch(`resource/ssh-keys/${keyId}`, { isDefault: true });
        printSuccess(`'${keyArg}' is now the default SSH key.`);
      } catch (err) {
        handleError(err);
      }
    });
}
