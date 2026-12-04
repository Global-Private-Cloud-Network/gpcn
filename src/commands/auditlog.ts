// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, put, ListParams } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { AuditEvent, actorLabel, targetLabel, eventRows, EVENT_COLUMNS } from '../lib/events.js';
import { requireConfirm } from '../lib/confirm.js';
import { resolveUserId } from '../lib/resolveIdentity.js';
import { fail } from '../lib/exit.js';
import { positiveInt, outputOption } from '../lib/options.js';
import type { AuditScope } from '../api/contract.js';
import { registerAuditLogExport } from './auditlogexport.js';

/** Retention periods the API accepts; anything else is a 400. */
const RETENTION_MONTHS = [12, 18, 24, 36, 72];

/**
 * Reports how much of the log the caller can see.
 *
 * A `self` tier returns only the caller's own events and a `read` tier hides
 * whole categories, both without saying so anywhere in the results. Someone
 * reading an audit log needs to know when they are looking at a subset.
 */
function reportScope(scope: AuditScope | undefined, allCategories: number): void {
  if (!scope?.tier) return;
  if (scope.tier === 'self') {
    printWarn('Showing only your own events — your role grants audit-log:self, not read or manage.');
    return;
  }
  const visible = scope.visibleCategories?.length ?? 0;
  if (scope.tier === 'read' && visible > 0 && visible < allCategories) {
    printInfo(`Showing ${visible} of ${allCategories} categories; the rest need audit-log:manage.`);
  }
}

