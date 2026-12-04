// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * What the ambiguity listing gives someone to choose on.
 *
 * A VPC or an L2 segment belongs to exactly one data center, and two of them
 * may share a name in different sites. A listing printing only the id and the
 * name, which are the two things that do not distinguish them, tells the
 * reader to pick with nothing to pick by.
 */

const get = vi.fn();

vi.mock('../api/client.js', () => ({
  get: (...args: unknown[]) => get(...args),
}));

vi.mock('./errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { resolveId } = await import('./resolve.js');
const { CliExit } = await import('./exit.js');

const errors: string[] = [];

beforeEach(() => {
  get.mockReset();
  errors.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '));
  });
  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('choosing between two resources of the same name', () => {
  it('names the data center each one is in', async () => {
    get.mockResolvedValue({
      success: true,
      data: [
        { id: 'vpc-chi', name: 'prod', datacenter: { code: 'CHI-1', name: 'Chicago 1' } },
        { id: 'vpc-mtl', name: 'prod', datacenter: { code: 'MTL-1', name: 'Montreal 1' } },
      ],
    });

    await expect(resolveId('prod', 'resource/vpcs', 'VPC')).rejects.toThrow(CliExit);

    const said = errors.join('\n');
    expect(said).toContain('CHI-1');
    expect(said).toContain('MTL-1');
    // Still names the ids, which is what the caller pastes back.
    expect(said).toContain('vpc-chi');
    expect(said).toContain('vpc-mtl');
  });

  it('reads a flat data center name, which is the shape the L2 listing sends', async () => {
    // The nested `datacenter: { code, name }` object is what the VPC listing
    // returns; the L2 segment listing names it flat instead. Both cases above
    // feed the nested shape, so the fallback that covers every L2 ambiguity
    // listing had nothing holding it and could be deleted unnoticed.
    get.mockResolvedValue({
      success: true,
      data: [
        { id: 'seg-chi', name: 'prod', datacenterName: 'Chicago 1' },
        { id: 'seg-mtl', name: 'prod', datacenterCode: 'MTL-1' },
      ],
    });

    await expect(resolveId('prod', 'resource/l2-segments', 'L2 segment')).rejects.toThrow(CliExit);

    const said = errors.join('\n');
    expect(said).toContain('Chicago 1');
    expect(said).toContain('MTL-1');
  });
  it('says nothing extra for a resource that has no data center', async () => {
    // Most listings carry none, and an empty column would be noise.
    get.mockResolvedValue({
      success: true,
      data: [
        { id: 'k1', name: 'shared' },
        { id: 'k2', name: 'shared' },
      ],
    });

    await expect(resolveId('shared', 'resource/ssh-keys', 'SSH key')).rejects.toThrow(CliExit);

    const said = errors.join('\n');
    expect(said).toContain('k1');
    expect(said).not.toMatch(/undefined|null/);
  });
});
