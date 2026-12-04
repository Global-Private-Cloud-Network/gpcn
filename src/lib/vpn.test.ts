// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  VPN_DEFAULTS,
  VPN_DH_GROUPS,
  VPN_ENCRYPTIONS,
  VPN_IKE_VERSIONS,
  VPN_INTEGRITIES,
  generatePsk,
  ipv4ToInt,
  isPublicPeerAddress,
  isValidPsk,
  parseDhGroupFor,
  parseEncryption,
  parseIkeVersion,
  parseIntegrity,
  parseLifetimeFor,
  parsePeerAddress,
  parsePeerCidr,
  parseYesNo,
  PSK_ALPHABET,
} from './vpn.js';
import { CliExit } from './exit.js';
import { collectValue } from './options.js';

/**
 * The VPN vocabulary and the parsers that hold a request to it.
 *
 * These run at parse time, before the action, which is the whole point of them:
 * a tunnel request carries a pre-shared key, and a refusal that arrives from the
 * API has already sent it. Each case below is a value the API does not accept.
 */

const said: string[] = [];

beforeEach(() => {
  said.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    said.push(a.map(String).join(' '));
  });
  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

/** Runs a parser expected to refuse, and returns what it said. */
function refusal(run: () => unknown): string {
  expect(run).toThrow(CliExit);
  return said.join('\n');
}

describe('the parameter vocabulary', () => {
  it('offers neither SHA-1 nor 3DES', () => {
    // Both are broken for this purpose. Asserted rather than assumed, because
    // the sets are copied from the API and a copy can be edited back.
    expect(VPN_INTEGRITIES).not.toContain('sha1');
    expect(VPN_ENCRYPTIONS.some((e) => e.includes('3des'))).toBe(false);
  });

  it('offers only the Diffie-Hellman groups every data center accepts', () => {
    // 2, 5 and 14, and the reason is capability rather than policy: some data
    // centers accept a narrower parameter set and store no other group.
    expect([...VPN_DH_GROUPS]).toEqual([2, 5, 14]);
  });

  it('defaults to the strongest of what is offered', () => {
    // A default that is not the strongest available would silently weaken every
    // tunnel nobody passed a flag to.
    expect(VPN_DEFAULTS.encryption).toBe('aes256');
    expect(VPN_DEFAULTS.ikeVersion).toBe('v2');
    expect(VPN_DEFAULTS.dhGroup).toBe(14);
    expect(VPN_DEFAULTS.pfsGroup).toBe(14);
    expect(VPN_DEFAULTS.dpd).toBe(true);
    expect(VPN_IKE_VERSIONS[VPN_IKE_VERSIONS.length - 1]).toBe('v2');
  });
});

describe('enumerated parameters', () => {
  it('accepts what is offered, in any case', () => {
    expect(parseEncryption('AES256')).toBe('aes256');
    expect(parseIkeVersion('V2')).toBe('v2');
    expect(parseIntegrity('SHA512')).toBe('sha512');
  });

  it('names what is accepted when it refuses', () => {
    // "Invalid value" would leave the caller to find the list themselves.
    const message = refusal(() => parseEncryption('aes999'));
    expect(message).toMatch(/aes128, aes192, aes256/);
  });

  it('refuses sha1 rather than passing it to the API', () => {
    const message = refusal(() => parseIntegrity('sha1'));
    expect(message).toMatch(/sha256, sha384, sha512/);
  });
});

describe('Diffie-Hellman groups', () => {
  it('accepts 2, 5 and 14', () => {
    const parse = parseDhGroupFor('dh-group');
    expect(parse('2')).toBe(2);
    expect(parse('14')).toBe(14);
  });

  it('refuses a group the API does not take, naming the flag', () => {
    // 16 is a reasonable thing to ask for and is refused because the API takes
    // no such group rather than by policy, so the sentence has to name both the
    // flag and the set.
    const message = refusal(() => parseDhGroupFor('pfs-group')('16'));
    expect(message).toMatch(/--pfs-group/);
    expect(message).toMatch(/2, 5, 14/);
  });
});

