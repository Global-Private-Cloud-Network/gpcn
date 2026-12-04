// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Run through the real program: the root's tenant option is recognised
// wherever it appears on the line, so a command that declares an option of the
// same name never receives it. Only the whole tree shows which one wins.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const home = mkdtempSync(path.join(tmpdir(), 'gpcn-home-'));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => home }, homedir: () => home };
});

const get = vi.fn();
const put = vi.fn();

vi.mock('../api/client.js', async () => {
  const actual = await vi.importActual<typeof import('../api/client.js')>('../api/client.js');
  return {
    ...actual,
    get: (...args: unknown[]) => get(...args),
    put: (...args: unknown[]) => put(...args),
  };
});

const { buildProgram } = await import('../program.js');

const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

async function run(argv: string[]): Promise<void> {
  const program = buildProgram('0.0.0-test');
  program.exitOverride();
  await program.parseAsync(['node', 'gpcn', ...argv]);
}

beforeEach(() => {
  mkdirSync(path.join(home, '.config', 'gpcn'), { recursive: true });
  get.mockReset();
  put.mockReset();
  get.mockImplementation((requestPath: string) =>
    Promise.resolve(
      requestPath === 'users'
        ? { success: true, data: [{ id: USER_ID, email: 'u' }] }
        : { success: true, data: { entityName: 'Example', month: '2026-09' } },
    ),
  );
  put.mockResolvedValue({ success: true, data: {} });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  // The root hook exports the option for the rest of the process.
  delete process.env.GPCN_TENANT_ID;
  process.exitCode = 0;
});

describe('user update --move-to', () => {
  it('sends the move in the body', async () => {
    await run(['user', 'update', 'u', '--move-to', 'E1']);

    expect(put).toHaveBeenCalledWith(`users/${USER_ID}`, { entityId: 'E1' });
  });
});

describe('metrics under the root tenant option', () => {
  it('scopes usage to the tenant the root option names', async () => {
    await run(['--tenant', 'E1', 'metrics', 'usage']);

    expect(get).toHaveBeenCalledWith('metrics/entity/E1/usage', {});
  });
});
