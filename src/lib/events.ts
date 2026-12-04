// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { printOutput, printInfo, type OutputFormat } from './output.js';
import { positiveInt, outputOption } from './options.js';

import type { AuditEvent } from '../api/contract.js';

/**
 * One audit event, as the log and the per-resource endpoints both return it.
 *
 * The wire nests the interesting parts: the outcome is `event.result`, while
 * the query parameter that filters on it is called `outcome`.
 */
export type { AuditEvent };

/** Who did it, preferring the human over the identifier. */
export function actorLabel(e: AuditEvent): string {
  const a = e.actor;
  if (!a) return '—';
  if (a.userEmail) return a.userEmail;
  if (a.type === 'system') return 'system';
  if (a.apiKeyId) return `api key ${a.apiKeyId.slice(0, 8)}…`;
  return a.userId ?? a.type ?? '—';
}

/** What it was done to, preferring the name over the id. */
export function targetLabel(e: AuditEvent): string {
  const t = e.target;
  if (!t?.resourceType && !t?.resourceName) return '—';
  const name = t.resourceName ?? t.resourceId ?? '';
  return t.resourceType ? `${t.resourceType}${name ? ` ${name}` : ''}` : name;
}

export const EVENT_COLUMNS = ['Time', 'Category', 'Action', 'Result', 'Actor', 'Target'];

export function eventRows(events: AuditEvent[]): string[][] {
  return events.map((e) => [
    e.timestamp ?? '—',
    e.event?.category ?? '—',
    e.event?.action ?? '—',
    e.event?.result ?? '—',
    actorLabel(e),
    targetLabel(e),
  ]);
}

/**
 * Adds an `events <resource>` command to a resource group.
 *
 * The per-resource endpoints are a narrower view of the same log
 * `audit-log events --target-id` reads, which is why the rendering is shared:
 * two presentations of one record would drift.
 */
export function registerResourceEvents(
  parent: Command,
  opts: {
    noun: string;
    argument: string;
    resolve: (nameOrId: string) => Promise<string>;
    pathFor: (id: string) => string;
  },
): void {
  parent
    .command(`events <${opts.argument}>`)
    .description(`Show the audit events recorded against one ${opts.noun}`)
    .option('--after <when>', 'ISO-8601 datetime or YYYY-MM-DD')
    .option('--before <when>', 'ISO-8601 datetime or YYYY-MM-DD')
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 50)
    .addOption(outputOption())
    .action(async (arg: string, cmdOpts) => {
      try {
        const id = await opts.resolve(arg);
        const res = await get<AuditEvent[]>(opts.pathFor(id), {
          occurredAfter: cmdOpts.after,
          occurredBefore: cmdOpts.before,
          limit: cmdOpts.limit,
        });
        const events = Array.isArray(res.data) ? res.data : [];
        const fmt = cmdOpts.output as OutputFormat;

        if (fmt === 'table' && events.length === 0) {
          printInfo(`No events recorded against this ${opts.noun}.`);
          return;
        }
        printOutput(fmt, res.data, EVENT_COLUMNS, eventRows(events));
      } catch (err) {
        handleError(err);
      }
    });
}
