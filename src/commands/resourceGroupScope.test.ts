// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

/**
 * What the CLI says a role covers, and what a resource group holds.
 *
 * `GET /users` and `GET /users/{id}` both carry `resourceGroupName` on every
 * role, and only `GET /users/{id}/roles` omits it, so a scope column reading
 * that field there finds it always undefined and the grant falls through to
 * "the whole tenant" — the CLI telling an operator that a role confined to one
 * group reaches everything in the tenant. On the platform a user holding
 * `tenant-operator` in three different groups would render as three identical
 * rows all claiming tenant-wide reach.
 *
 * These tests render through the commands rather than against the helpers, so a
 * fix that corrects the helper and forgets a call site still fails.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_A = '22222222-2222-4222-8222-222222222222';
const GROUP_B = '33333333-3333-4333-8333-333333333333';
const GONE = '44444444-4444-4444-8444-444444444444';
const GROUP_EMPTY = '55555555-5555-4555-8555-555555555555';
const GRANTOR_ID = 'a6a9104d-2e70-4fc2-aa52-72dde0b6e54e';

const ApiErrorClass = vi.hoisted(
  () =>
    class ApiError extends Error {
      constructor(
        public status: number,
        message: string,
      ) {
        super(message);
        this.name = 'ApiError';
      }
    },
);

/** Set by a test to make the group listing fail, as a caller without rights sees it. */
let groupsUnreadable = false;

/** Set by a test to make the roles endpoint refuse, as a caller without role:read sees it. */
let rolesUnreadable = false;
/** Pages of members the detail reports, so both sides of the count are run. */
let detailMemberPages = 1;
/** Fields a test lays over the L2 segment detail, to pose a parked or held segment. */
let segmentDetailExtra: Record<string, unknown> = {};

const GROUPS = [
  {
    id: GROUP_A,
    name: 'QA Testing',
    description: null,
    isDefault: false,
    userCount: 2,
    vmCount: 1,
    resourceCounts: { virtualMachines: 1, gpuVirtualMachines: 0, volumes: 0, vpcs: 0, l2Segments: 0 },
    createdAt: '2026-10-12T14:24:06.000Z',
  },
  {
    id: GROUP_B,
    name: 'Default',
    description: null,
    isDefault: true,
    userCount: 17,
    vmCount: 18,
    // Every kind non-zero, so a swap between two of them cannot pass by
    // matching another zero.
    resourceCounts: { virtualMachines: 18, gpuVirtualMachines: 3, volumes: 7, vpcs: 9, l2Segments: 5 },
    createdAt: '2026-10-06T17:02:58.000Z',
  },
  {
    // The empty case the 'holds nothing' test names. Without it that branch
    // is never rendered.
    id: GROUP_EMPTY,
    name: 'Empty Group',
    description: null,
    isDefault: false,
    userCount: 0,
    vmCount: 0,
    resourceCounts: { virtualMachines: 0, gpuVirtualMachines: 0, volumes: 0, vpcs: 0, l2Segments: 0 },
    createdAt: '2026-10-12T14:24:06.000Z',
  },
];

/**
 * The roles as `GET /users/{id}/roles` sends them: the group id, no name.
 */
