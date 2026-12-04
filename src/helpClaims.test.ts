// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { readFileSync } from 'fs';
import { buildProgram } from './program.js';
import { seeAlsoFor } from './help/helpLinks.js';

/**
 * What the help says the platform does, held against what it does.
 *
 * Most cases here are sentences the help prints about what the API does, and
 * three of them describe a destructive command: whether role delete is refused
 * while anyone holds the role, whether an attached volume blocks vm delete, and
 * what an invitee can do before a role is assigned. A reader misled on any of
 * those is wrong about who can reach what, which is the one kind of help
 * defect worth a test of its own — a restated flag name is merely useless.
 *
 * These assert the claim, not the wording, so a rewrite is free and a reversal
 * is not. The API behavior each one rests on is in the comment at its call
 * site.
 */

const program = buildProgram('0.0.0-test');

const all: { cmd: Command; path: string }[] = [];
const walk = (command: Command, path: string): void => {
  for (const child of command.commands) {
    if (child.name() === 'help') continue;
    const childPath = path ? `${path} ${child.name()}` : child.name();
    all.push({ cmd: child, path: childPath });
    walk(child, childPath);
  }
};
walk(program, '');

/**
 * A command's help with every run of whitespace collapsed.
 *
 * Commander wraps to the terminal width, so a sentence this file asserts on is
 * routinely split across two lines with the second one indented. Matching the
 * raw render makes a passing test a matter of how long the surrounding flags
 * happen to be.
 */
const helpOf = (path: string): string => {
  const found = all.find((c) => c.path === path);
  if (!found) throw new Error(`no such command: ${path}`);
  return found.cmd.helpInformation().replace(/\s+/g, ' ');
};

const README = readFileSync('README.md', 'utf8');

/** A README section, up to the next heading of the same level. */
function readmeSection(heading: string): string {
  const start = README.indexOf(heading);
  expect(start, `README section ${heading}`).toBeGreaterThan(-1);
  const rest = README.slice(start + heading.length);
  const end = rest.indexOf('\n### ');
  return end === -1 ? rest : rest.slice(0, end);
}

/** The place in this repository a reader learns about tunnels. */
const vpnDocuments: [string, () => string][] = [
  ['the README VPN section', () => readmeSection('### Site-to-site VPN')],
];

describe('claims about destructive commands', () => {
  it('role delete does not promise a refusal the API never makes', () => {
    // The API removes the role from every user that holds it and then deletes
    // the role. It refuses only for 404, tenant access, permission and
    // system-role: there is no holder check.
    const help = helpOf('role delete');

    // Narrower than /refused/, because the <role> glossary entry legitimately
    // says an ambiguous name is refused with the candidates.
    expect(help).not.toMatch(/refused while|no user may still hold|still holds it/i);
    expect(help).toMatch(/loses it|removes? it|taken away/i);
  });

  it('vm delete says an attached volume refuses the delete', () => {
    // An attached volume refuses the delete.
    const reasons = seeAlsoFor('vm delete').map(([, reason]) => reason);

    expect(reasons.join(' ')).not.toMatch(/blocks nothing/i);
    expect(reasons.join(' ')).toMatch(/detach/i);
  });

  it('user invite names the role an invitation lands with', () => {
    // An invite with no --role is given tenant-viewer, so it is read access
    // across the tenant rather than nothing.
    const help = helpOf('user invite');

    expect(help).toMatch(/tenant-viewer/);
    expect(help).not.toMatch(/do nothing until/i);

    const reasons = seeAlsoFor('user invite').map(([, reason]) => reason);
    expect(reasons.join(' ')).not.toMatch(/no role can sign in and do nothing/i);
  });
});

