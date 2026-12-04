// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the role, user, SSH key, resource group and audit-log commands. The fixtures and the runner
// are shared through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import nodePath from 'path';
import {
  SSH_KEY_ID,
  CUSTOM_ROLE_ID,
  SYSTEM_ROLE_ID,
  USER_ID,
  OTHER_USER_ID,
  OTHER_SSH_KEY_ID,
  RESOURCE_GROUP_ID,
  OTHER_RESOURCE_GROUP_ID,
  getCalls,
  detailOverrides,
  logged,
  errors,
  printed,
  ApiErrorClass,
  post,
  put,
  del,
  patch,
  apiRequest,
  promptMock,
  routeGet,
  runner,
  expectWholeNumberRefusal,
  resetHarness,
  plainOutput,
} from '../testSupport/requestBodyHarness.js';

vi.mock('../lib/prompt.js', () => ({
  prompt: (...args: unknown[]) => promptMock(...args),
  // Commands close the reader when they have their answers, so the double
  // has to offer it. Without this the call throws and takes the command with
  // it, which reads as the command failing rather than the double lacking a
  // function.
  resetPromptReader: () => undefined,
}));

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: unknown) => {
    getCalls.push([path, params]);
    if (detailOverrides.has(path)) return Promise.resolve({ success: true, data: detailOverrides.get(path) });
    return Promise.resolve(routeGet(path));
  },
  post: (...args: unknown[]) => post(...args),
  put: (...args: unknown[]) => put(...args),
  del: (...args: unknown[]) => del(...args),
  patch: (...args: unknown[]) => patch(...args),
  apiRequest: (...args: unknown[]) => apiRequest(...args),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

vi.mock('../lib/upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/upload.js')>();
  return {
    ...actual,
    // Returns one uploaded part per pre-signed part, with an ETag shaped the
    // way the store reports them: quoted.
    runUpload: (args: { parts: { partNumber: number }[] }) =>
      Promise.resolve(args.parts.map((p) => ({ partNumber: p.partNumber, etag: `"etag-${p.partNumber}"` }))),
  };
});

const { registerRole } = await import('./role.js');
const { registerAuditLog } = await import('./auditlog.js');
const { registerUser } = await import('./user.js');
const { registerSshKey } = await import('./sshkey.js');
const { registerResourceGroup } = await import('./resourcegroup.js');