const ROLES = [
  {
    id: 'r1',
    name: 'tenant-viewer',
    displayName: 'Tenant Viewer',
    resourceGroupId: GROUP_A,
    grantSource: 'manual',
    grantedBy: { id: GRANTOR_ID, name: 'Grace Grantor' },
    grantedAt: '2026-10-01T14:30:00.000Z',
    grantedBySystem: false,
    grantedByProvider: false,
  },
  {
    id: 'r2',
    name: 'tenant-admin',
    displayName: 'Tenant Administrator',
    resourceGroupId: null,
    grantSource: 'manual',
    grantedBy: null,
    grantedAt: '2026-10-01T14:30:00.000Z',
    grantedBySystem: true,
    grantedByProvider: false,
  },
  {
    id: 'r3',
    name: 'tenant-operator',
    displayName: 'Tenant Operator',
    resourceGroupId: GONE,
    // A creator twin names the creator, who did not choose the grant.
    grantSource: 'creator_twin',
    grantedBy: { id: USER_ID, name: 'Jane D' },
    grantedAt: '2026-10-01T14:30:00.000Z',
    grantedBySystem: false,
    grantedByProvider: false,
  },
  {
    id: 'r4',
    name: 'tenant-user',
    displayName: 'Tenant User',
    resourceGroupId: null,
    grantSource: 'manual',
    grantedBy: null,
    grantedAt: '2026-10-01T14:30:00.000Z',
    grantedBySystem: false,
    grantedByProvider: true,
  },
  { id: 'r5', name: 'tenant-auditor', displayName: 'Tenant Auditor', resourceGroupId: null },
];

/**
 * The same roles as `GET /users` sends them, which is not the same shape.
 *
 * The listing sends `resourceGroupName` on every scoped role. A fixture
 * without it agrees with a CLI that ignores the field, so the suite cannot
 * see the listing losing a name it has been given.
 */
const ROLES_AS_LISTED = [
  { ...ROLES[0], resourceGroupName: 'QA Testing' },
  { ...ROLES[1], resourceGroupName: null },
  { ...ROLES[2], resourceGroupName: 'Retired Group' },
  { ...ROLES[3], resourceGroupName: null },
];

const GROUPED = {
  resourceGroupId: GROUP_B,
  resourceGroupName: 'Default',
};

function routeGet(path: string): unknown {
  if (path === 'resource/vpcs') {
    return {
      success: true,
      data: [{ id: 'v1', name: 'prod-vpc', cidr: '10.20.0.0/16', status: 'active', ...GROUPED }],
      meta: { total: 1 },
    };
  }
  if (path === 'resource/l2-segments') {
    return {
      success: true,
      data: [{ id: 's1', name: 'lab', datacenterName: 'Chicago 1', state: 'ready', ...GROUPED }],
      meta: { total: 1 },
    };
  }
  // The two details, which no test reached while one of them ran the listing
  // under a name promising the detail.
  if (path === 'resource/vpcs/v1') {
    return {
      success: true,
      data: {
        id: 'v1',
        name: 'prod-vpc',
        cidr: '10.20.0.0/16',
        status: 'active',
        datacenter: { code: 'CHI-1', name: 'Chicago 1' },
        subnetCount: 1,
        nsgCount: 1,
        publicIpCount: 0,
        deletion: {
          allowed: true,
          blockers: { subnets: 0, publicIps: 0, nsgs: 0 },
          inFlight: { subnets: 0, publicIps: 0, nsgs: 0 },
          removes: { subnets: 0, publicIps: 0, nsgs: 1 },
        },
        ...GROUPED,
      },
    };
  }
  if (path === 'resource/l2-segments/s1') {
    return {
      success: true,
      data: {
        id: 's1',
        name: 'lab',
        datacenterName: 'Chicago 1',
        state: 'ready',
        vlanId: 101,
        ...GROUPED,
        ...segmentDetailExtra,
      },
    };
  }
  if (path === 'resource-groups') {
    if (groupsUnreadable) throw new ApiErrorClass(403, 'Forbidden');
    return { success: true, data: GROUPS, meta: { total: GROUPS.length } };
  }
  if (path === `resource-groups/${GROUP_B}`) {
    return {
      success: true,
      data: {
        ...GROUPS[1],
        members: [
          {
            id: USER_ID,
            name: 'Jane',
            email: 'r@example.test',
            roles: [
              {
                name: 'tenant-operator',
                displayName: 'Tenant Operator',
                grantSource: ROLES[2].grantSource,
                grantedBy: ROLES[2].grantedBy,
                grantedAt: ROLES[2].grantedAt,
                grantedBySystem: ROLES[2].grantedBySystem,
                grantedByProvider: ROLES[2].grantedByProvider,
              },
              {
                name: 'tenant-viewer',
                displayName: 'Tenant Viewer',
                grantSource: ROLES[0].grantSource,
                grantedBy: ROLES[0].grantedBy,
                grantedAt: ROLES[0].grantedAt,
                grantedBySystem: ROLES[0].grantedBySystem,
                grantedByProvider: ROLES[0].grantedByProvider,
              },
            ],
          },
        ],
        totalPages: detailMemberPages,
      },
    };
  }
  if (path === 'users') {
    return {
      success: true,
      data: [{ id: USER_ID, firstName: 'Jane', lastName: 'D', email: 'r@example.test', roles: ROLES_AS_LISTED }],
      meta: { total: 1 },
    };
  }
  if (path === `users/${USER_ID}/roles`) {
    if (rolesUnreadable) throw new ApiErrorClass(403, 'Forbidden');
    return { success: true, data: ROLES };
  }
  if (path === `users/${USER_ID}/resource-groups`) return { success: true, data: [GROUPS[0]] };
  // The detail names the group the same way the listing does: both send
  // `resourceGroupName`, and only `users/{id}/roles` omits it.
  if (path === `users/${USER_ID}`)
    return { success: true, data: { id: USER_ID, email: 'r@example.test', roles: ROLES_AS_LISTED } };
  return { success: true, data: [] };
}

