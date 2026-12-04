// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

// A profile with an active tenant: the case where the parameter goes out at all.
vi.mock('../lib/config.js', () => ({
  getActiveProfile: () => ({ apiKey: 'gpcn_test', baseUrl: 'https://api.test/v1', tenantId: 'tenant-1' }),
}));

const { apiRequest, acceptsTenantId, TENANT_SCOPED_OPERATIONS } = await import('./client.js');

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    text: () => Promise.resolve('{"success":true,"data":[]}'),
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The query string of the one request the call under test made. */
async function sentQuery(method: string, requestPath: string): Promise<URLSearchParams> {
  await apiRequest(method, requestPath);
  const url = new URL(String(fetchMock.mock.calls[0][0]));
  return url.searchParams;
}

describe('the active tenant on the wire', () => {
  it('is left off endpoints that validate their query strictly', async () => {
    // Every VPC and L2 listing answers an unrecognized query key with a 422.
    // Sending the tenant here fails the listing and every name lookup that
    // goes through one.
    expect((await sentQuery('GET', 'resource/vpcs')).has('entityId')).toBe(false);
  });

  it('is left off the resources whose tenant comes from the API key', async () => {
    expect((await sentQuery('GET', 'resource/virtual-machines')).has('entityId')).toBe(false);
  });

  it('is sent to an operation that declares it', async () => {
    expect((await sentQuery('GET', 'resource-groups')).get('entityId')).toBe('tenant-1');
  });

  it('is sent to a templated operation that declares it', async () => {
    expect((await sentQuery('DELETE', 'users/u-1/roles/tenant-user')).get('entityId')).toBe('tenant-1');
  });

  it('is sent to both reads that the single-user view renders roles from', async () => {
    // Stated as the property rather than as two separate calls: a Roles table
    // assembled from two scopes is a claim about who can reach what, and the
    // claim has to come from one tenant.
    for (const requestPath of ['users/u-1', 'users/u-1/roles']) {
      fetchMock.mockClear();
      expect((await sentQuery('GET', requestPath)).get('entityId'), requestPath).toBe('tenant-1');
    }
  });

  it('is sent to the groups read that the single-user view renders beside the roles', async () => {
    // The Resource groups section of the same view answers about a tenant too,
    // and it has to be the tenant the roles came from.
    expect((await sentQuery('GET', 'users/u-1/resource-groups')).get('entityId')).toBe('tenant-1');
  });

  it('is decided per method, not per path', async () => {
    // The spec declares it for GET and DELETE on a resource group, not POST.
    expect((await sentQuery('POST', 'resource-groups')).has('entityId')).toBe(false);
  });
});

describe('acceptsTenantId', () => {
  it('does not match a longer path that merely starts like a declared one', () => {
    expect(acceptsTenantId('GET', 'resource-groups/rg-1/members')).toBe(false);
  });
});

describe('the tenant-scoped list against the spec', () => {
  it('names exactly the operations the committed spec declares an entityId query parameter on', () => {
    // Held in both directions. A missing entry drops the tenant from a call
    // that honors it, which silently acts on the wrong tenant; an extra entry
    // sends a key that a strictly validated endpoint refuses.
    const spec = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '..', '..', 'spec', 'gpcn-openapi.json'), 'utf8'),
    ) as {
      paths: Record<string, Record<string, { parameters?: { in?: string; name?: string; $ref?: string }[] }>>;
      components?: { parameters?: Record<string, { in?: string; name?: string }> };
    };

    const declared: string[] = [];
    for (const [specPath, operations] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        const parameters = (operation.parameters ?? []).map((p) =>
          p.$ref ? (spec.components?.parameters?.[p.$ref.split('/').pop() ?? ''] ?? {}) : p,
        );
        if (parameters.some((p) => p.in === 'query' && p.name === 'entityId')) {
          declared.push(`${method.toUpperCase()} ${specPath.replace(/^\//, '')}`);
        }
      }
    }

    // Placeholder names differ between the spec and this list, and do not matter.
    const normalize = (ops: readonly string[]) => ops.map((op) => op.replace(/\{[^}]+\}/g, '{}')).sort();

    /**
     * Operations the spec declares but this list holds back. There are none.
     *
     * A tenant filter on `GET /users/{id}` cannot turn a working read into a
     * 404: access is checked before the filter is read, and the filter scopes
     * only the roles and the groups in the response.
     *
     * Leaving it off has a cost. The detail read falls back to the key's own
     * tenant while `users/{id}/roles` honors the profile's, so `user get`
     * would report a role scoped to a resource group of a tenant the caller
     * had not named, and the same user read two ways would give two
     * different role sets.
     */
    const PENDING: string[] = [];

    const missing = normalize(declared).filter((op) => !normalize(TENANT_SCOPED_OPERATIONS).includes(op));
    const extra = normalize(TENANT_SCOPED_OPERATIONS).filter((op) => !normalize(declared).includes(op));

    // An extra entry sends a key a strictly validated endpoint refuses, so that
    // half stays absolute.
    expect(extra).toEqual([]);
    expect(missing).toEqual(PENDING);
  });
});