describe('what a tunnel does to the security groups', () => {
  // The API inserts an ingress rule for every peer CIDR into every group
  // bound to a live subnet, all protocols and all ports, and gates it on
  // vpc-nsg:update. The Cloud Console says so before the customer commits.
  for (const path of ['vpc vpn create', 'vpc vpn update']) {
    it(`${path} says the peer networks are admitted, and names the permission`, () => {
      const help = helpOf(path);

      expect(help).toMatch(/security group/i);
      expect(help).toMatch(/vpc-nsg:update/);
    });
  }

  it('subnet create says a subnet without --nsg is bound to the default group', () => {
    // `subnet create` binds the VPC's default group when --nsg is absent, so
    // there is no subnet without a security group to describe.
    const reasons = seeAlsoFor('vpc subnet create')
      .map(([, reason]) => reason)
      .join(' ');

    expect(reasons).toMatch(/without --nsg a subnet is bound to the default group/);
    expect(helpOf('vpc subnet create')).toMatch(/Without it the subnet is bound to the default group/);
  });

  it('the default security group is described as admitting nothing unless a tunnel admits its peers', () => {
    const sentence = /default security group admits[^.]*\./.exec(README);

    expect(sentence?.[0]).toMatch(/unless a VPN tunnel admits its peer networks/i);
  });
});

for (const [where, text] of vpnDocuments) {
  describe(`what ${where} says about a tunnel`, () => {
    it('says the peer networks are admitted into the security groups, and names the permission', () => {
      expect(text()).toMatch(/security group/i);
      expect(text()).toMatch(/vpc-nsg:update/);
    });

    it('sends the reader to the gateway for the address to dial', () => {
      expect(text()).toMatch(/vpc vpn gateway create/);
      expect(text()).toMatch(/vpc vpn gateway get/);
    });

    it('says a tunnel needs a gateway first', () => {
      expect(text()).toMatch(/VPN_GATEWAY_REQUIRED/);
    });
  });
}

describe('how a name is matched', () => {
  it('does not promise exact matching where the resolver takes a substring', () => {
    // resolveId falls back to a unique case-insensitive substring, so
    // `vm delete app` reaches app-01, and the help must not say otherwise.
    const help = helpOf('vm get');

    expect(help).not.toMatch(/matched exactly/);
    expect(help).toMatch(/containing what you type/);
  });

  it('keeps the exact promise where the resolver is exact', () => {
    // resolveNsgId and resolveVpnConnectionId compare the whole name.
    expect(helpOf('vpc nsg get')).toMatch(/matched exactly/);
    expect(helpOf('vpc vpn get')).toMatch(/matched exactly/);
  });

  it('does not render the glossary subject twice', () => {
    // resolved('User, by email address or ID') must not render
    // '... or ID name or ID. A name is matched exactly'.
    for (const path of ['user get', 'vpc nsg get', 'vpc subnet update', 'vpc vpn get']) {
      expect(helpOf(path), path).not.toMatch(/name or ID\.? name or ID/);
    }
  });

  it('says users are matched by email rather than by name', () => {
    expect(helpOf('user get')).toMatch(/email/i);
  });
});

describe('<key> means what the command takes', () => {
  it('config set describes a setting', () => {
    const help = helpOf('config set');

    expect(help).not.toMatch(/API key/);
    expect(help).toMatch(/apiKey, tenantId or baseUrl/);
  });

  for (const path of ['ssh-key get', 'ssh-key rename', 'ssh-key set-default', 'ssh-key delete']) {
    it(`${path} describes an SSH key`, () => {
      const help = helpOf(path);

      expect(help).toMatch(/SSH key/);
      expect(help).not.toMatch(/API key/);
    });
  }
});

describe('several arguments at once', () => {
  it('says they are all resolved before anything changes', () => {
    // Promise.all resolves every one up front, so one bad name stops the run
    // before the first change rather than part way through.
    expect(helpOf('user delete')).toMatch(/all are resolved before anything changes/);
    expect(helpOf('user delete')).not.toMatch(/as it is reached/);
  });
});

describe('the data center listing', () => {
  it('offers the VPN filter the docs promise', () => {
    const help = helpOf('dc');

    expect(help).toMatch(/--vpn/);
  });
});