/** Every path the commands read, so a test can assert a request was not made. */
const getCalls: string[] = [];
/** The query each read carried, so a paginated route can be checked for its limit. */
const getParams: Record<string, unknown>[] = [];

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: Record<string, unknown>) =>
    Promise.resolve().then(() => {
      getCalls.push(path);
      getParams.push({ path, ...(params ?? {}) });
      return routeGet(path);
    }),
  post: () => Promise.resolve({ success: true, data: {} }),
  put: () => Promise.resolve({ success: true, data: {} }),
  del: () => Promise.resolve({ success: true, data: {} }),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerUser } = await import('./user.js');
const { registerResourceGroup } = await import('./resourcegroup.js');
const { registerVpc } = await import('./vpc.js');
const { registerL2Segment } = await import('./l2segment.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerUser(program);
  registerResourceGroup(program);
  registerVpc(program);
  registerL2Segment(program);
  await program.parseAsync(['node', 'gpcn', ...argv]);
}

const said = (): string =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

beforeEach(() => {
  groupsUnreadable = false;
  rolesUnreadable = false;
  detailMemberPages = 1;
  segmentDetailExtra = {};
  getCalls.length = 0;
  getParams.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('what a role grant covers', () => {
  it('names the group a scoped grant is confined to', async () => {
    // Not "the whole tenant" for every row: a grant that carries a
    // resourceGroupId names its group.
    await run(['user', 'roles', USER_ID]);
    const out = said();
    expect(out).toContain('QA Testing');
  });

  it('still says the whole tenant for a grant that really is tenant-wide', async () => {
    // The other half. Labeling everything as scoped would be the same defect
    // pointing the other way.
    await run(['user', 'roles', USER_ID]);
    expect(said()).toContain('the whole tenant');
  });

  /**
   * The sentence that matters, across every command that renders a grant.
   *
   * Asserted for `user roles` alone, restoring the defect in `user get` or in
   * the listing's fallback would leave a green suite while the CLI misstated
   * who could reach what. The group listing is run both ways, because a caller
   * without `resource-group:read` takes the fallback.
   */
  for (const [what, argv] of [
    ['user roles', ['user', 'roles', USER_ID]],
    ['user get', ['user', 'get', USER_ID]],
    ['user list', ['user', 'list']],
  ] as [string, string[]][]) {
    for (const groupsReadable of [true, false]) {
      it(`never claims tenant-wide reach for a scoped grant in ${what}${groupsReadable ? '' : ', with the groups unreadable'}`, async () => {
        groupsUnreadable = !groupsReadable;

        await run(argv);

        const rows = said()
          .split('\n')
          .filter((l) => l.includes('tenant-viewer'));
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row).not.toContain('the whole tenant');
          // A bare role name reads exactly like a tenant-wide grant, which is
          // the other way the scope can be lost.
          expect(row.replace(/\s+/g, ' ')).toMatch(/tenant-viewer.*(QA Testing|2222)/);
        }
      });
    }
  }

  it('still says the whole tenant for the grant that really is tenant-wide, in every view', async () => {
    for (const argv of [
      ['user', 'roles', USER_ID],
      ['user', 'get', USER_ID],
    ]) {
      vi.mocked(console.log).mockClear();
      await run(argv);
      expect(said(), argv.join(' ')).toContain('the whole tenant');
    }
  });

  it('falls back to the group ID when the name cannot be looked up', async () => {
    // A group the listing does not carry — deleted, or outside what this caller
    // may read. The ID is awkward; claiming tenant-wide reach would be wrong.
    await run(['user', 'roles', USER_ID]);
    expect(said()).toContain(GONE);
  });

  it('shows the ID rather than failing when groups cannot be listed at all', async () => {
    // A caller allowed to read roles but not groups still gets their roles.
    groupsUnreadable = true;
    await run(['user', 'roles', USER_ID]);
    const out = said();
    expect(out).toContain('tenant-viewer');
    expect(out).toContain(GROUP_A);
  });

  it('keeps the raw ID in a document, where a name would be a lookup the caller did not ask for', async () => {
    await run(['user', 'roles', USER_ID, '--output', 'json']);
    expect(said()).toContain(GROUP_A);
  });

  it('marks the scope in the user listing too, not only in the roles view', async () => {
    // The same field is read in three places. A listing that cannot tell a
    // scoped role from a tenant-wide one has the same defect.
    await run(['user', 'list']);
    expect(said()).toContain('QA Testing');
  });
});