describe('lifetimes', () => {
  it('accepts a whole number of minutes', () => {
    const parse = parseLifetimeFor('ike-lifetime');
    expect(parse('28800')).toBe(28800);
    expect(parse('60')).toBe(60);
    expect(parse('86400')).toBe(86400);
  });

  it('refuses a value that is not a multiple of 60, and says why', () => {
    // 3601 is not a whole number of minutes, so the API does not accept it. A
    // 422 for this arrives after the key has been sent.
    const message = refusal(() => parseLifetimeFor('ipsec-lifetime')('3601'));
    expect(message).toMatch(/multiple of 60/);
  });

  it('refuses a lifetime outside one minute to one day', () => {
    expect(refusal(() => parseLifetimeFor('ike-lifetime')('0'))).toMatch(/between 60 and 86400/);
    expect(refusal(() => parseLifetimeFor('ike-lifetime')('86460'))).toMatch(/between 60 and 86400/);
  });

  it('refuses something that is not a number at all', () => {
    expect(refusal(() => parseLifetimeFor('ike-lifetime')('8h'))).toMatch(/whole number of seconds/);
  });
});

describe('the peer address', () => {
  it('reads an address as a number, and refuses what is not one', () => {
    expect(ipv4ToInt('0.0.0.0')).toBe(0);
    expect(ipv4ToInt('255.255.255.255')).toBe(4294967295);
    expect(ipv4ToInt('203.0.113.7')).toBe(3405803783);
    expect(ipv4ToInt('203.0.113')).toBeNull();
    expect(ipv4ToInt('203.0.113.256')).toBeNull();
    expect(ipv4ToInt('203.0.113.07a')).toBeNull();
  });

  it('accepts a public address', () => {
    expect(parsePeerAddress('203.0.113.7')).toBe('203.0.113.7');
    expect(parsePeerAddress('8.8.8.8')).toBe('8.8.8.8');
  });

  it('admits the documentation ranges, which the examples and the suites use', () => {
    // The API admits them deliberately, so refusing them here would make every
    // documented example unrunnable.
    for (const address of ['192.0.2.1', '198.51.100.4', '203.0.113.9']) {
      expect(isPublicPeerAddress(address)).toBe(true);
    }
  });

  it('refuses every range a peer cannot be reached in', () => {
    for (const address of [
      '0.0.0.1',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '224.0.0.1',
      '240.0.0.1',
    ]) {
      expect(isPublicPeerAddress(address), address).toBe(false);
    }
  });

  it('stays inside a block rather than past the end of it', () => {
    // 172.16/12 ends at 172.31.255.255. A mask built with a shift instead of a
    // power read the boundary wrong, which would refuse a legitimate peer.
    expect(isPublicPeerAddress('172.32.0.1')).toBe(true);
    expect(isPublicPeerAddress('172.15.255.255')).toBe(true);
    expect(isPublicPeerAddress('11.0.0.1')).toBe(true);
    expect(isPublicPeerAddress('9.255.255.255')).toBe(true);
  });

  it('explains a LAN address rather than reporting a validation failure', () => {
    // The single value most often filled in from the wrong side of a NAT.
    const message = refusal(() => parsePeerAddress('192.168.1.1'));
    expect(message).toMatch(/not a public address/);
    expect(message).toMatch(/not its LAN address/);
  });
});

