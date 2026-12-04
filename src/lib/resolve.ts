// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { printError } from './output.js';
import { fail } from './exit.js';

interface NamedResource {
  id?: string;
  name?: string;
  label?: string;
  /** Present on VPCs and L2 segments, which is what tells two of a name apart. */
  datacenter?: { code?: string; name?: string } | null;
  datacenterName?: string | null;
  datacenterCode?: string | null;
}

/**
 * The data center a candidate lives in, when the listing reports one.
 *
 * A VPC or an L2 segment belongs to exactly one, and two of them may share a
 * name in different sites — so id and name alone do not say which is which,
 * and the person choosing has nothing to choose on.
 */
function where(item: NamedResource): string {
  const dc = item.datacenter?.code ?? item.datacenter?.name ?? item.datacenterCode ?? item.datacenterName;
  return dc ? `  ${dc}` : '';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

/** Case-insensitive substring test that treats a missing field as no match. */
export function includesFold(haystack: string | undefined, needle: string): boolean {
  return haystack?.toLowerCase().includes(needle) ?? false;
}

/** Fails the command with a "not found" message and the available choices, if any. */
export function notFound(label: string, needle: string, choices: string[]): never {
  printError(`${label} not found: "${needle}"`);
  if (choices.length > 0) {
    console.error('Available:');
    for (const c of choices) console.error(`  ${c}`);
  }
  fail();
}

export function ambiguous(label: string, needle: string, choices: string[]): never {
  printError(`Ambiguous ${label} "${needle}". Did you mean one of:`);
  for (const c of choices) console.error(`  ${c}`);
  fail();
}

export async function resolveId(
  nameOrId: string,
  listPath: string,
  label: string,
  nameField: 'name' | 'label' = 'name',
): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  let res;
  try {
    res = await get<NamedResource[]>(listPath, { search: nameOrId, limit: 25 });
  } catch (err) {
    handleError(err);
  }

  const items = Array.isArray(res.data) ? res.data : [];
  const matches = items.filter((item) => {
    const n = item[nameField] ?? '';
    return n.toLowerCase() === nameOrId.toLowerCase();
  });

  if (matches.length === 1) {
    return matches[0].id ?? nameOrId;
  }

  if (matches.length > 1) {
    printError(`Ambiguous ${label} name "${nameOrId}". Multiple matches found. Use UUID instead:`);
    for (const m of matches) {
      console.error(`  ${m.id}  ${m[nameField]}${where(m)}`);
    }
    fail();
  }

  const partial = items.filter((item) => {
    const n = item[nameField]?.toLowerCase() ?? '';
    return n.includes(nameOrId.toLowerCase());
  });

  if (partial.length === 1) {
    return partial[0].id ?? nameOrId;
  }

  if (partial.length > 1) {
    ambiguous(
      label,
      nameOrId,
      partial.map((m) => `${m.id}  ${m[nameField]}${where(m)}`),
    );
  }

  printError(`${label} not found: "${nameOrId}"`);
  fail();
}