describe('how many members a group has', () => {
  it('asks for more than the route hands over by default', async () => {
    // The members list inside the detail paginates at ten. Read at that
    // default, a tenant default group of eighteen users counts ten of them,
    // beside a row saying every live user belongs to the group.
    await run(['resource-group', 'get', GROUP_B]);

    const read = getParams.find((q) => q.path === `resource-groups/${GROUP_B}`);
    expect(read).toBeDefined();
    expect(read?.limit).toBe(100);
  });

  it('says so when even that does not reach the end', async () => {
    // A hundred is not every group, so the count has to stop claiming to be
    // the total once the response says there is another page.
    detailMemberPages = 2;
    await run(['resource-group', 'get', GROUP_B]);
    expect(said()).toContain('more than one page of members');
  });

  it('gives a plain number when the response holds every member', async () => {
    expect(detailMemberPages).toBe(1);
    await run(['resource-group', 'get', GROUP_B]);
    expect(said()).not.toContain('more than one page');
  });
});

describe('resource-group list', () => {
  it('refuses a --page that is not a whole number, before any request', async () => {
    const { CliExit } = await import('../lib/exit.js');
    await expect(run(['resource-group', 'list', '--page', '12x'])).rejects.toThrow(CliExit);
    expect(process.exitCode).toBe(1);
    const stderr = vi
      .mocked(console.error)
      .mock.calls.map((call) => call.map(String).join(' '))
      .join('\n');
    expect(stderr).toContain("Invalid --page '12x': give a whole number of 1 or more.");
    expect(getCalls).toEqual([]);
  });
});