describe('peer networks', () => {
  it('accepts a CIDR and reports its parts', () => {
    expect(parsePeerCidr('192.168.10.0/24')).toEqual({ address: '192.168.10.0', prefix: 24 });
    expect(parsePeerCidr('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8 });
    expect(parsePeerCidr('203.0.113.7/32')).toEqual({ address: '203.0.113.7', prefix: 32 });
  });

  it('accepts host bits, because the platform rewrites them', () => {
    // `192.168.10.7/24` is a valid way of saying `192.168.10.0/24`: the API
    // rewrites each entry to its network address and returns the rewritten
    // form, so refusing it here would be a second opinion about one input.
    expect(parsePeerCidr('192.168.10.7/24')).toEqual({ address: '192.168.10.7', prefix: 24 });
  });

  it('refuses a prefix outside /8 to /32', () => {
    expect(refusal(() => parsePeerCidr('192.168.0.0/4'))).toMatch(/between \/8 and \/32/);
    expect(refusal(() => parsePeerCidr('192.168.0.0/33'))).toMatch(/between \/8 and \/32/);
  });

  it('refuses a value with no prefix, or with two', () => {
    expect(refusal(() => parsePeerCidr('192.168.10.0'))).toMatch(/Give an IPv4 CIDR/);
    expect(refusal(() => parsePeerCidr('192.168.10.0/24/8'))).toMatch(/Give an IPv4 CIDR/);
  });

  it('refuses an address that is not IPv4, naming it', () => {
    expect(refusal(() => parsePeerCidr('nope/24'))).toMatch(/"nope" is not an IPv4 address/);
  });

  it('collects one flag per network, in the order given', () => {
    let acc: string[] = [];
    acc = collectValue('192.168.10.0/24', acc);
    acc = collectValue('192.168.11.0/24', acc);
    expect(acc).toEqual(['192.168.10.0/24', '192.168.11.0/24']);
  });
});

describe('a yes/no flag', () => {
  it('reads the obvious spellings as booleans', () => {
    const parse = parseYesNo('dpd');
    for (const yes of ['yes', 'Y', 'true', 'on', '1']) expect(parse(yes), yes).toBe(true);
    for (const no of ['no', 'N', 'false', 'off', '0']) expect(parse(no), no).toBe(false);
  });

  it('returns a boolean, not a formatted string', () => {
    // The formatter in flags.ts turns a boolean INTO yes/no/em-dash for a
    // table. Used as an option parser, it sends the em dash to the API as the
    // value of dpd, which the strict schema refuses.
    expect(parseYesNo('dpd')('no')).toBe(false);
    expect(typeof parseYesNo('dpd')('yes')).toBe('boolean');
  });

  it('refuses anything else rather than guessing', () => {
    expect(refusal(() => parseYesNo('dpd')('maybe'))).toMatch(/Use yes or no/);
  });
});

describe('the pre-shared key', () => {
  it('accepts a key inside the rule', () => {
    expect(isValidPsk('abcdefghijklmnop')).toBe(true);
    expect(isValidPsk('A'.repeat(64))).toBe(true);
    expect(isValidPsk('with-punctuation.+=_-')).toBe(true);
  });

  it('refuses one too short or too long', () => {
    expect(isValidPsk('A'.repeat(15))).toBe(false);
    expect(isValidPsk('A'.repeat(65))).toBe(false);
  });

  it('refuses a double quote and a backslash', () => {
    // Either character breaks the tunnel rather than being refused.
    expect(isValidPsk('abcdefghijkl"mno')).toBe(false);
    expect(isValidPsk('abcdefghijkl' + String.fromCharCode(92) + 'mno')).toBe(false);
  });

  it('refuses whitespace and anything outside printable ASCII', () => {
    expect(isValidPsk('abcdefgh ijklmnop')).toBe(false);
    expect(isValidPsk('abcdefghijklmno' + String.fromCharCode(9))).toBe(false);
    expect(isValidPsk('abcdefghijklmnoé')).toBe(false);
    expect(isValidPsk('abcdefghijklmno' + String.fromCharCode(127))).toBe(false);
  });

  it('generates a key the rule accepts', () => {
    for (let i = 0; i < 200; i++) {
      const psk = generatePsk();
      expect(isValidPsk(psk), psk).toBe(true);
      expect(psk).toHaveLength(48);
    }
  });

  it('generates a key that survives a shell and a config file', () => {
    // The alphabet leaves out every character that would need quoting, so a
    // generated key can be pasted into another vendor's web form, an
    // environment variable or a config file without anyone thinking about it.
    const shellMeta = ['$', '`', '"', "'", String.fromCharCode(92), ';', '&', '|', '<', '>', '(', ')', ' ', '!', '#'];
    for (let i = 0; i < 100; i++) {
      const psk = generatePsk();
      for (const ch of shellMeta) expect(psk.includes(ch), `${ch} in ${psk}`).toBe(false);
    }
  });

  it('draws every character of its alphabet, rather than favoring the first few', () => {
    // Rejection sampling, not a modulo of each byte: a modulo would make the
    // first `256 % 67` characters likelier. Over this many draws every
    // character should appear, and a biased generator still passes that — so
    // the spread is what is asserted, not merely the coverage.
    const counts = new Map<string, number>();
    const draws = 400;
    for (let i = 0; i < draws; i++) {
      for (const ch of generatePsk()) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    // Every character of the alphabet, read off the alphabet itself rather
    // than counted by hand: it is 67, and a hand count is easy to get wrong.
    expect(counts.size).toBe(PSK_ALPHABET.length);
    const frequencies = [...counts.values()];
    const expected = (draws * 48) / PSK_ALPHABET.length;
    // Generous, because this is a random draw and a flaky test is worse than a
    // loose one: a modulo bias would make the favored characters about 1.4x
    // the rest (256 % 67 = 55 of them), which this still catches.
    for (const n of frequencies) expect(n).toBeGreaterThan(expected * 0.6);
    for (const n of frequencies) expect(n).toBeLessThan(expected * 1.4);
  });

  it('does not repeat itself', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(generatePsk());
    expect(seen.size).toBe(500);
  });
});

describe('the defaults and the enums against the committed spec', () => {
  /**
   * The module doc says "the contract test holds the two together", and this
   * is that test: every assertion above compares a default to a literal, which
   * agrees with itself whatever the platform does.
   *
   * The spec publishes a `default` and an `enum` for each of these on the
   * create body, so the claim can be made true rather than softened. A
   * platform that moves a default, or drops a group from an enum, reddens
   * here instead of being printed to a customer as the value their device
   * should carry.
   */
  const bodyOf = (which: 'create' | 'update'): Record<string, { default?: unknown; enum?: unknown[] }> => {
    const spec = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '..', '..', 'spec', 'gpcn-openapi.json'), 'utf8'),
    ) as {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content: Record<
                string,
                { schema: { properties?: Record<string, { default?: unknown; enum?: unknown[] }> } }
              >;
            };
          }
        >
      >;
    };
    const op =
      which === 'create'
        ? spec.paths['/resource/vpcs/{id}/vpn-connections'].post
        : spec.paths['/resource/vpcs/{id}/vpn-connections/{connectionId}'].put;
    return op.requestBody?.content['application/json'].schema.properties ?? {};
  };

  it('fills a left-out parameter with what the API says it will', () => {
    const props = bodyOf('create');

    expect(VPN_DEFAULTS.ikeVersion).toBe(props.ikeVersion.default);
    expect(VPN_DEFAULTS.encryption).toBe(props.encryption.default);
    expect(VPN_DEFAULTS.integrity).toBe(props.integrity.default);
    expect(VPN_DEFAULTS.dhGroup).toBe(props.dhGroup.default);
    expect(VPN_DEFAULTS.pfsGroup).toBe(props.pfsGroup.default);
    expect(VPN_DEFAULTS.ikeLifetimeSeconds).toBe(props.ikeLifetimeSeconds.default);
    expect(VPN_DEFAULTS.ipsecLifetimeSeconds).toBe(props.ipsecLifetimeSeconds.default);
    expect(VPN_DEFAULTS.dpd).toBe(props.dpd.default);
  });

  it('offers exactly the values the API accepts', () => {
    const props = bodyOf('create');

    expect([...VPN_IKE_VERSIONS].sort()).toEqual([...(props.ikeVersion.enum ?? [])].sort());
    expect([...VPN_ENCRYPTIONS].sort()).toEqual([...(props.encryption.enum ?? [])].sort());
    expect([...VPN_INTEGRITIES].sort()).toEqual([...(props.integrity.enum ?? [])].sort());
    expect([...VPN_DH_GROUPS].sort()).toEqual([...(props.dhGroup.enum ?? [])].sort());
    expect([...VPN_DH_GROUPS].sort()).toEqual([...(props.pfsGroup.enum ?? [])].sort());
  });
});

describe('the update body accepts the same values as the create body', () => {
  it('offers the same enums on both verbs', () => {
    // The guard read the create body only, so a platform that narrowed the
    // update's enum would leave the CLI sending a value only one verb takes.
    const spec = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '..', '..', 'spec', 'gpcn-openapi.json'), 'utf8'),
    ) as {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content: Record<string, { schema: { properties?: Record<string, { enum?: unknown[] }> } }>;
            };
          }
        >
      >;
    };
    const create = spec.paths['/resource/vpcs/{id}/vpn-connections'].post.requestBody?.content['application/json']
      .schema.properties as Record<string, { enum?: unknown[] }>;
    const update = spec.paths['/resource/vpcs/{id}/vpn-connections/{connectionId}'].put.requestBody?.content[
      'application/json'
    ].schema.properties as Record<string, { enum?: unknown[] }>;

    for (const field of ['ikeVersion', 'encryption', 'integrity', 'dhGroup', 'pfsGroup']) {
      const sorted = (from: Record<string, { enum?: unknown[] }>): unknown[] => [...(from[field].enum ?? [])].sort();
      expect(sorted(update), field).toEqual(sorted(create));
    }
  });
});
