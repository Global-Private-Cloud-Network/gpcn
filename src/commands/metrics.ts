// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { printOutput, printError, type OutputFormat, printRecord } from '../lib/output.js';
import { getActiveProfile } from '../lib/config.js';
import { fail } from '../lib/exit.js';
import { outputOption } from '../lib/options.js';
import { resolveDatacenterId } from '../lib/resolveCatalog.js';

import type {
  UsageBreakdownItem,
  UsageMonths,
  UsageRegion,
  UsageReport,
  UsageSummary,
  VmMetrics,
} from '../api/contract.js';

function requireTenantId(): string {
  const tenantId = getActiveProfile().tenantId;
  if (!tenantId) {
    printError('Tenant ID required. Use --tenant or configure one with: gpcn auth init');
    fail();
  }
  return tenantId;
}

export function registerMetrics(program: Command): void {
  const metrics = program.command('metrics').description('Usage metrics and statistics');

  // ── usage ─────────────────────────────────────────────────────────────────
  metrics
    .command('usage')
    .description('Get VM usage metrics for a tenant — uses the active tenant; pass --tenant to pick another')
    .option('--month <YYYY-MM>', 'Month in YYYY-MM format (defaults to current month)')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const tenantId = requireTenantId();
        const params: Record<string, string> = {};
        if (opts.month) params.month = opts.month;

        const res = await get<UsageReport>(`metrics/entity/${tenantId}/usage`, params);
        const d: Partial<UsageReport> = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        const s: Partial<UsageSummary> = d.summary ?? {};
        printRecord(fmt, d, {
          Tenant: d.entityName ?? tenantId,
          Month: d.month ?? '—',
          'Total VMs': s.totalVMs ?? '—',
          'Active VMs': s.currentlyActiveVMs ?? '—',
          'Total CPUs': s.totalCPUs ?? '—',
          'Total RAM (GB)': s.totalRAM ?? '—',
          'Total Storage (GB)': s.totalStorage ?? '—',
        });
        if (fmt === 'table') {
          const comp = d.comparison;
          if (comp?.change) {
            const diff = comp.change.vmCountDiff ?? 0;
            const pct = comp.change.vmCountPercentChange ?? 0;
            const sign = diff >= 0 ? '+' : '';
            console.log(`\nMonth-over-month: ${sign}${diff} VMs (${sign}${pct.toFixed(1)}%)`);
          }

          const breakdown = d.breakdown ?? [];
          if (breakdown.length > 0) {
            console.log('\nBreakdown by configuration:');
            printOutput(
              'table',
              breakdown,
              ['Configuration', 'Category', 'CPU', 'RAM', 'Disk', 'Qty', 'Region', 'Days Used'],
              breakdown.map((b: Partial<UsageBreakdownItem>) => {
                const vmLabel = b.vmNames?.length ? b.vmNames.join(', ') : '—';
                return [
                  b.size ?? vmLabel,
                  b.sizeCategory ?? '—',
                  b.configuration?.cpu ?? '—',
                  b.configuration?.ram != null ? `${b.configuration.ram} GB` : '—',
                  b.configuration?.disk != null ? `${b.configuration.disk} GB` : '—',
                  b.quantity ?? '—',
                  b.region ?? '—',
                  b.totalDaysInMonth != null ? `${b.daysUsed ?? 0}/${b.totalDaysInMonth}` : (b.daysUsed ?? '—'),
                ];
              }),
            );
          }

          const regions = s.currentlyActiveByRegion ?? [];
          if (regions.length > 0) {
            console.log('\nCurrently active by region:');
            printOutput(
              'table',
              regions,
              ['Region', 'Active VMs'],
              regions.map((r: Partial<UsageRegion>) => [r.regionName ?? '—', r.activeCount ?? '—']),
            );
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  // ── available-months ──────────────────────────────────────────────────────
  metrics
    .command('months')
    .description(
      'List months with available usage data for a tenant — uses the active tenant; pass --tenant to pick another',
    )
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const tenantId = requireTenantId();
        const res = await get<UsageMonths>(`metrics/entity/${tenantId}/available-months`);
        const d: Partial<UsageMonths> = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        if (fmt !== 'table') {
          printOutput(fmt, d, [], []);
          return;
        }

        const months = d.availableMonths ?? [];
        if (months.length === 0) {
          console.log('No usage data available.');
          return;
        }
        console.log(`Available months for ${d.entityName ?? tenantId}:\n`);
        printOutput(
          'table',
          months,
          ['Month'],
          months.map((m) => [m]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  // ── vms ───────────────────────────────────────────────────────────────────
  metrics
    .command('vms')
    .description('VM metrics with category/tier breakdown and optional period comparison')
    .option('--period-start <datetime>', 'Current period start (ISO 8601, defaults to start of month)')
    .option('--period-end <datetime>', 'Current period end (ISO 8601, defaults to now)')
    .option('--compare-start <datetime>', 'Comparison period start (ISO 8601)')
    .option('--compare-end <datetime>', 'Comparison period end (ISO 8601)')
    .option('--categories <codes>', 'Comma-separated category codes to filter (e.g. general,gpu)')
    .option('--datacenters <datacenters>', 'Comma-separated data center IDs, codes or names to filter')
    .option('--vm-names', 'Include individual VM names in response')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const params: Record<string, string | number | boolean | string[] | undefined> = {};
        if (opts.periodStart) params.currentPeriodStart = opts.periodStart;
        if (opts.periodEnd) params.currentPeriodEnd = opts.periodEnd;
        if (opts.compareStart) params.comparisonPeriodStart = opts.compareStart;
        if (opts.compareEnd) params.comparisonPeriodEnd = opts.compareEnd;
        const csv = (value: unknown): string[] | undefined =>
          typeof value === 'string' ? value.split(',').map((s) => s.trim()) : undefined;
        if (opts.categories) params.categories = csv(opts.categories);
        if (opts.datacenters !== undefined) {
          // Empty elements are dropped, as every list option drops them, and
          // `--datacenters ,` names no data center at all.
          const names = (csv(opts.datacenters) ?? []).filter((s) => s.length > 0);
          if (names.length === 0) {
            printError('--datacenters names no data center: give at least one data center ID, code or name.');
            fail();
          }
          // The filter takes UUIDs only, so each name is resolved to one first.
          const ids: string[] = [];
          for (const dc of names) ids.push(await resolveDatacenterId(dc));
          params.datacenters = ids;
        }
        if (opts.vmNames) params.includeVmNames = true;

        const res = await get<VmMetrics>('metrics/virtual-machines', params);
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        const sum = d.summary ?? {};
        const cur = d.periods?.current;
        const cmp = d.periods?.comparison;

        printRecord(fmt, d, {
          'Total VMs': sum.totalVMs ?? '—',
          Change: sum.change != null ? (sum.change >= 0 ? `+${sum.change}` : String(sum.change)) : '—',
          'Change %':
            sum.changePercent != null ? `${sum.changePercent >= 0 ? '+' : ''}${sum.changePercent.toFixed(1)}%` : '—',
          'Current Period': cur ? `${cur.start} → ${cur.end}` : '—',
          'Comparison Period': cmp ? `${cmp.start} → ${cmp.end}` : 'none',
        });
        if (fmt === 'table') {
          const categories = d.categories ?? [];
          if (categories.length === 0) {
            console.log('\nNo VM data for this period.');
            return;
          }

          for (const cat of categories) {
            console.log(
              `\nCategory: ${cat.name ?? cat.code ?? '—'}  (current: ${cat.totalCurrent ?? 0}, comparison: ${cat.totalComparison ?? 0}, change: ${cat.change ?? 0})`,
            );
            const tiers = cat.tiers ?? [];
            if (tiers.length > 0) {
              printOutput(
                'table',
                tiers,
                ['Tier', 'Generation', 'CPU', 'Mem', 'Disk', 'Current', 'Comparison', 'Change', 'Trend'],
                tiers.map((t) => [
                  t.name ?? t.code ?? '—',
                  t.generation ?? '—',
                  t.specs?.cpu ?? '—',
                  t.specs?.memory != null ? `${t.specs.memory} GB` : '—',
                  t.specs?.disk != null ? `${t.specs.disk} GB` : '—',
                  t.metrics?.current ?? '—',
                  t.metrics?.comparison ?? '—',
                  t.metrics?.change != null
                    ? t.metrics.change >= 0
                      ? `+${t.metrics.change}`
                      : String(t.metrics.change)
                    : '—',
                  t.metrics?.trend ?? '—',
                ]),
              );
            }
          }
        }
      } catch (err) {
        handleError(err);
      }
    });
}