describe('what a resource group holds', () => {
  it('counts every kind, not only machines', async () => {
    // The listing showed virtual machines alone, so a group holding nine VPCs
    // and five L2 segments read as holding one thing.
    await run(['resource-group', 'list']);
    const out = said();
    expect(out).toContain('18 VMs');
    expect(out).toContain('9 VPCs');
    expect(out).toContain('5 L2 segments');
  });

  it('says plainly when a group holds nothing', async () => {
    // The empty case, asserted as such: a body asserting '1 VM' under this
    // title never runs the 'nothing yet' branch, and neither does a fixture
    // set with no empty group.
    await run(['resource-group', 'list']);

    const row = said()
      .split('\n')
      .find((l) => l.includes('Empty Group'));
    expect(row).toBeDefined();
    expect(row).toContain('nothing yet');
  });

  it('counts a single machine without pluralizing it', async () => {
    await run(['resource-group', 'list']);

    const row = said()
      .split('\n')
      .find((l) => l.includes('QA Testing'));
    expect(row).toContain('1 VM');
    expect(row).not.toContain('1 VMs');
  });

  it('leaves out the kinds that are at zero', async () => {
    // Printing every kind as a nought buries the ones that are not.
    await run(['resource-group', 'list']);
    const row = said()
      .split('\n')
      .find((l) => l.includes('QA Testing'));
    expect(row).toBeDefined();
    expect(row).not.toContain('0 volumes');
    expect(row).not.toContain('0 VPCs');
  });

  it('marks the tenant default, and says what that means on the detail', async () => {
    await run(['resource-group', 'get', GROUP_B]);
    const out = said();
    expect(out).toContain('Tenant default');
    expect(out).toContain('cannot be deleted');
  });

  it('does not render the default group as Default (default)', async () => {
    // The group is usually called Default, so an unconditional marker stutters.
    await run(['resource-group', 'list']);
    expect(said()).not.toContain('Default (default)');
  });
});

describe('the resource group a resource belongs to', () => {
  // The API sends resourceGroupName beside the id on VPC and L2 reads. A
  // listing printing the id puts a UUID in every row where a name is
  // available - unreadable, and wide enough to push the table sideways.
  it('names the group in the VPC listing', async () => {
    await run(['vpc', 'list']);
    const out = said();
    expect(out).toContain('Default');
    expect(out).not.toContain(GROUP_B);
  });

  it('names it on the VPC detail too', async () => {
    // The detail itself, `vpc get`, not `vpc list` under a name promising the
    // detail.
    await run(['vpc', 'get', 'prod-vpc']);

    const out = said();
    expect(out).toContain('Default');
    expect(out).not.toContain(GROUP_B);
  });

  it('names it on the L2 segment detail too', async () => {
    await run(['l2-segment', 'get', 'lab']);

    const out = said();
    expect(out).toContain('Default');
    expect(out).not.toContain(GROUP_B);
  });

  it('says which job holds the L2 segment and why its create failed', async () => {
    const holder = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d05';
    segmentDetailExtra = {
      state: 'failed',
      failureReason: 'No capacity left in CHI-1',
      heldBy: { jobId: holder, resourceType: 'l2_segment', operation: 'create', verb: 'create' },
    };

    await run(['l2-segment', 'get', 'lab']);

    const out = said().replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
    // The segment carries its reason in the State cell, beside the state it
    // explains, rather than in a row of its own.
    expect(out).toMatch(/State\s+failed \(No capacity left in CHI-1\)$/m);
    expect(out).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });

  it('names it in the L2 segment listing', async () => {
    await run(['l2-segment', 'list']);
    const out = said();
    expect(out).toContain('Default');
    expect(out).not.toContain(GROUP_B);
  });

  it('keeps the id in a document, which is what a script matches on', async () => {
    await run(['vpc', 'list', '--output', 'json']);
    expect(said()).toContain(GROUP_B);
  });
});

