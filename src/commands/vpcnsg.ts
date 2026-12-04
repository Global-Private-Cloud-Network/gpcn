// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { readFileSync } from 'fs';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll } from '../lib/paginate.js';
import {
  printOutput,
  formatTable,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printRecord,
} from '../lib/output.js';
import { maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { fail } from '../lib/exit.js';
import { yesNo } from '../lib/flags.js';
import { parseTimeoutSeconds, positiveInt, outputOption, collectValue } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import {
  Nsg,
  NsgRule,
  RuleDirection,
  RuleProtocol,
  resolveVpcId,
  resolveNsgId,
  parsePorts,
  ruleKey,
  toWireRule,
  takesPorts,
  formatPorts,
  isRuleCidr,
  VPC_WAIT_TIMEOUT,
} from '../lib/vpc.js';
import type { NsgAccepted } from '../api/contract.js';

const DIRECTIONS: readonly RuleDirection[] = ['ingress', 'egress'];
const PROTOCOLS: readonly RuleProtocol[] = ['tcp', 'udp', 'icmp', 'all'];

/**
 * One initial rule written as `<direction> <protocol> <port> <cidr>`.
 *
 * Four fields always, with `any` for the port, rather than letting the port be
 * omitted: `ingress icmp 0.0.0.0/0` and `ingress tcp 443` have the same shape,
 * so a three-field form would have to guess which field was missing. Guessing
 * wrong here writes the wrong firewall rule.
 */
export function parseRuleSpec(spec: string): NsgRule {
  const parts = spec.trim().split(/\s+/);
  if (parts.length !== 4) {
    printError(
      `Invalid --rule "${spec}". Write it as "<direction> <protocol> <port> <cidr>", ` +
        'for example "ingress tcp 443 0.0.0.0/0".',
    );
    fail();
  }

  const [rawDirection, rawProtocol, rawPort, cidr] = parts;
  const direction = rawDirection.toLowerCase();
  const protocol = rawProtocol.toLowerCase();

  if (!isDirection(direction)) {
    printError(`Invalid direction "${rawDirection}" in --rule "${spec}". Use ingress or egress.`);
    fail();
  }
  if (!isProtocol(protocol)) {
    printError(`Invalid protocol "${rawProtocol}" in --rule "${spec}". Use tcp, udp, icmp or all.`);
    fail();
  }

  const wantsPorts = rawPort.toLowerCase() !== 'any';
  if (wantsPorts && !takesPorts(protocol)) {
    printError(
      `A port applies to tcp and udp only; ${protocol} covers the whole protocol. Use "any" in --rule "${spec}".`,
    );
    fail();
  }

  let ports: { min: number; max: number } | null = null;
  if (wantsPorts) {
    try {
      ports = parsePorts(rawPort);
    } catch (err) {
      printError(`${(err as Error).message} (in --rule "${spec}")`);
      fail();
    }
  }

  return toWireRule({
    direction,
    protocol,
    portRangeMin: ports?.min ?? null,
    portRangeMax: ports?.max ?? null,
    remoteCidr: cidr,
    description: null,
  });
}

function isDirection(value: unknown): value is RuleDirection {
  return typeof value === 'string' && (DIRECTIONS as readonly string[]).includes(value);
}

function isProtocol(value: unknown): value is RuleProtocol {
  return typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value);
}

/** The single-group GET nests the group and its rules; list rows embed the rules instead. */
interface NsgDetail {
  nsg?: Nsg;
  rules?: NsgRule[];
}

async function readGroup(vpcId: string, nsgId: string): Promise<NsgDetail> {
  const res = await get<NsgDetail>(`resource/vpcs/${vpcId}/nsgs/${nsgId}`);
  return res.data ?? {};
}

/**
 * Renders the rules. The writer is a parameter because this table is printed
 * both as an answer (stdout) and as part of a refusal (stderr) — and a
 * failure diagnostic split across the two streams is unreadable when either
 * is redirected.
 */
function printRules(rules: NsgRule[], write: (s: string) => void = console.log): void {
  if (rules.length === 0) {
    write('  No rules. Everything is denied in both directions.');
    return;
  }
  write(
    formatTable(
      ['Rule ID', 'Direction', 'Protocol', 'Ports', 'Remote CIDR', 'VPN connection', 'Description'],
      rules.map((r) => [
        r.id ?? '—',
        r.direction,
        r.protocol,
        formatPorts(r),
        r.remoteCidr,
        r.vpnConnectionId ?? '—',
        r.description ?? '—',
      ]),
    ),
  );
}