export function registerAuditLog(program: Command): void {
  const group = program
    .command('audit-log')
    .alias('activity')
    .description('Audit events, summaries, retention and exports');

  group
    .command('events')
    .description('List audit events, filtered by category, action, outcome, actor, target, job or date range')
    .option(
      '--category <name>',
      'auth, admin, security, data, config, session, api_key, rbac, resource, entity, billing, audit_log, job, system',
    )
    .option('--action <action>', 'Exact action, e.g. vm.create.succeeded')
    .option('--outcome <outcome>', 'success, failure or denied')
    .option('--actor <user>', 'User ID or email address')
    .option('--target-type <type>', 'Resource type, e.g. virtual_machine')
    .option('--target-id <id>', 'Resource ID')
    .option('--job <id>', 'Correlate the events of one async job')
    .option('--after <when>', 'ISO-8601 datetime or YYYY-MM-DD')
    .option('--before <when>', 'ISO-8601 datetime or YYYY-MM-DD')
    .option('--search <text>', 'Free text across actor, action, target and source IP (needs --after)')
    .option('--privileged', 'Only events flagged as privileged grants')
    .option('--data-exposure', 'Only events flagged as data-exposure risks')
    .option('--sort <field>', 'e.g. occurredAt:desc')
    .option('--all', 'Fetch every page, not just the first')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 50)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const actorUserId = opts.actor ? await resolveUserId(opts.actor) : undefined;

        // Flat query keys, not the nested `filter[...]` the resource endpoints
        // take. This endpoint validates its query, so a nested filter is a 400
        // rather than a silently unfiltered list — the opposite failure, and
        // the louder one.
        const params: ListParams = {
          category: opts.category,
          action: opts.action,
          outcome: opts.outcome,
          actorUserId,
          targetType: opts.targetType,
          targetId: opts.targetId,
          jobId: opts.job,
          occurredAfter: opts.after,
          occurredBefore: opts.before,
          search: opts.search,
          // Sent as the strings the API's enum accepts, not as booleans.
          privilegedOnly: opts.privileged === true ? 'true' : undefined,
          dataExposureOnly: opts.dataExposure === true ? 'true' : undefined,
          sort: opts.sort,
          page: opts.page,
          limit: opts.limit,
        };

        const res = await getPageOrAll<AuditEvent>('audit-logs/events', params, opts.all === true);
        const events = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;

        printOutput(fmt, res.data, EVENT_COLUMNS, eventRows(events));

        if (fmt === 'table') {
          const meta = res.meta;
          printPageFooter(fmt, events.length, meta, 'events');
          reportScope(meta?.auditScope as AuditScope | undefined, 14);
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('get <event-id>')
    .description('Show one audit event in full')
    .addOption(outputOption())
    .action(async (eventId, opts) => {
      try {
        const res = await get<AuditEvent>(`audit-logs/events/${eventId}`);
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        printRecord(fmt, d, {
          'Event ID': d.eventId ?? '—',
          Time: d.timestamp ?? '—',
          Category: d.event?.category ?? '—',
          Action: d.event?.action ?? '—',
          Result: d.event?.result ?? '—',
          'Error code': d.event?.errorCode ?? '—',
          Actor: actorLabel(d),
          'Actor type': d.actor?.type ?? '—',
          'Source IP': d.actor?.sourceIp ?? '—',
          'User agent': d.actor?.userAgent ?? '—',
          Tenant: d.target?.entityName ?? d.target?.entityId ?? '—',
          Target: targetLabel(d),
          'Target ID': d.target?.resourceId ?? '—',
          'Request ID': d.context?.requestId ?? '—',
          'Job ID': d.context?.jobId ?? '—',
        });
        if (fmt === 'table') {
          if (d.context?.jobId) {
            printInfo(`Related events: gpcn audit-log events --job ${d.context.jobId}`);
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('summary')
    .description('Rolling 30-day summary of audit activity')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<Record<string, unknown>>('audit-logs/summary');
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        const counts = (key: string): Record<string, number> => (d[key] ?? {}) as Record<string, number>;
        // Named rather than read off the generic counts map, so a missing flag
        // reads as undefined and falls back to 0 instead of typing as a number.
        const flags = (d.flagCounts ?? {}) as { isPrivilegedGrant?: number; dataExposureRisk?: number };

        printRecord(fmt, d, {
          Window: `${(d.windowDays as number | undefined) ?? '—'} days`,
          'Last event': (d.lastEventAt as string | undefined) ?? '—',
          'Pipeline health': (d.pipelineHealth as string | undefined) ?? '—',
          'Open gaps': (d.openGaps as unknown[] | undefined)?.length ?? 0,
          'Distinct actors': (d.distinctActorCount as number | undefined) ?? 0,
          'Privileged grants': flags.isPrivilegedGrant ?? 0,
          'Data-exposure events': flags.dataExposureRisk ?? 0,
        });
        if (fmt === 'table') {
          for (const [label, key] of [
            ['By category', 'countsByCategory'],
            ['By outcome', 'countsByOutcome'],
            ['By actor type', 'countsByActorType'],
          ] as const) {
            const entries = Object.entries(counts(key));
            if (entries.length === 0) continue;
            console.log(`\n${label}:`);
            printOutput(
              'table',
              entries,
              ['Name', 'Events'],
              entries.sort(([, a], [, b]) => b - a).map(([name, count]) => [name, String(count)]),
            );
          }

          // A gap means events are known to be missing from the log, which
          // matters more than any count above it.
          const gaps = (d.openGaps as unknown[] | undefined) ?? [];
          if (gaps.length > 0) {
            printWarn(`${gaps.length} open gap(s) in the log — events may be missing.`);
            console.log(JSON.stringify(gaps, null, 2));
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('retention')
    .description('Show or set how long audit events are kept')
    .option('--months <n>', `Set retention: ${RETENTION_MONTHS.join(', ')}`, positiveInt('months'))
    .option('--yes', 'Skip the confirmation prompt')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const fmt = opts.output as OutputFormat;
        if (opts.months === undefined) {
          const res = await get<{ retentionMonths?: number }>('audit-logs/retention');
          const current = res.data?.retentionMonths;
          printRecord(
            fmt,
            { retentionMonths: current ?? null },
            { Retention: current === undefined ? '—' : `${current} months` },
          );
          return;
        }

        const months: number = opts.months;
        if (!RETENTION_MONTHS.includes(months)) {
          printError(`Retention must be one of: ${RETENTION_MONTHS.join(', ')} months.`);
          fail();
        }

        // Shortening retention deletes history that cannot be recovered, and
        // the command cannot tell which direction this is without asking first.
        await requireConfirm(
          `Set audit retention to ${months} months? Shortening it discards events older than that.`,
          opts.yes,
        );
        await put('audit-logs/retention', { retentionMonths: months });
        // The flag is declared on this command, and the set path honors it:
        // a caller asking for JSON gets the document, not the prose line.
        printWriteResult(fmt, { retentionMonths: months }, () => printSuccess(`Retention set to ${months} months.`));
      } catch (err) {
        handleError(err);
      }
    });

  registerAuditLogExport(group);
}