describe('what creating a group does to the creator', () => {
  it('says so in the help, because nothing in the output does', async () => {
    // Creating a group makes the creator a member of it with a scoped
    // Tenant Operator role. The command prints only the new id, so the only
    // place a reader can learn this is the help.
    const { buildProgram } = await import('../program.js');
    const program = buildProgram('0.0.0-test');
    const rg = program.commands.find((c) => c.name() === 'resource-group');
    const create = rg?.commands.find((c) => c.name() === 'create');
    expect(create).toBeDefined();
    expect(create?.description()).toMatch(/Tenant Operator/);
  });

  it('does not promise the twin unconditionally', async () => {
    // The platform mints it only when the creator could grant tenant-operator
    // themselves. A creator holding resource-group:create and :read alone gets
    // the group and no twin, so an unconditional sentence would be false for
    // exactly the restricted key someone automates with.
    //
    // It also needs the creator to be a live user of the group's own
    // tenant: a partner or ancestor tenant's key creating in a child
    // tenant gets no twin however strong its role, so both conditions are
    // asserted here.
    const { buildProgram } = await import('../program.js');
    const create = buildProgram('0.0.0-test')
      .commands.find((c) => c.name() === 'resource-group')
      ?.commands.find((c) => c.name() === 'create');
    expect(create?.description()).toMatch(/your own role can grant it/);
    expect(create?.description()).toMatch(/user of this tenant/);
  });
});

describe('user list uses the name the response already carries', () => {
  /**
   * `GET /users` sends `resourceGroupName` on every scoped role. Reading the
   * id and looking the name up again spends a request the response has
   * already answered, and the lookup needs `resource-group:read`, reads one
   * page of a hundred, and swallows its own failure — so a caller holding
   * `user:read` alone, or a tenant past that page, sees a UUID where the name
   * was supplied.
   */
  it('prints the name without reading the groups', async () => {
    await run(['user', 'list']);

    const out = said();
    expect(out).toContain('QA Testing');
    expect(out).not.toContain(GROUP_A);
    expect(getCalls).not.toContain('resource-groups');
  });

  it('keeps the name when the group listing is forbidden', async () => {
    // The case in full: the lookup fails and its error is swallowed, and the
    // name the API sent still renders rather than the id.
    groupsUnreadable = true;

    await run(['user', 'list']);

    const out = said();
    expect(out).toContain('QA Testing');
    expect(out).not.toContain(GROUP_A);
  });

  it('still names a scope the listing did not name', async () => {
    // `user roles` reads the endpoint that sends the id alone, so the lookup
    // is what names the group there. Removing it would break this row.
    await run(['user', 'roles', USER_ID]);

    expect(said()).toContain('QA Testing');
    expect(getCalls).toContain('resource-groups');
  });
});

describe('user get names a scope from the response it already has', () => {
  it('prints the group without reading the groups', async () => {
    await run(['user', 'get', USER_ID]);

    const out = said();
    expect(out).toContain('QA Testing');
    expect(out).not.toContain('the whole tenant\nQA');
    expect(getCalls).not.toContain('resource-groups');
  });

  it('keeps the name when the group listing is forbidden', async () => {
    groupsUnreadable = true;

    await run(['user', 'get', USER_ID]);

    expect(said()).toContain('QA Testing');
  });
});

describe('user get asks for no more than it needs', () => {
  /**
   * The detail needs `user:read`. `users/{id}/roles` needs `role:read`, and
   * the detail already carries the roles, so sending that request costs a
   * caller holding the narrower grant a whole command, for an answer that has
   * already arrived.
   */
  it('still prints the roles when the roles endpoint refuses', async () => {
    rolesUnreadable = true;

    await run(['user', 'get', USER_ID]);

    const out = said();
    expect(out).toContain('tenant-viewer');
    expect(out).toContain('QA Testing');
    expect(process.exitCode).toBe(0);
  });

  it('asks the paginated groups route for more than its default page', async () => {
    // That route paginates at ten, so with no limit sent a user in eleven
    // groups is shown ten with nothing saying so.
    await run(['user', 'get', USER_ID]);

    const groupsRead = getParams.find((p) => p.path === `users/${USER_ID}/resource-groups`);
    expect(groupsRead).toBeDefined();
    expect(groupsRead?.limit).toBe(100);
  });
});