const run = runner([registerRole, registerAuditLog, registerUser, registerSshKey, registerResourceGroup]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('role create', () => {
  it('sends grants as resource/action objects, not strings', async () => {
    await run([
      'role',
      'create',
      '--name',
      'example-viewer',
      '--display-name',
      'Example Viewer',
      '--permission',
      'vm:read,vpc:read',
      '--permission',
      'volume:read',
    ]);

    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('roles');
    expect(body).toEqual({
      name: 'example-viewer',
      displayName: 'Example Viewer',
      permissions: [
        { resource: 'vm', action: 'read' },
        { resource: 'vpc', action: 'read' },
        { resource: 'volume', action: 'read' },
      ],
    });
  });

  it('omits permissions entirely rather than sending an empty array', async () => {
    await run(['role', 'create', '--name', 'x', '--display-name', 'X']);
    expect(post.mock.calls[0][1]).not.toHaveProperty('permissions');
  });

  it('rejects a grant that is not resource:action before calling anything', async () => {
    await expect(
      run(['role', 'create', '--name', 'x', '--display-name', 'X', '--permission', 'vmread']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('role update', () => {
  it('sends only the fields given', async () => {
    await run(['role', 'update', 'example-viewer', '--display-name', 'Renamed']);
    const [path, body] = put.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`roles/${CUSTOM_ROLE_ID}`);
    expect(body).toEqual({ displayName: 'Renamed' });
  });

  it('sends the full replacement set, since the API does not merge grants', async () => {
    await run(['role', 'update', 'example-viewer', '--permission', 'vm:read']);
    expect(put.mock.calls[0][1]).toEqual({ permissions: [{ resource: 'vm', action: 'read' }] });
  });

  it('refuses to modify a built-in role', async () => {
    // The platform sends isSystem as a boolean; a role that carries `true` is
    // built in, and an update would send a request the API will reject.
    await expect(run(['role', 'update', 'tenant-admin', '--display-name', 'Nope'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('refuses an update with nothing in it', async () => {
    await expect(run(['role', 'update', 'example-viewer'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('role delete', () => {
  it('deletes a custom role', async () => {
    await run(['role', 'delete', 'example-viewer', '--yes']);
    expect(del).toHaveBeenCalledWith(`roles/${CUSTOM_ROLE_ID}`);
  });

  it('refuses to delete a built-in role', async () => {
    await expect(run(['role', 'delete', 'tenant-admin', '--yes'])).rejects.toThrow();
    expect(del).not.toHaveBeenCalled();
  });
});

describe('audit-log events', () => {
  it('sends filters as flat query keys, not the nested filter[...] the resource endpoints take', async () => {
    // The two conventions live side by side in the same API. Nesting these
    // would be a 400 here rather than a silently unfiltered list — the louder
    // failure, but still the wrong request.
    await run(['audit-log', 'events', '--category', 'rbac', '--outcome', 'failure', '--after', '2026-08-01']);

    const [path, params] = getCalls.at(-1) as [string, Record<string, unknown>];
    expect(path).toBe('audit-logs/events');
    expect(params).toMatchObject({ category: 'rbac', outcome: 'failure', occurredAfter: '2026-08-01' });
    expect(params).not.toHaveProperty('filter');
  });

  it('sends the flag filters as the strings the enum accepts, not booleans', async () => {
    await run(['audit-log', 'events', '--privileged', '--data-exposure']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params.privilegedOnly).toBe('true');
    expect(params.dataExposureOnly).toBe('true');
  });

  it('omits the flag filters entirely when they are not asked for', async () => {
    // Sending `false` would filter to events that are not privileged, which is
    // a different question from "do not filter on this".
    await run(['audit-log', 'events']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params.privilegedOnly).toBeUndefined();
    expect(params.dataExposureOnly).toBeUndefined();
  });

  it('resolves an actor email to a user id', async () => {
    await run(['audit-log', 'events', '--actor', 'someone@example.com']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params.actorUserId).toBe(USER_ID);
  });
});

describe('audit-log retention', () => {
  it('sends the months the API enumerates', async () => {
    await run(['audit-log', 'retention', '--months', '24', '--yes']);
    expect(put).toHaveBeenCalledWith('audit-logs/retention', { retentionMonths: 24 });
  });

  it('refuses a period the API does not accept, before asking for confirmation', async () => {
    await expect(run(['audit-log', 'retention', '--months', '13', '--yes'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('refuses --months that is not a whole number, before any request', async () => {
    // `12` is an accepted period, so a value that reads as 12 once its stray
    // character is dropped would set the retention.
    await expectWholeNumberRefusal(run, ['audit-log', 'retention', '--months', '12x', '--yes'], 'months');
  });
});

describe('audit-log export create', () => {
  // An export is not a resource job: its create still answers a flat `jobId`,
  // where the resource writes the harness stubs by default answer `job.id`.
  beforeEach(() => {
    post.mockResolvedValue({ success: true, data: { jobId: 'job-1' } });
  });

  it('expands a bare date to midnight UTC, which this endpoint requires', async () => {
    // The events endpoint accepts YYYY-MM-DD; the export endpoint rejects it
    // and wants a full offset datetime.
    await run(['audit-log', 'export', 'create', '--start', '2026-08-01', '--end', '2026-08-02']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('audit-logs/exports');
    expect(body).toMatchObject({
      windowStart: '2026-08-01T00:00:00.000Z',
      windowEnd: '2026-08-02T00:00:00.000Z',
      format: 'jsonl_bundle',
    });
  });

  it('passes a full datetime through untouched', async () => {
    await run([
      'audit-log',
      'export',
      'create',
      '--start',
      '2026-08-01T09:30:00.000Z',
      '--end',
      '2026-08-02T00:00:00.000Z',
    ]);
    expect((post.mock.calls[0][1] as Record<string, unknown>).windowStart).toBe('2026-08-01T09:30:00.000Z');
  });

  it('nests the filters rather than sending them at the top level', async () => {
    await run([
      'audit-log',
      'export',
      'create',
      '--start',
      '2026-08-01',
      '--end',
      '2026-08-02',
      '--format',
      'pdf_summary',
      '--category',
      'rbac',
    ]);
    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body.filters).toEqual({ category: 'rbac' });
    expect(body).not.toHaveProperty('category');
  });

  it('omits filters entirely when none are given', async () => {
    await run(['audit-log', 'export', 'create', '--start', '2026-08-01', '--end', '2026-08-02']);
    expect(post.mock.calls[0][1]).not.toHaveProperty('filters');
  });

  it('rejects a format the API does not offer', async () => {
    await expect(
      run(['audit-log', 'export', 'create', '--start', '2026-08-01', '--end', '2026-08-02', '--format', 'csv']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('user invite', () => {
  it('sends role names, not role ids, and states the action', async () => {
    // roleNames is keyed by name; resolving a display name to a UUID and
    // sending that is rejected as an unknown role.
    await run([
      'user',
      'invite',
      '--email',
      'new@example.com',
      '--first-name',
      'New',
      '--last-name',
      'Person',
      '--role',
      'Tenant Administrator',
    ]);

    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('users');
    expect(body).toMatchObject({
      email: 'new@example.com',
      firstName: 'New',
      lastName: 'Person',
      action: 'invite',
      roleNames: ['tenant-admin'],
    });
  });

  it('omits roleNames and resourceGroupIds rather than sending empty arrays', async () => {
    await run(['user', 'invite', '--email', 'new@example.com', '--first-name', 'A', '--last-name', 'B']);
    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body).not.toHaveProperty('roleNames');
    expect(body).not.toHaveProperty('resourceGroupIds');
  });
});

describe('user list filters', () => {
  it('refuses a --limit that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['user', 'list', '--limit', '12x'], 'limit');
  });

  it('asks for role-less users with roleId=0, not the boolean shorthand', async () => {
    // noRole is accepted by validation and then dropped before it reaches the
    // query, so it returns every user instead of none. roleId=0 answers.
    await run(['user', 'list', '--no-role']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params.roleId).toBe('0');
    expect(params.noRole).toBeUndefined();
  });

  it('resolves a role name to an id when filtering by role', async () => {
    await run(['user', 'list', '--role', 'tenant-admin']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params.roleId).toBe(SYSTEM_ROLE_ID);
  });

  it('sends filters flat, as this endpoint expects', async () => {
    await run(['user', 'list', '--search', 'jane', '--deleted', 'only']);
    const params = getCalls.at(-1)?.[1] as Record<string, unknown>;
    expect(params).toMatchObject({ search: 'jane', deletedFilter: 'only' });
    expect(params).not.toHaveProperty('filter');
  });

  it('refuses a combination the API rejects, before making the call', async () => {
    await expect(run(['user', 'list', '--deleted', 'only', '--invite-status', 'pending'])).rejects.toThrow();
  });
});

describe('user role assignment', () => {
  it('accepts a role id, which is what role list prints', async () => {
    // The endpoint takes a name, so an id has to be turned into one, or the
    // id from `role list` comes back as 'Role not found' for an id that
    // plainly exists.
    await run(['user', 'assign-role', 'someone@example.com', '--role', CUSTOM_ROLE_ID]);
    const body = post.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({ roleName: 'example-viewer' });
  });

  it('assigns to one user through the per-user endpoint', async () => {
    await run(['user', 'assign-role', 'someone@example.com', '--role', 'tenant-admin']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`users/${USER_ID}/roles`);
    expect(body).toEqual({ roleName: 'tenant-admin' });
  });

  it('uses userIds for bulk assignment, where the sibling bulk calls use ids', async () => {
    // users/bulk/delete and users/bulk/resend-invite take `ids`; the two assign
    // endpoints on the same resource take `userIds`.
    await run(['user', 'assign-role', 'someone@example.com', OTHER_USER_ID, '--role', 'tenant-admin']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('users/bulk/assign-roles');
    expect(body).toEqual({ userIds: [USER_ID, OTHER_USER_ID], roleName: 'tenant-admin' });
  });

  it('refuses a scoped grant across several users, which the bulk body cannot express', async () => {
    await expect(
      run([
        'user',
        'assign-role',
        'someone@example.com',
        OTHER_USER_ID,
        '--role',
        'tenant-admin',
        '--resource-group',
        'example-group',
      ]),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('user assign-resource-group', () => {
  it('refuses a missing --resource-group before any request', async () => {
    // Commander names the flag and exits 1; nothing is read or sent.
    await expect(run(['user', 'assign-resource-group', 'someone@example.com'])).rejects.toMatchObject({
      code: 'commander.missingMandatoryOptionValue',
      exitCode: 1,
    });
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses an empty group list before any request', async () => {
    process.exitCode = 0;

    await expect(
      run(['user', 'assign-resource-group', 'someone@example.com', '--resource-group', ',']),
    ).rejects.toThrow();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      '--resource-group names no group: give at least one resource group ID or name.',
    );
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('user delete', () => {
  it('deletes one user directly', async () => {
    await run(['user', 'delete', 'someone@example.com', '--yes']);
    expect(del).toHaveBeenCalledWith(`users/${USER_ID}`);
    expect(post).not.toHaveBeenCalled();
  });

  it('routes several through bulk delete under an ids key', async () => {
    await run(['user', 'delete', 'someone@example.com', OTHER_USER_ID, '--yes']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('users/bulk/delete');
    expect(body).toEqual({ ids: [USER_ID, OTHER_USER_ID] });
  });
});

describe('bulk result reporting', () => {
  it('reads the results/summary shape the assign endpoints answer with', async () => {
    // Reading only the succeeded/failed shape reports a successful bulk
    // assignment as having done nothing.
    post.mockResolvedValue({
      success: true,
      data: { results: [{ id: USER_ID, success: true }], summary: { total: 1, succeeded: 1, failed: 0 } },
    });
    await run(['user', 'assign-role', 'someone@example.com', OTHER_USER_ID, '--role', 'tenant-admin']);
    expect(printed().join('\n')).toMatch(/1 user\(s\) granted/);
  });

  it('exits non-zero on partial failure rather than reporting success', async () => {
    post.mockResolvedValue({
      success: true,
      data: {
        results: [
          { id: USER_ID, success: true },
          { id: OTHER_USER_ID, success: false, error: 'User not found' },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      },
    });
    await expect(
      run(['user', 'assign-role', 'someone@example.com', OTHER_USER_ID, '--role', 'tenant-admin']),
    ).rejects.toThrow();
  });
});

describe('ssh-key', () => {
  it('refuses a list --page that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['ssh-key', 'list', '--page', '12x'], 'page');
  });

  it('deletes several keys with a DELETE that carries a body', async () => {
    // Unusual: every other bulk route is a POST. del() takes query parameters
    // rather than a payload, so this one goes through apiRequest.
    await run(['ssh-key', 'delete', SSH_KEY_ID, OTHER_SSH_KEY_ID, '--yes']);
    const [method, path, body] = apiRequest.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(method).toBe('DELETE');
    expect(path).toBe('resource/ssh-keys/bulk/delete');
    expect(body).toEqual({ ids: [SSH_KEY_ID, OTHER_SSH_KEY_ID] });
  });

  it('never puts a generated private key in the JSON output', async () => {
    // --generate answers with the private key in the body. The table path
    // already writes it to a 0600 file rather than echoing it; emitting the
    // response as-is under --output json would undo that entirely, and into a
    // pipe or a CI log at that. The caller gets the path instead.
    const secret = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----';
    post.mockResolvedValueOnce({
      success: true,
      data: { id: SSH_KEY_ID, name: 'generated-key', privateKey: secret },
    });
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-sshkey-'));
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      await run([
        'ssh-key',
        'create',
        '--name',
        'generated-key',
        '--generate',
        '--algorithm',
        'ed25519',
        '--output',
        'json',
      ]);
    } finally {
      process.chdir(cwd);
    }
    const out = logged.join('\n');
    expect(out).not.toContain('FAKEKEYMATERIAL');
    expect(out).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    const doc = JSON.parse(out);
    expect(doc).not.toHaveProperty('privateKey');
    expect(doc.privateKeyFile).toMatch(/generated-key\.pem$/);
    expect(doc.id).toBe(SSH_KEY_ID);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a generated key file in the working directory whatever the name says', async () => {
    // `--name ../../x` must not resolve to a .pem outside the directory the
    // command was run in. The key name is the platform's business; the file
    // name is the base name of it, and nothing more.
    post.mockResolvedValueOnce({
      success: true,
      data: { id: SSH_KEY_ID, name: '../escapee', privateKey: 'PEM\n' },
    });
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-sshkey-'));
    const inner = nodePath.join(dir, 'inner');
    mkdirSync(inner);
    const cwd = process.cwd();
    try {
      process.chdir(inner);
      await run([
        'ssh-key',
        'create',
        '--name',
        '../escapee',
        '--generate',
        '--algorithm',
        'ed25519',
        '--output',
        'json',
      ]);
    } finally {
      process.chdir(cwd);
    }
    const doc = JSON.parse(logged.join('\n'));
    expect(nodePath.dirname(doc.privateKeyFile)).toBe(nodePath.resolve(inner));
    expect(existsSync(nodePath.join(inner, 'escapee.pem'))).toBe(true);
    expect(existsSync(nodePath.join(dir, 'escapee.pem'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('renames through PUT with just the name', async () => {
    await run(['ssh-key', 'rename', SSH_KEY_ID, '--name', 'new-name']);
    const [path, body] = put.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`resource/ssh-keys/${SSH_KEY_ID}`);
    expect(body).toEqual({ name: 'new-name' });
  });

  it('sets the default through PATCH, which is a different verb from rename', async () => {
    await run(['ssh-key', 'set-default', SSH_KEY_ID]);
    const [path, body] = patch.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`resource/ssh-keys/${SSH_KEY_ID}`);
    expect(body).toEqual({ isDefault: true });
  });

  it('refuses an unknown --output before the key pair is minted', async () => {
    // Run between the POST that mints the pair and the writeSecretFile that
    // saves it, getOutputFormat's refusal of a typo would register the key on
    // the platform and discard the private half — which is returned exactly
    // once and never retained, leaving the registered key permanently
    // unusable.
    await expect(
      run(['ssh-key', 'create', '--name', 'gk', '--generate', '--algorithm', 'ed25519', '--output', 'xml']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('resource-group membership', () => {
  it('adds one user to one group through the per-group endpoint', async () => {
    await run(['resource-group', 'add-member', 'example-group', '--user', 'someone@example.com']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`resource-groups/${RESOURCE_GROUP_ID}/members`);
    expect(body).toEqual({ userId: USER_ID });
  });

  it('add-member refuses an empty user list before reading anything', async () => {
    process.exitCode = 0;

    await expect(run(['resource-group', 'add-member', 'example-group', '--user', ','])).rejects.toThrow();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('--user names no one: give at least one user ID or email address.');
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('crosses users with groups through the bulk endpoint', async () => {
    await run([
      'resource-group',
      'add-member',
      'example-group',
      OTHER_RESOURCE_GROUP_ID,
      '--user',
      'someone@example.com',
    ]);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource-groups/bulk/add-members');
    expect(body).toEqual({ userIds: [USER_ID], resourceGroupIds: [RESOURCE_GROUP_ID, OTHER_RESOURCE_GROUP_ID] });
  });

  /** Two groups and two users, one of each by name so both resolvers read. */
  const removeTwoByTwo = [
    'resource-group',
    'remove-member',
    'example-group',
    OTHER_RESOURCE_GROUP_ID,
    '--user',
    'someone@example.com',
    '--user',
    OTHER_USER_ID,
    '--yes',
  ];

  it('removes each named user from each named group, one request per pair', async () => {
    // How many reads had been made when each removal went out.
    const readsBefore: number[] = [];
    del.mockImplementation(() => {
      readsBefore.push(getCalls.length);
      return Promise.resolve({ success: true });
    });

    await run(removeTwoByTwo);

    expect(del.mock.calls.map(([path]) => path)).toEqual([
      `resource-groups/${RESOURCE_GROUP_ID}/members/${USER_ID}`,
      `resource-groups/${RESOURCE_GROUP_ID}/members/${OTHER_USER_ID}`,
      `resource-groups/${OTHER_RESOURCE_GROUP_ID}/members/${USER_ID}`,
      `resource-groups/${OTHER_RESOURCE_GROUP_ID}/members/${OTHER_USER_ID}`,
    ]);
    // Every name was resolved before the first removal, and nothing after.
    expect(getCalls.map(([path]) => path).sort()).toEqual(['resource-groups', 'users']);
    expect(readsBefore).toEqual([2, 2, 2, 2]);
    expect(printed().join('\n')).toContain(`Removed ${OTHER_USER_ID} from '${OTHER_RESOURCE_GROUP_ID}'.`);
  });

  it('remove-member refuses an empty user list before reading anything', async () => {
    process.exitCode = 0;

    await expect(run(['resource-group', 'remove-member', 'example-group', '--user', ',', '--yes'])).rejects.toThrow();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('--user names no one: give at least one user ID or email address.');
    expect(getCalls).toEqual([]);
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps going when one removal is refused and exits 1', async () => {
    process.exitCode = 0;
    del.mockImplementation((path: string) =>
      path === `resource-groups/${RESOURCE_GROUP_ID}/members/${OTHER_USER_ID}`
        ? Promise.reject(new ApiErrorClass(404, 'Member not found'))
        : Promise.resolve({ success: true }),
    );

    await expect(run(removeTwoByTwo)).rejects.toThrow();

    // The refusal is the second pair; the two after it still went out.
    expect(del).toHaveBeenCalledTimes(4);
    expect(errors.join('\n')).toContain(`Could not remove ${OTHER_USER_ID} from 'example-group': Member not found`);
    expect(printed().join('\n')).toContain(`Removed ${OTHER_USER_ID} from '${OTHER_RESOURCE_GROUP_ID}'.`);
    expect(process.exitCode).toBe(1);
  });
});

describe('role name matching', () => {
  it('matches a partial display name when the identifier does not contain it', async () => {
    // 'ample view' appears in the display name 'Example Viewer' but not in the
    // identifier 'example-viewer' as spelled (space vs hyphen). A ?? chain here
    // short-circuits on the name miss and never consults the display name.
    await run(['user', 'assign-role', 'someone@example.com', '--role', 'ample view']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`users/${USER_ID}/roles`);
    expect(body).toEqual({ roleName: 'example-viewer' });
  });
});

describe('user batch limits', () => {
  it('refuses a user batch larger than the API accepts, before calling', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await expect(run(['user', 'delete', ...many, '--yes'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });
});

describe('user me', () => {
  it('groups the permissions users/me carries by resource', async () => {
    await run(['user', 'me', '--permissions']);
    const lines = plainOutput().split('\n');
    expect(lines.some((l) => /^\W*vm\W/.test(l) && l.includes('create, read'))).toBe(true);
    expect(lines.some((l) => /^\W*volume\W/.test(l) && l.includes('read'))).toBe(true);
  });
});
