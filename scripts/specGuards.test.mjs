// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { hostResidue, internalTags, recordedSource } from './specGuards.mjs';

/**
 * The two rules that decide whether a pre-release spec is safe to commit.
 *
 * They live here because `refresh-spec.mjs` picks a URL, fetches and writes at
 * module scope, so nothing there can be reached without going to the network.
 * Each case below is a shape that must not be written through.
 */

const PRODUCTION = 'https://api.gpcn.com/v1';
const PRE_RELEASE = 'https://api.pre.example.test/v1/swagger/swagger.json';

describe('the host a pre-release spec must not carry', () => {
  it('finds it in a description, not only in the servers block', () => {
    // Scrubbing `servers` covers where a host is meant to sit and nothing else.
    const doc = JSON.stringify({ info: { description: 'Try https://api.pre.example.test/v1/health' } });
    expect(hostResidue(doc, PRE_RELEASE, PRODUCTION)).toBe('api.pre.example.test');
  });

  it('finds it spelled with different case or a port', () => {
    // The same leak, and an exact match reads both as clean.
    expect(hostResidue(JSON.stringify({ x: 'API.PRE.EXAMPLE.TEST' }), PRE_RELEASE, PRODUCTION)).toBe(
      'api.pre.example.test',
    );
    expect(hostResidue(JSON.stringify({ x: 'api.pre.example.test:8443' }), PRE_RELEASE, PRODUCTION)).toBe(
      'api.pre.example.test',
    );
  });

  it('reads a source URL that carries a port as the same host', () => {
    // The other side of the port case above, and the one that pins the
    // comparison itself: with `.host` in place of `.hostname` the source
    // reads as 'api.pre.example.test:8443', which no document carrying the
    // bare host contains, so the leak below is written through.
    const doc = JSON.stringify({ x: 'https://api.pre.example.test/v1' });
    expect(hostResidue(doc, 'https://api.pre.example.test:8443/v1/swagger/swagger.json', PRODUCTION)).toBe(
      'api.pre.example.test',
    );
  });

  it('says nothing about a document that does not carry it', () => {
    // The other half: a rule that always refused would pass every case above.
    expect(hostResidue(JSON.stringify({ servers: [{ url: `${PRODUCTION}/` }] }), PRE_RELEASE, PRODUCTION)).toBeNull();
  });

  it('exempts production, whose host the scrubbed servers entry carries by design', () => {
    // An explicit production URL must not trip its own check.
    const doc = JSON.stringify({ servers: [{ url: `${PRODUCTION}/` }] });
    expect(hostResidue(doc, `${PRODUCTION}/swagger/swagger.json`, PRODUCTION)).toBeNull();
  });
});

describe('the internal tag bands a committed spec must not carry', () => {
  it('reads every place a tag is declared, not only the operations', () => {
    // A rule reading the operations alone writes a band named anywhere else
    // straight through.
    // An internal band on a path operation as well. Without one, the branch
    // that reads the operations is unpinned: deleting it leaves all of these
    // green.
    const spec = {
      paths: { '/a': { get: { tags: ['Virtual Machines', 'Alpha - Red'] } } },
      tags: [{ name: 'Alpha - Blue' }],
      'x-tagGroups': [{ tags: ['Beta - Green'] }],
      webhooks: { onThing: { post: { tags: ['Gamma - Black', 'Delta - Two Words', 'Two Words - Red'] } } },
    };
    expect(internalTags(spec)).toEqual([
      'Alpha - Blue',
      'Alpha - Red',
      'Beta - Green',
      'Delta - Two Words',
      'Gamma - Black',
      'Two Words - Red',
    ]);
  });

  it('finds a band nested below the places one is usually written', () => {
    // A callback is an operation inside an operation, and a rule that reads
    // only the four nestings a band is usually written in writes this one
    // straight through. The rule is that no internal band appears anywhere
    // in the document, so nesting must not decide the answer.
    const spec = {
      paths: {
        '/a': {
          get: {
            tags: ['Virtual Machines'],
            callbacks: { onEvent: { '{$request.body#/url}': { post: { tags: ['Alpha - White'] } } } },
          },
        },
      },
    };
    expect(internalTags(spec)).toEqual(['Alpha - White']);
  });

  it('ignores a band that is only illustrating a request body', () => {
    // The walk that finds the nested case reaches everything, including
    // sample values. An example showing what a caller might send is not the
    // document declaring that band, and refusing on one would block a
    // refresh over a string nobody can act on.
    const spec = {
      paths: {
        '/a': {
          post: {
            tags: ['Virtual Machines'],
            requestBody: {
              content: { 'application/json': { example: { tags: ['Alpha - Red'] } } },
            },
          },
        },
      },
    };
    expect(internalTags(spec)).toEqual([]);
  });

  it('says nothing about a spec carrying only customer bands', () => {
    const spec = {
      paths: { '/a': { get: { tags: ['Virtual Machines', 'Authentication - API Keys'] } } },
      tags: [{ name: 'Networking' }],
    };
    expect(internalTags(spec)).toEqual([]);
  });

  it('survives a spec that declares none of those keys', () => {
    expect(internalTags({})).toEqual([]);
  });
});

describe('what is written down as the source', () => {
  it('keeps the origin and path, and nothing else', () => {
    expect(recordedSource('https://api.gpcn.com/v1/swagger/swagger.json')).toBe(
      'https://api.gpcn.com/v1/swagger/swagger.json',
    );
  });

  it('drops credentials in the userinfo', () => {
    // A URL is a place to hide a secret, and this one is committed.
    const recorded = recordedSource('https://user:s3cret@api.gpcn.com/v1/swagger/swagger.json');
    expect(recorded).toBe('https://api.gpcn.com/v1/swagger/swagger.json');
    expect(recorded).not.toMatch(/s3cret/);
  });

  it('drops a token in the query and a fragment', () => {
    const recorded = recordedSource('https://api.gpcn.com/v1/swagger/swagger.json?token=TOK123#frag');
    expect(recorded).toBe('https://api.gpcn.com/v1/swagger/swagger.json');
    expect(recorded).not.toMatch(/TOK123/);
  });
});