describe('who made each grant', () => {
  const rowWith = (needle: string): string => {
    const row = said()
      .split('\n')
      .find((l) => l.includes(needle));
    expect(row, `a row containing ${needle}`).toBeDefined();
    return row ?? '';
  };

  it('names the person who granted a role', async () => {
    await run(['user', 'roles', USER_ID]);
    expect(rowWith('tenant-viewer')).toContain('Grace Grantor');
  });

  it('says System for a grant the platform made', async () => {
    await run(['user', 'roles', USER_ID]);
    expect(rowWith('tenant-admin')).toContain('System');
  });

  it('says Your provider for a grant made from a parent tenant', async () => {
    await run(['user', 'roles', USER_ID]);
    expect(rowWith('tenant-user')).toContain('Your provider');
  });

  it('says Automatically for a grant the platform wrote on its own, even when it names a person', async () => {
    await run(['user', 'roles', USER_ID]);
    const row = rowWith('tenant-operator');
    expect(row).toContain('Automatically');
    expect(row).not.toContain('Jane D');
  });

  it('shows when the grant was made', async () => {
    await run(['user', 'roles', USER_ID]);
    expect(rowWith('tenant-viewer')).toContain('2026-10-01T14:30:00.000Z');
  });

  it('says the same in user get', async () => {
    await run(['user', 'get', USER_ID]);
    expect(rowWith('tenant-viewer')).toContain('Grace Grantor');
    expect(rowWith('tenant-operator')).toContain('Automatically');
  });

  it('keeps the raw grant fields in a document', async () => {
    await run(['user', 'roles', USER_ID, '--output', 'json']);
    const out = said();
    expect(out).toContain('creator_twin');
    expect(out).toContain('grantedBySystem');
  });

  it('says Automatically for a role whose grant carries no source, as the Console does', async () => {
    await run(['user', 'roles', USER_ID]);
    expect(rowWith('tenant-auditor')).toContain('Automatically');
  });

  /**
   * The cell under a header, on the line that holds the needle.
   *
   * A row read as a whole cannot tell a value under the right header from
   * the same value under the wrong one: a build that puts the grantor under
   * Granted and the time under Granted by passes every whole-row assertion.
   */
  const cellUnder = (header: string, needle: string): string => {
    // The header is colored; the cells are compared as plain text. The
    // escape is built rather than written, which the lint rule forbids.
    const color = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    const lines = said().replace(color, '').split('\n');
    const headerLine = lines.find((l) => l.includes(header));
    const row = lines.find((l) => l.includes(needle));
    expect(headerLine, `a header line containing ${header}`).toBeDefined();
    expect(row, `a row containing ${needle}`).toBeDefined();
    const headers = (headerLine ?? '').split('│').map((h) => h.trim());
    const cells = (row ?? '').split('│').map((c) => c.trim());
    return cells[headers.indexOf(header)] ?? '';
  };

  for (const [what, argv] of [
    ['user roles', ['user', 'roles', USER_ID]],
    ['user get', ['user', 'get', USER_ID]],
  ] as [string, string[]][]) {
    it(`puts the grantor under Granted by and the time under Granted in ${what}`, async () => {
      await run(argv);
      expect(cellUnder('Granted by', 'tenant-viewer')).toBe('Grace Grantor');
      expect(cellUnder('Granted', 'tenant-viewer')).toBe('2026-10-01T14:30:00.000Z');
    });
  }

  it("says who granted each of a member's roles on the group detail, one line per role", async () => {
    // The roles and the grantors are two cells of one member row, one line
    // per role, so a grantor is read on the line of the role it made. Joined
    // with commas, a display name holding one shifts every grantor after it.
    await run(['resource-group', 'get', GROUP_B]);
    expect(cellUnder('Roles', 'Tenant Operator')).toBe('Tenant Operator');
    expect(cellUnder('Granted by', 'Tenant Operator')).toBe('Automatically');
    expect(cellUnder('Roles', 'Tenant Viewer')).toBe('Tenant Viewer');
    expect(cellUnder('Granted by', 'Tenant Viewer')).toBe('Grace Grantor');
  });
});