/**
 * Every field the API's rule schema accepts, and nothing else.
 *
 * `id` and `vpnConnectionId` belong here: the API tolerates both so a group
 * read back with `nsg get --output json` can be edited and sent straight back,
 * and ignores both on write; `toWireRule` drops them. A rule as the API
 * returns it carries exactly these eight.
 */
const KNOWN_RULE_FIELDS = new Set([
  'id',
  'direction',
  'protocol',
  'portRangeMin',
  'portRangeMax',
  'remoteCidr',
  'description',
  'vpnConnectionId',
]);

/** A port the API will take: a whole number from 1 to 65535. */
function checkPort(value: unknown, field: string, where: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${where}: ${field} must be a whole number, not ${JSON.stringify(value)}.`);
  }
  if (value < 1 || value > 65535) {
    throw new Error(`${where}: ${field} is ${value}; ports run from 1 to 65535.`);
  }
}

/**
 * Checks a rule set the way the API will, so a bad file fails before anything
 * is sent. Returns the rules in the form the replace endpoint takes.
 *
 * The unknown-field check is the important one, and it is the reason this
 * function exists rather than trusting the API to judge. The rules the CLI
 * sends are rebuilt from the six fields it knows, so a file naming the port
 * anything else — `port`, `ports`, `fromPort` — would otherwise lose it
 * silently and write a rule admitting *every* port of that protocol, while
 * reporting success, where the API's own strict schema refuses the file
 * outright. The error names the offending key, because a message that names
 * one missing field gets exactly that fixed, and the port disappears
 * unremarked.
 */
export function validateRules(input: unknown): NsgRule[] {
  const list = Array.isArray(input) ? input : (input as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(list)) {
    throw new Error('Expected a JSON array of rules, or an object with a "rules" array.');
  }

  const seen = new Map<string, number>();
  return list.map((raw: unknown, i) => {
    const r = raw as Partial<NsgRule> | null;
    const where = `Rule ${i + 1}`;
    if (!r || typeof r !== 'object') throw new Error(`${where} is not an object.`);

    const unknown = Object.keys(r).filter((k) => !KNOWN_RULE_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new Error(
        `${where}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}. ` +
          'A rule takes direction, protocol, portRangeMin, portRangeMax, remoteCidr and description. ' +
          'A port goes in portRangeMin and portRangeMax, both together.',
      );
    }

    if (!isDirection(r.direction)) {
      throw new Error(`${where}: direction must be ingress or egress.`);
    }
    if (!isProtocol(r.protocol)) {
      throw new Error(`${where}: protocol must be tcp, udp, icmp or all.`);
    }
    if (typeof r.remoteCidr !== 'string' || r.remoteCidr.trim().length === 0) {
      throw new Error(`${where}: remoteCidr is required, e.g. 0.0.0.0/0.`);
    }
    if (!isRuleCidr(r.remoteCidr)) {
      throw new Error(
        `${where}: remoteCidr ${JSON.stringify(r.remoteCidr)} must be an IPv4 CIDR whose address is the ` +
          'network address, e.g. 0.0.0.0/0 or 203.0.113.0/24.',
      );
    }

    // null and absent mean the same thing to the API, and both mean every port.
    const min = r.portRangeMin ?? undefined;
    const max = r.portRangeMax ?? undefined;
    if ((min !== undefined || max !== undefined) && !takesPorts(r.protocol)) {
      throw new Error(`${where}: ports apply to tcp and udp only.`);
    }
    if ((min === undefined) !== (max === undefined)) {
      throw new Error(
        `${where}: portRangeMin and portRangeMax must be given together. ` +
          'Use the same value twice for a single port, and omit both for every port.',
      );
    }
    if (min !== undefined && max !== undefined) {
      checkPort(min, 'portRangeMin', where);
      checkPort(max, 'portRangeMax', where);
      if (min > max) throw new Error(`${where}: portRangeMin ${min} is above portRangeMax ${max}.`);
    }

    if (r.description !== undefined && r.description !== null) {
      if (typeof r.description !== 'string') {
        throw new Error(`${where}: description must be text.`);
      }
      if (r.description.trim().length > 255) {
        throw new Error(`${where}: description is ${r.description.trim().length} characters; the limit is 255.`);
      }
    }

    const rule = toWireRule(r as NsgRule);
    const key = ruleKey(rule);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      // The API refuses duplicates judged without the description; agree with it.
      throw new Error(`Rules ${earlier + 1} and ${i + 1} are the same rule.`);
    }
    seen.set(key, i);
    return rule;
  });
}

/**
 * Writes a new rule set, but only if nobody changed the group since `basis`
 * was read.
 *
 * The replace endpoint has no version check, so a read-edit-write can
 * silently undo someone else's edit made in between. Re-reading immediately
 * before the write narrows that window to almost nothing.
 */
async function replaceRules(
  vpcId: string,
  nsgId: string,
  basis: NsgRule[],
  next: NsgRule[],
): Promise<string | undefined> {
  const now = (await readGroup(vpcId, nsgId)).rules ?? [];
  // The description counts here even though it does not count for duplicates:
  // a colleague's description-only edit is still an edit this write would undo.
  const fingerprint = (rules: NsgRule[]) =>
    rules
      .map((r) => `${ruleKey(r)}|${r.description ?? ''}`)
      .sort()
      .join('\n');
  if (fingerprint(now) !== fingerprint(basis)) {
    printError("The group's rules changed while this command was running. Nothing was written; run it again.");
    fail();
  }
  const res = await put<Partial<NsgAccepted>>(`resource/vpcs/${vpcId}/nsgs/${nsgId}/rules`, {
    rules: next.map(toWireRule),
  });
  return res.data?.job?.id;
}

export function registerVpcNsgs(vpc: Command): void {
  const nsg = vpc
    .command('nsg')
    .alias('security-group')
    .description('Security groups: allow-only firewall rules applied to the subnets of a VPC');

  nsg
    .command('list <vpc>')
    .description('List the security groups of a VPC')
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field: name, state or createdAt, e.g. name:asc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const res = await getPageOrAll<Nsg>(
          `resource/vpcs/${vpcId}/nsgs`,
          {
            search: opts.search,
            sort: opts.sort,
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
          ['ID', 'Name', 'Default', 'State', 'Rules', 'Subnets'],
          items.map((g) => [
            g.id ?? '—',
            g.name ?? '—',
            yesNo(g.isDefault),
            g.failureReason ? `${g.state ?? '—'} (${g.failureReason})` : (g.state ?? '—'),
            g.ruleCount ?? '—',
            g.subnetCount ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  nsg
    .command('get <vpc> <nsg>')
    .description('Show a security group and its rules')
    .addOption(outputOption())
    .action(async (vpcArg, nsgArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        const detail = await readGroup(vpcId, nsgId);
        const fmt = opts.output as OutputFormat;
        const g = detail.nsg ?? {};
        printRecord(fmt, detail, {
          ID: g.id ?? '—',
          Name: g.name ?? '—',
          Description: g.description ?? '—',
          Default: yesNo(g.isDefault),
          State: g.failureReason ? `${g.state ?? '—'} (${g.failureReason})` : (g.state ?? '—'),
          'Held by': heldByText(g.heldBy),
          Subnets: g.subnetCount ?? '—',
          Created: g.createdAt ?? '—',
        });
        if (fmt === 'table') {
          console.log('\nRules (allow-only; anything not matched is denied):');
          printRules(detail.rules ?? []);
        }
      } catch (err) {
        handleError(err);
      }
    });

  nsg
    .command('create <vpc>')
    .description('Create a security group in a VPC')
    .requiredOption('--name <name>', 'Group name, unique within the VPC')
    .option('--description <text>', 'Description')
    .option(
      '--rule <spec>',
      'An initial rule as "<direction> <protocol> <port> <cidr>", e.g. "ingress tcp 443 0.0.0.0/0". ' +
        'Use "any" as the port for icmp, all, or every port. Repeatable',
      collectValue,
      [] as string[],
    )
    .option(
      '--rules-file <path>',
      'JSON file of initial rules. Without it the group starts empty and denies everything',
    )
    .option('--wait', 'Wait for the group to be ready')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const specs = (opts.rule ?? []) as string[];
        if (specs.length > 0 && opts.rulesFile) {
          printError('Pass --rule or --rules-file, not both.');
          fail();
        }

        const body: Record<string, unknown> = { name: opts.name };
        if (opts.description) body.description = opts.description;
        if (opts.rulesFile) body.rules = loadRulesFile(opts.rulesFile);
        if (specs.length > 0) {
          // Parsed outside the try, validated inside it. parseRuleSpec
          // reports its own error and ends the command, and catching that
          // sentinel here prints its message a second time — so every
          // malformed --rule answers twice, the second line saying nothing.
          const parsed = specs.map(parseRuleSpec);
          // Through the same validator a rules file gets. Without it, two
          // identical --rule specs are accepted here and refused by the API,
          // while the file path catches them locally with a message naming
          // both.
          try {
            body.rules = validateRules(parsed);
          } catch (err) {
            printError(err instanceof Error ? err.message : String(err));
            fail();
          }
        }
        const vpcId = await resolveVpcId(vpcArg);

        const res = await post<Partial<NsgAccepted>>(`resource/vpcs/${vpcId}/nsgs`, body);
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) {
          printSuccess(`Security group creation started.`);
          printInfo(`ID: ${res.data?.resource?.id ?? '—'}`);
        }
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout, quiet);
        if (quiet) printOutput(fmt, res.data ?? {}, [], []);
      } catch (err) {
        handleError(err);
      }
    });

  nsg
    .command('retry <vpc> <nsg>')
    .description("Re-run this security group's failed create, as the same job")
    .option('--wait', 'Wait for the group to be ready')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, nsgArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A group
        // a job holds, or one whose create did not fail, is refused by the
        // API with its own reason.
        const res = await post<Partial<NsgAccepted>>(`resource/vpcs/${vpcId}/nsgs/${nsgId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  nsg
    .command('update <vpc> <nsg>')
    .description('Rename a security group or change its description')
    .option('--name <name>', 'New name')
    .option('--description <text>', "New description, or 'none' to clear it")
    .action(async (vpcArg, nsgArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.description !== undefined) body.description = opts.description === 'none' ? null : opts.description;
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass --name or --description.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        await put(`resource/vpcs/${vpcId}/nsgs/${nsgId}`, body);
        printSuccess(`Security group ${nsgArg} updated.`);
      } catch (err) {
        handleError(err);
      }
    });

  nsg
    .command('delete <vpc> <nsg...>')
    .description('Delete security groups. A default group, or one still used by a subnet, cannot be deleted')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the deletions to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, nsgArgs: string[], opts) => {
      try {
        const label = bulkLabel('security group', 'security groups', nsgArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const vpcId = await resolveVpcId(vpcArg);
        const ids = await Promise.all(nsgArgs.map((a) => resolveNsgId(vpcId, a)));
        const jobIds: (string | undefined)[] = [];
        for (const nsgId of ids) {
          const res = await del<Partial<NsgAccepted>>(`resource/vpcs/${vpcId}/nsgs/${nsgId}`);
          jobIds.push(res.data?.job?.id);
        }
        printSuccess(`Deletion started for ${label}.`);
        await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  const rule = nsg.command('rule').description("Edit a security group's rules");

  rule
    .command('add <vpc> <nsg>')
    .description('Allow traffic matching one rule. Adding a rule that already exists changes nothing')
    .requiredOption('--protocol <protocol>', 'tcp, udp, icmp or all')
    .requiredOption('--cidr <cidr>', 'Where the traffic comes from (ingress) or goes to (egress), e.g. 203.0.113.7/32')
    .option('--direction <direction>', 'ingress or egress', 'ingress')
    .option('--port <ports>', 'A port like 22 or a range like 8000-8100; tcp and udp only. Omit for every port')
    .option('--description <text>', 'Why the rule exists')
    .option('--wait', 'Wait for the rules to be applied')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, nsgArg, opts) => {
      try {
        const protocol = String(opts.protocol).toLowerCase() as RuleProtocol;
        const direction = String(opts.direction).toLowerCase() as RuleDirection;
        if (!PROTOCOLS.includes(protocol)) {
          printError(`Invalid --protocol "${opts.protocol}". Use tcp, udp, icmp or all.`);
          fail();
        }
        if (!DIRECTIONS.includes(direction)) {
          printError(`Invalid --direction "${opts.direction}". Use ingress or egress.`);
          fail();
        }
        if (opts.port && !takesPorts(protocol)) {
          printError(`--port applies to tcp and udp only; ${protocol} rules cover the whole protocol.`);
          fail();
        }
        // Held to the same CIDR rule as --rules-file and --rule.
        if (!isRuleCidr(String(opts.cidr))) {
          printError(
            `--cidr ${JSON.stringify(String(opts.cidr))} must be an IPv4 CIDR whose address is the ` +
              'network address, e.g. 0.0.0.0/0 or 203.0.113.0/24.',
          );
          fail();
        }
        let ports: { min: number; max: number } | null;
        try {
          ports = parsePorts(opts.port);
        } catch (err) {
          printError((err as Error).message);
          fail();
        }

        const added: NsgRule = toWireRule({
          direction,
          protocol,
          portRangeMin: ports?.min ?? null,
          portRangeMax: ports?.max ?? null,
          remoteCidr: opts.cidr,
          description: opts.description ?? null,
        });

        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        const basis = (await readGroup(vpcId, nsgId)).rules ?? [];
        if (basis.some((r) => ruleKey(toWireRule(r)) === ruleKey(added))) {
          printInfo('That rule is already in the group. Nothing changed.');
          return;
        }

        const jobId = await replaceRules(vpcId, nsgId, basis, [...basis, added]);
        printSuccess(`Rule added to ${nsgArg}; applying it.`);
        await maybeWaitAll([jobId], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  rule
    .command('remove <vpc> <nsg> <rule-id...>')
    .description("Remove rules by ID. The IDs are in 'gpcn vpc nsg get'")
    .option('--wait', 'Wait for the rules to be applied')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, nsgArg, ruleIds: string[], opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        const basis = (await readGroup(vpcId, nsgId)).rules ?? [];

        const unknown = ruleIds.filter((id) => !basis.some((r) => r.id === id));
        if (unknown.length > 0) {
          printError(`Not a rule in ${nsgArg}: ${unknown.join(', ')}`);
          console.error('Current rules:');
          printRules(basis, console.error);
          fail();
        }

        const next = basis.filter((r) => !ruleIds.includes(r.id ?? ''));
        for (const r of basis) {
          if (next.includes(r) || r.vpnConnectionId === undefined || r.vpnConnectionId === null) continue;
          printWarn(
            `Rule ${r.id} belongs to VPN connection ${r.vpnConnectionId}; removing it takes the rule away from that connection for good.`,
          );
        }
        const jobId = await replaceRules(vpcId, nsgId, basis, next);
        // The number of rules that actually went, not the number of arguments:
        // the same id twice removes one rule, and counting arguments reports
        // two.
        const dropped = basis.length - next.length;
        printSuccess(`${dropped} rule(s) removed from ${nsgArg}; applying the change.`);
        await maybeWaitAll([jobId], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  rule
    .command('set <vpc> <nsg>')
    .description('Replace every rule in a group with the rules in a JSON file')
    .requiredOption('--file <path>', 'JSON array of rules, or an object with a "rules" array')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the rules to be applied')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, nsgArg, opts) => {
      try {
        const rules = loadRulesFile(opts.file);
        const vpcId = await resolveVpcId(vpcArg);
        const nsgId = await resolveNsgId(vpcId, nsgArg);
        const basis = (await readGroup(vpcId, nsgId)).rules ?? [];
        // Before the prompt, so it is answered with the warning in view. A
        // file that keeps an owned rule's content keeps the connection's
        // claim on it, so only a rule the file leaves out is warned about.
        const kept = new Set(rules.map((r) => ruleKey(r)));
        for (const r of basis) {
          if (r.vpnConnectionId === undefined || r.vpnConnectionId === null) continue;
          if (kept.has(ruleKey(toWireRule(r)))) continue;
          printWarn(
            `Rule ${r.id} belongs to VPN connection ${r.vpnConnectionId}; removing it takes the rule away from that connection for good.`,
          );
        }
        await requireConfirm(
          `Replace the ${basis.length} rule(s) in ${nsgArg} with the ${rules.length} in ${opts.file}?`,
          opts.yes,
        );
        const jobId = await replaceRules(vpcId, nsgId, basis, rules);
        printSuccess(`Rules replaced in ${nsgArg}; applying them.`);
        await maybeWaitAll([jobId], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });
}

function loadRulesFile(file: string): NsgRule[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    printError(`Could not read ${file}: ${(err as Error).message}`);
    fail();
  }
  try {
    return validateRules(parsed);
  } catch (err) {
    printError(`${file}: ${(err as Error).message}`);
    fail();
  }
}
