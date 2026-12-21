// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { components, paths } from './schema.js';
import type { VpcDeletionVerdict } from '../lib/vpc.js';

/**
 * The row types the commands read, and type-level drift guards, against the
 * committed OpenAPI spec.
 *
 * The exported row types are aliases derived from the generated schema, so a
 * command reading through one reads exactly the fields the spec names: a field
 * the API renames fails `npm run type-check` at the read or at its guard.
 *
 * Where a command still declares its own small interface, a hand-written
 * `name?: string` would silently render an em dash forever once the API renamed
 * the field, as CONTRIBUTING.md describes. The `_` assertions below
 * close that gap: each one names the fields the CLI actually reads, and fails
 * the type-check if the spec stops offering one.
 *
 * There is no runtime component; this file holds types only.
 *
 * Regenerate the schema with `npm run types:generate` after `npm run
 * spec:refresh`.
 */

/** Errors unless every key in K exists on T. */
type Requires<T, K extends keyof T> = K;

/**
 * Errors unless T is exactly `true`.
 *
 * `never` satisfies every constraint, so a predicate that answers `never` when
 * it disagrees can never fail an assertion. Anything checked through this must
 * answer `false` to disagree.
 */
type AssertTrue<T extends true> = T;

/** Errors unless T is exactly `false`. Used for the negative control below. */
type AssertFalse<T extends false> = T;

/** How openapi-typescript renders a body whose schema declares no properties. */
type NoFields = Record<string, never>;

/**
 * `true` only when B has no fields at all, and `false` — never `never` —
 * otherwise.
 *
 * Compared against `Record<string, never>` rather than `keyof B extends
 * never`: `keyof Record<string, never>` is `string`, so the `keyof` form
 * disagrees with a body that is correctly empty. The second leg is what turns
 * a `never` extraction into `false` rather than a silent `true`, which matters
 * because openapi-typescript emits `post?: never` when a method disappears.
 */
type IsEmptyBody<B> = NonNullable<B> extends NoFields ? (NoFields extends NonNullable<B> ? true : false) : false;

/** `true` only when T is `never`. Wrapped in a tuple so a `never` is not distributed away. */
type IsNever<T> = [T] extends [never] ? true : false;

/** The negation of a `true` or `false` answer. */
type Not<B extends boolean> = B extends true ? false : true;

type JsonOf<T> = T extends { content: { 'application/json': infer C } } ? C : never;
type DataOf<T> = JsonOf<T> extends { data?: infer D } ? NonNullable<D> : never;
type Element<T> = T extends readonly (infer E)[] ? E : T;

/**
 * The `data` an operation answers with at one status.
 *
 * `Requires` over `never` passes for any field, and openapi-typescript emits
 * `get?: never` when a method disappears, so a helper that answered `never`
 * would leave every guard on a removed endpoint green. The mapping is the one
 * `BodyOf` uses: an absent operation is `OperationMissing`, and an operation
 * that declares no JSON `data` at that status is `ResponseUndeclared`. Neither
 * has a field a guard can name, so the guard fails the type-check.
 */
interface ResponseUndeclared {
  readonly responseUndeclared: true;
}
type DataAt<T, S extends number> = [T] extends [undefined]
  ? OperationMissing
  : T extends { responses: Record<S, infer R> }
    ? [DataOf<R>] extends [never]
      ? ResponseUndeclared
      : DataOf<R>
    : ResponseUndeclared;

type Ok<T> = DataAt<T, 200>;
type Created<T> = DataAt<T, 201>;
type Accepted<T> = DataAt<T, 202>;

/**
 * The JSON body an operation accepts.
 *
 * Guards on what the CLI renders do not cover what it sends: a command can go
 * on sending a field the API has removed while every render guard passes.
 *
 * A body guard, `Requires<BodyOf<…>, '<field>' | …>`, names the fields a
 * command puts on the wire and fails the type-check when the spec stops
 * declaring one of them. Every endpoint the CLI sends a body to has one, except
 * the retry actions, the VPN connection reset and the VPN gateway create: those
 * send an empty object to an operation that declares no body, so there is no
 * field to drift. The single-machine resets, `vm restart` and `gpu reset`,
 * send no body at all, as `resetVirtualMachine` and `resetGPUVM` declare none;
 * their bulk forms send `ids` and have a guard.
 * The `Request bodies` section below, which ends at the `Bulk operations`
 * banner, is the complete list.
 * The CLI also sends category, action, outcome, actorUserId, targetType and
 * targetId inside `filters` on `POST /audit-logs/exports`; the published spec
 * declares that object with no keys, so those fields have no guard.
 */
interface OperationMissing {
  readonly operationMissing: true;
}
interface BodyUndeclared {
  readonly bodyUndeclared: true;
}
type BodyOf<T> = [T] extends [undefined]
  ? OperationMissing
  : T extends { requestBody?: { content: { 'application/json': infer B } } }
    ? [unknown] extends [B]
      ? BodyUndeclared
      : NonNullable<B>
    : BodyUndeclared;

// ── Shared shapes ──────────────────────────────────────────────────────────

/** The paging block a list answers beside its rows. */
export type PaginationMeta = components['schemas']['PaginationMeta'];

/** The job holding a resource, as every resource read names it. */
export type HeldBy = components['schemas']['HeldBy'];

// ── Custom images ──────────────────────────────────────────────────────────

export type CustomImageListItem = Element<Ok<paths['/resource/custom-images']['get']>>;
export type _CustomImageListFields = Requires<
  CustomImageListItem,
  'id' | 'name' | 'imageType' | 'state' | 'active' | 'isOwner' | 'deploymentCount' | 'createdAt'
>;

export type CustomImageDetail = Ok<paths['/resource/custom-images/{id}']['get']>;
export type CustomImageDeployment = components['schemas']['CustomImageDeployment'];
export type _CustomImageDetailFields = Requires<
  CustomImageDetail,
  | 'osFamily'
  | 'uefi'
  | 'diskController'
  | 'networkAdapter'
  | 'networkHotplug'
  | 'username'
  | 'deployable'
  | 'deployments'
  | 'failureReason'
  | 'heldBy'
>;

/** The upload session the multipart transfer is driven from. */
export type UploadSession = Created<paths['/resource/custom-images']['post']>;
export type _UploadSessionFields = Requires<UploadSession, 'imageId' | 'partSize' | 'parts' | 'expiresAt'>;

/** Fresh URLs for parts whose signed URLs expired mid-transfer. */
export type UploadPartUrls = Ok<paths['/resource/custom-images/{id}/refresh-part-urls']['post']>;
/** What finalizing the upload answers: the image, now staged. */
export type UploadCompleted = Ok<paths['/resource/custom-images/{id}/complete-multipart']['post']>;

/** A delete answers a job for a deployed image, and no job for one removed at once. */
export type CustomImageDeleteAccepted = Accepted<paths['/resource/custom-images/{id}']['delete']>;
/** One job per data center started, and the data centers that could not be. */
export type CustomImageDeployAccepted = Accepted<paths['/resource/custom-images/{id}/deployments']['post']>;
/** A deployment's retry and its removal answer this shape. */
export type CustomImageDeploymentAccepted = Accepted<
  paths['/resource/custom-images/{id}/deployments/{datacenterId}/retry']['post']
>;

// ── Roles ──────────────────────────────────────────────────────────────────

export type RoleListItem = Element<Ok<paths['/roles']['get']>>;
/** The single-role read, which adds the permissions the list leaves out. */
export type RoleDetail = Ok<paths['/roles/{id}']['get']>;
export type RolePermission = Element<NonNullable<RoleDetail['permissions']>>;
export type _RoleFields = Requires<RoleListItem, 'id' | 'name' | 'displayName' | 'isSystem'>;

// ── Users ──────────────────────────────────────────────────────────────────

export type UserListItem = Element<Ok<paths['/users']['get']>>;
export type UserDetail = Ok<paths['/users/{id}']['get']>;
/** A role as the user list and detail carry it, naming the group it is scoped to. */
export type UserListRole = components['schemas']['UserListRoleInfo'];
/** The groups a user belongs to, as `GET /users/{id}/resource-groups` lists them. */
export type UserResourceGroup = Element<Ok<paths['/users/{id}/resource-groups']['get']>>;
export type _UserResourceGroupsFields = Requires<UserResourceGroup, 'id' | 'name'>;
export type _UserFields = Requires<UserListItem, 'id' | 'email' | 'firstName' | 'lastName'>;
/** Every field `user get` renders from the detail. */
export type _UserDetailFields = Requires<
  UserDetail,
  | 'id'
  | 'email'
  | 'firstName'
  | 'lastName'
  | 'inviteStatus'
  | 'inviteExpiresAt'
  | 'createdAt'
  | 'lastLoginAt'
  | 'deletedAt'
  | 'roles'
>;

/** The caller as `users/me` answers: the user, the tenant, and the credential's grants. */
export type LoginUser = Ok<paths['/users/me']['get']>;
export type LoginUserRole = NonNullable<LoginUser['roles']>[number];
export type _LoginUserFields = Requires<
  LoginUser,
  'id' | 'email' | 'firstName' | 'lastName' | 'entityName' | 'parentEntityName' | 'roles' | 'permissions'
>;

/**
 * The permissions' shape, which `Requires` cannot see: `user me` splits each
 * one as a `resource:action` string, so a list of objects would print nothing
 * useful while the key check stayed green.
 */
export type _LoginUserPermissionsShape = AssertTrue<
  LoginUser['permissions'] extends string[] | undefined ? true : false
>;

// The three role reads spell the grant fields the same way, and `grantedByText`
// reads all five.
/** A role as `GET /users/{id}/roles` sends it: the group's id, and not its name. */
export type UserRoleRead = Element<Ok<paths['/users/{userId}/roles']['get']>>;
export type _UserRoleReadFields = Requires<UserRoleRead, 'id' | 'name' | 'displayName' | 'resourceGroupId'>;
export type _UserRoleGrantFields = Requires<
  UserRoleRead,
  'grantSource' | 'grantedBy' | 'grantedAt' | 'grantedBySystem' | 'grantedByProvider'
>;

type UserDetailRole = Element<NonNullable<Ok<paths['/users/{id}']['get']>['roles']>>;
export type _UserDetailRoleGrantFields = Requires<
  UserDetailRole,
  'grantSource' | 'grantedBy' | 'grantedAt' | 'grantedBySystem' | 'grantedByProvider'
>;

export type ResourceGroupMemberRole = Element<
  Element<NonNullable<Ok<paths['/resource-groups/{id}']['get']>['members']>>['roles']
>;
export type _ResourceGroupMemberRoleGrantFields = Requires<
  ResourceGroupMemberRole,
  'grantSource' | 'grantedBy' | 'grantedAt' | 'grantedBySystem' | 'grantedByProvider'
>;

// ── Metrics ────────────────────────────────────────────────────────────────

export type UsageReport = Ok<paths['/metrics/entity/{id}/usage']['get']>;
export type UsageSummary = UsageReport['summary'];
export type UsageRegion = Element<UsageSummary['currentlyActiveByRegion']>;
export type UsageBreakdownItem = Element<UsageReport['breakdown']>;
export type UsageMonths = Ok<paths['/metrics/entity/{id}/available-months']['get']>;
export type VmMetrics = Ok<paths['/metrics/virtual-machines']['get']>;

// ── Sessions and the audit log's settings ──────────────────────────────────
//
// Read through small inline shapes in the commands, so pinned here.

type AuthCheck = Ok<paths['/auth/check']['get']>;
export type _AuthCheckFields = Requires<AuthCheck, 'authenticated' | 'user'>;
export type _AuthCheckUserFields = Requires<AuthCheck['user'], 'id' | 'email'>;
export type _TwoFactorStatusFields = Requires<
  Ok<paths['/auth/two-factor/status']['get']>,
  'enabled' | 'hasTOTP' | 'hasBackupCodes'
>;
/**
 * The summary's counts are open maps, so the two flags `audit-log summary`
 * names inside `flagCounts` cannot be pinned by key; the map itself is.
 */
export type _AuditSummaryFields = Requires<
  Ok<paths['/audit-logs/summary']['get']>,
  | 'windowDays'
  | 'lastEventAt'
  | 'pipelineHealth'
  | 'openGaps'
  | 'distinctActorCount'
  | 'flagCounts'
  | 'countsByCategory'
  | 'countsByOutcome'
  | 'countsByActorType'
>;
export type _AuditRetentionFields = Requires<Ok<paths['/audit-logs/retention']['get']>, 'retentionMonths'>;

// ── API keys ───────────────────────────────────────────────────────────────

export type ApiKey = Element<Ok<paths['/auth/api-keys']['get']>>;
/** The roles a key can be scoped to, which is a different shape from the roles a key holds. */
export type ApiKeyAssignableRole = Element<Ok<paths['/auth/api-keys/options/roles']['get']>>;
export type ApiKeyExpirationOption = Element<Ok<paths['/auth/api-keys/options/expiration']['get']>>;
/** Create and rotate both answer a live secret exactly once. */
export type ApiKeyCreated = Created<paths['/auth/api-keys/me']['post']>;
export type ApiKeyRotated = Ok<paths['/auth/api-keys/{keyId}/rotate']['post']>;
export type _ApiKeyCreatedFields = Requires<ApiKeyCreated, 'key' | 'id' | 'prefix' | 'start'>;
export type _ApiKeyRotatedFields = Requires<ApiKeyRotated, 'key' | 'id' | 'prefix' | 'start'>;

// ── Audit events ───────────────────────────────────────────────────────────

type AuditEventItem = Element<Ok<paths['/audit-logs/events']['get']>>;
export type _AuditEventFields = Requires<AuditEventItem, 'eventId' | 'timestamp' | 'actor' | 'event' | 'target'>;

/** One audit event as the log and the per-resource endpoints publish it. */
export type AuditEvent = components['schemas']['PublishedAuditEvent'];
/** How much of the log the caller may see, which the event listing reports beside its rows. */
export type AuditScope = NonNullable<
  NonNullable<JsonOf<paths['/audit-logs/events']['get']['responses'][200]>['meta']>['auditScope']
>;
export type AuditExportJob = Element<Ok<paths['/audit-logs/exports']['get']>>;
/** An export create answers the export's id as `jobId`; every later read calls it `id`. */
export type AuditExportCreated = Accepted<paths['/audit-logs/exports']['post']>;

// ── SSH keys ───────────────────────────────────────────────────────────────

export type SshKeyItem = Element<Ok<paths['/resource/ssh-keys']['get']>>;
export type SshKeyDetail = Ok<paths['/resource/ssh-keys/{id}']['get']>;
/** A create answers the private key once, when the platform generated the pair. */
export type SshKeyCreated = Created<paths['/resource/ssh-keys']['post']>;
export type SshKeyAlgorithm = Element<Ok<paths['/resource/ssh-keys/algorithms']['get']>>;
export type _SshKeyFields = Requires<SshKeyItem, 'id' | 'name'>;

// ── Network interfaces ─────────────────────────────────────────────────────

type NetworkInterface = Ok<paths['/resource/virtual-machines/{id}/network-interfaces/{networkInterfaceId}']['get']>;
export type _NetworkInterfaceFields = Requires<
  NetworkInterface,
  | 'id'
  | 'networkInterface'
  | 'vpcSubnetId'
  | 'l2SegmentId'
  | 'isPrimary'
  | 'cidrBlock'
  | 'privateIp'
  | 'publicIp'
  | 'macAddress'
  | 'publicIpId'
  | 'world'
  | 'vpcName'
  | 'subnetName'
  | 'l2SegmentName'
  | 'operationState'
  | 'operationError'
  | 'publicIpOperationState'
>;

// ── Machines and volumes ───────────────────────────────────────────────────
//
// The rows the machine, volume and GPU commands read. Each single-resource
// 202 of a kind answers the same accepted shape, so one alias serves them all;
// the multi-instance creates answer one job per instance under `jobs`.

export type VmListRow = Element<Ok<paths['/resource/virtual-machines']['get']>>;
export type VmDetail = Ok<paths['/resource/virtual-machines/{id}']['get']>;
export type VmNic = components['schemas']['NetworkInterfaceModel'];
export type VmRescueState = Ok<paths['/resource/virtual-machines/{id}/rescue']['get']>;
export type VmConsole = Ok<paths['/resource/virtual-machines/{id}/console']['get']>;
export type VmCreateAccepted = Accepted<paths['/resource/virtual-machines']['post']>;
export type VmAccepted = Accepted<paths['/resource/virtual-machines/{id}/retry']['post']>;

export type VolumeListRow = Element<Ok<paths['/resource/volumes']['get']>>;
export type VolumeDetail = Ok<paths['/resource/volumes/{id}']['get']>;
export type VolumeAvailableVm = Element<Ok<paths['/resource/volumes/{id}/available-virtual-machines']['get']>>;
export type VolumeAccepted = Accepted<paths['/resource/volumes/{id}/retry']['post']>;

export type GpuListRow = Element<Ok<paths['/resource/gpu']['get']>>;
export type GpuDetail = Ok<paths['/resource/gpu/{id}']['get']>;
export type GpuInventory = Ok<paths['/resource/gpu/inventory']['get']>;
export type GpuCreateAccepted = Accepted<paths['/resource/gpu']['post']>;
export type GpuAccepted = Accepted<paths['/resource/gpu/{id}/retry']['post']>;

// What the detail reads add to their status: why a failed job left the row
// where it is, and which job holds it now.

export type _VmDetailFields = Requires<VmDetail, 'failureReason' | 'heldBy'>;
export type _GpuDetailFields = Requires<GpuDetail, 'failureReason' | 'heldBy'>;
export type _VolumeDetailFields = Requires<VolumeDetail, 'failureReason' | 'heldBy'>;

// ── VPC networking ─────────────────────────────────────────────────────────

export type VpcListItem = Element<Ok<paths['/resource/vpcs']['get']>>;
export type _VpcListFields = Requires<
  VpcListItem,
  | 'id'
  | 'name'
  | 'cidr'
  | 'datacenter'
  | 'status'
  | 'failureReason'
  | 'subnetCount'
  | 'resourceGroupId'
  | 'resourceGroupName'
  | 'createdAt'
>;
/** The list reads the data center through the detail's type, so the list's own is pinned too. */
export type _VpcListDatacenterFields = Requires<NonNullable<VpcListItem['datacenter']>, 'code' | 'name'>;

export type VpcDetail = Ok<paths['/resource/vpcs/{id}']['get']>;
export type _VpcDetailFields = Requires<
  VpcDetail,
  | 'description'
  | 'nsgCount'
  | 'publicIpCount'
  | 'egressIp'
  | 'dnsNameservers'
  | 'deletion'
  | 'heldBy'
  | 'resourceGroupName'
>;

/**
 * The deletion verdict's shape, not only its presence.
 *
 * `Requires` asks whether a key exists, which type-checks clean against a
 * `string[]` — and with those counts read as arrays, the refusal says nothing
 * is holding the VPC while the API is sending counts. Assignability is what
 * catches that class, so the hand-written verdict is checked against the
 * spec's own.
 */
export type _VpcDeletionVerdictShape = AssertTrue<
  NonNullable<VpcDetail['deletion']> extends VpcDeletionVerdict ? true : false
>;

/**
 * The census keys themselves, which assignability cannot see.
 *
 * Every count on the hand-written side is optional, so a rename on the wire —
 * `publicIps` becoming `publicIpCount` — leaves the assertion above true and
 * the type-check green, while the CLI silently stops naming that blocker.
 * That is the same failure as reading the verdict's counts as arrays, one
 * level further in, so the keys are required by name.
 */
type VpcCensus = NonNullable<NonNullable<VpcDetail['deletion']>['blockers']>;
export type _VpcCensusFields = Requires<VpcCensus, 'subnets' | 'publicIps' | 'nsgs' | 'vpnConnections'>;

type SubnetItem = Element<Ok<paths['/resource/vpcs/{id}/subnets']['get']>>;
export type _SubnetFields = Requires<
  SubnetItem,
  'id' | 'name' | 'cidr' | 'nsgId' | 'state' | 'nsgName' | 'attachedNicCount' | 'failureReason'
>;

type NsgItem = Element<Ok<paths['/resource/vpcs/{id}/nsgs']['get']>>;
export type _NsgFields = Requires<
  NsgItem,
  'id' | 'name' | 'isDefault' | 'state' | 'ruleCount' | 'subnetCount' | 'description' | 'failureReason' | 'createdAt'
>;

type PublicIpItem = Element<Ok<paths['/resource/vpcs/{id}/public-ips']['get']>>;
export type _PublicIpFields = Requires<
  PublicIpItem,
  | 'id'
  | 'ipAddress'
  | 'state'
  | 'held'
  | 'virtualMachineName'
  | 'virtualMachineId'
  | 'failureReason'
  | 'interfaceId'
  | 'operationState'
>;

type L2SegmentItem = Element<Ok<paths['/resource/l2-segments']['get']>>;
export type _L2SegmentFields = Requires<
  L2SegmentItem,
  | 'id'
  | 'name'
  | 'datacenterName'
  | 'state'
  | 'attachedNicCount'
  | 'resourceGroupId'
  | 'failureReason'
  | 'description'
  | 'createdAt'
  | 'datacenterId'
  | 'resourceGroupName'
>;
export type _L2SegmentDetailFields = Requires<
  Ok<paths['/resource/l2-segments/{id}']['get']>,
  'heldBy' | 'resourceGroupName'
>;

/** Which kind of network an interface is on, and the names each kind fills in. */
export type _VmNicFields = Requires<
  Element<Ok<paths['/resource/virtual-machines/{id}/network-interfaces']['get']>>,
  | 'world'
  | 'vpcName'
  | 'subnetName'
  | 'l2SegmentName'
  | 'id'
  | 'vpcId'
  | 'vpcSubnetId'
  | 'l2SegmentId'
  | 'privateIp'
  | 'publicIp'
  | 'isPrimary'
>;

/** The interface rows a subnet and an L2 segment list. */
export type VpcSubnetInterface = components['schemas']['VpcSubnetInterface'];
export type L2SegmentInterface = components['schemas']['L2SegmentInterface'];

/**
 * What each create answers with, so a spec refresh that changes one fails the
 * type-check rather than the extractor in someone's script.
 *
 * They agree: the job under `job`, and the row the create wrote under
 * `resource`, which is where the new id is read from before any wait. Every
 * other 202 of the same kind answers the same shape, so one alias per kind
 * serves the create, the retry, the delete and the rest.
 */
export type VpcAccepted = Accepted<paths['/resource/vpcs']['post']>;
export type SubnetAccepted = Accepted<paths['/resource/vpcs/{id}/subnets']['post']>;
export type NsgAccepted = Accepted<paths['/resource/vpcs/{id}/nsgs']['post']>;
export type PublicIpAccepted = Accepted<paths['/resource/vpcs/{id}/public-ips']['post']>;
export type L2SegmentAccepted = Accepted<paths['/resource/l2-segments']['post']>;
export type _SubnetCreateResult = Requires<SubnetAccepted, 'job' | 'resource'>;
export type _NsgCreateResult = Requires<NsgAccepted, 'job' | 'resource'>;
export type _PublicIpAcquireResult = Requires<PublicIpAccepted, 'job' | 'resource'>;

type NsgDetailResponse = Ok<paths['/resource/vpcs/{id}/nsgs/{nsgId}']['get']>;
export type _NsgDetailFields = Requires<NsgDetailResponse, 'nsg' | 'rules'>;
/** `nsg get` renders the group from the detail, not from the list row `_NsgFields` pins. */
export type _NsgDetailGroupFields = Requires<
  NonNullable<NsgDetailResponse['nsg']>,
  'id' | 'name' | 'description' | 'isDefault' | 'state' | 'failureReason' | 'subnetCount' | 'createdAt' | 'heldBy'
>;
type NsgRuleItem = Element<NonNullable<NsgDetailResponse['rules']>>;
export type _NsgRuleFields = Requires<
  NsgRuleItem,
  'id' | 'direction' | 'protocol' | 'portRangeMin' | 'portRangeMax' | 'remoteCidr' | 'description' | 'vpnConnectionId'
>;

export type _L2InterfaceFields = Requires<
  Element<Ok<paths['/resource/l2-segments/{id}/interfaces']['get']>>,
  | 'nicId'
  | 'virtualMachineId'
  | 'virtualMachineName'
  | 'networkInterface'
  | 'macAddress'
  | 'isPrimary'
  | 'operationState'
>;
export type _SubnetInterfaceFields = Requires<
  Element<Ok<paths['/resource/vpcs/{id}/subnets/{subnetId}/interfaces']['get']>>,
  | 'nicId'
  | 'virtualMachineId'
  | 'virtualMachineName'
  | 'privateIp'
  | 'networkInterface'
  | 'isPrimary'
  | 'operationState'
>;

// ── Jobs ───────────────────────────────────────────────────────────────────
//
// Every field a `--wait` reads and every field `job get` renders is named here.
// A rename on the wire then fails the type-check, rather than leaving a wait
// polling for a field that never arrives and `job get` rendering dashes.

/** A job, and what the batch read answers: the jobs it can show, and every other id asked for. */
export type Job = components['schemas']['Job'];
export type JobsBatch = Ok<paths['/resource/jobs']['post']>;
export type _JobFields = Requires<
  Element<JobsBatch['jobs']>,
  | 'id'
  | 'stage'
  | 'outcome'
  | 'progress'
  | 'message'
  | 'failureReason'
  | 'resourceId'
  | 'resourceName'
  | 'operation'
  | 'resourceType'
  | 'retryable'
  | 'createdAt'
  | 'startedAt'
  | 'completedAt'
>;
export type _JobsNotFound = Requires<JobsBatch, 'jobs' | 'notFound'>;

/** Every field a `job list` row renders. */
export type _JobListFields = Requires<
  Element<Ok<paths['/resource/jobs']['get']>>,
  'id' | 'resourceName' | 'resourceId' | 'resourceType' | 'operation' | 'stage' | 'outcome' | 'progress' | 'createdAt'
>;

/** Every field `job get` renders from the single-job path. */
export type _JobGetFields = Requires<
  Ok<paths['/resource/jobs/{id}']['get']>,
  | 'id'
  | 'resourceName'
  | 'resourceId'
  | 'resourceType'
  | 'operation'
  | 'stage'
  | 'outcome'
  | 'progress'
  | 'message'
  | 'failureReason'
  | 'retryable'
  | 'createdAt'
  | 'startedAt'
  | 'completedAt'
>;

// ── Request bodies ─────────────────────────────────────────────────────────

// — VPC family —

export type _VpcCreateBody = Requires<
  BodyOf<paths['/resource/vpcs']['post']>,
  'name' | 'cidr' | 'datacenterId' | 'description' | 'resourceGroupId' | 'acknowledgeOverlap' | 'dnsNameservers'
>;
export type _VpcUpdateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}']['put']>,
  'name' | 'description' | 'resourceGroupId'
>;
export type _SubnetCreateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/subnets']['post']>,
  'name' | 'description' | 'cidr' | 'prefix' | 'nsgId'
>;
export type _SubnetUpdateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/subnets/{subnetId}']['put']>,
  'name' | 'description'
>;
export type _SubnetRebindBody = Requires<BodyOf<paths['/resource/vpcs/{id}/subnets/{subnetId}/nsg']['put']>, 'nsgId'>;
export type _NsgCreateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/nsgs']['post']>,
  'name' | 'description' | 'rules'
>;
export type _NsgUpdateBody = Requires<BodyOf<paths['/resource/vpcs/{id}/nsgs/{nsgId}']['put']>, 'name' | 'description'>;
export type _NsgRulesBody = Requires<BodyOf<paths['/resource/vpcs/{id}/nsgs/{nsgId}/rules']['put']>, 'rules'>;
/** Each rule element is a body of its own; `rules` alone leaves its fields unguarded. */
type NsgRuleWire = Element<NonNullable<BodyOf<paths['/resource/vpcs/{id}/nsgs/{nsgId}/rules']['put']>['rules']>>;
export type _NsgRuleWireFields = Requires<
  NsgRuleWire,
  'direction' | 'protocol' | 'portRangeMin' | 'portRangeMax' | 'remoteCidr' | 'description'
>;
/** `nsg create --rule` sends rules too, and the spec inlines that item separately. */
type NsgCreateRuleWire = Element<NonNullable<BodyOf<paths['/resource/vpcs/{id}/nsgs']['post']>['rules']>>;
export type _NsgCreateRuleWireFields = Requires<
  NsgCreateRuleWire,
  'direction' | 'protocol' | 'portRangeMin' | 'portRangeMax' | 'remoteCidr' | 'description'
>;
type PublicIpAcquireBody = BodyOf<paths['/resource/vpcs/{id}/public-ips']['post']>;
/**
 * Acquiring an address takes no fields. If that changes, this fails to compile.
 *
 * It must not resolve to `never` when it disagrees: `never` satisfies every
 * constraint, so it could not fail in either direction. The negative control
 * below proves the predicate can answer `false`.
 */
export type _PublicIpAcquireBodyIsEmpty = AssertTrue<IsEmptyBody<PublicIpAcquireBody>>;
/** Negative control: the predicate above must still be able to answer `false`. */
export type _IsEmptyBodyCanSayFalse = AssertFalse<IsEmptyBody<{ poolId: string }>>;
export type _PublicIpAttachBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/public-ips/{ipId}/attach']['post']>,
  'nicId'
>;
export type _VpnCreateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/vpn-connections']['post']>,
  | 'name'
  | 'description'
  | 'peerAddress'
  | 'peerCidrs'
  | 'psk'
  | 'ikeVersion'
  | 'encryption'
  | 'integrity'
  | 'dhGroup'
  | 'pfsGroup'
  | 'ikeLifetimeSeconds'
  | 'ipsecLifetimeSeconds'
  | 'dpd'
>;
export type _VpnUpdateBody = Requires<
  BodyOf<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}']['put']>,
  | 'name'
  | 'description'
  | 'peerAddress'
  | 'peerCidrs'
  | 'psk'
  | 'ikeVersion'
  | 'encryption'
  | 'integrity'
  | 'dhGroup'
  | 'pfsGroup'
  | 'ikeLifetimeSeconds'
  | 'ipsecLifetimeSeconds'
  | 'dpd'
>;

// — L2 segments —

export type _L2CreateBody = Requires<
  BodyOf<paths['/resource/l2-segments']['post']>,
  'name' | 'datacenterId' | 'description' | 'resourceGroupId'
>;
export type _L2UpdateBody = Requires<BodyOf<paths['/resource/l2-segments/{id}']['put']>, 'name' | 'description'>;

// — Machines —

export type _VmCreateBody = Requires<
  BodyOf<paths['/resource/virtual-machines']['post']>,
  | 'name'
  | 'datacenterId'
  | 'imageId'
  | 'skuId'
  | 'hostname'
  | 'resourceGroupId'
  | 'username'
  | 'authMethod'
  | 'sshKeyId'
  | 'password'
  | 'subnetId'
  | 'acquirePublicIp'
  | 'publicIpId'
  | 'numberOfInstances'
  | 'firstBootScript'
  | 'userData'
>;
export type _VmUpdateBody = Requires<
  BodyOf<paths['/resource/virtual-machines/{id}']['put']>,
  'name' | 'username' | 'resourceGroupId' | 'sshKeyId'
>;
export type _VmAttachNicBody = Requires<
  BodyOf<paths['/resource/virtual-machines/{id}/network-interfaces']['post']>,
  'subnetId' | 'l2SegmentId'
>;
export type _VmSetPrimaryNicBody = Requires<
  BodyOf<paths['/resource/virtual-machines/{id}/network-interfaces/{networkInterfaceId}']['put']>,
  'setPrimary'
>;
export type _VmDetachNicBody = Requires<
  BodyOf<paths['/resource/virtual-machines/{id}/network-interfaces/{networkInterfaceId}']['delete']>,
  'releasePublicIps'
>;
export type _VmDeleteBody = Requires<BodyOf<paths['/resource/virtual-machines/{id}']['delete']>, 'releasePublicIps'>;
export type _VmBulkStartBody = Requires<BodyOf<paths['/resource/virtual-machines/bulk/start']['post']>, 'ids'>;
export type _VmBulkStopBody = Requires<BodyOf<paths['/resource/virtual-machines/bulk/stop']['post']>, 'ids'>;
export type _VmBulkResetBody = Requires<BodyOf<paths['/resource/virtual-machines/bulk/reset']['post']>, 'ids'>;
export type _VmBulkDeleteBody = Requires<BodyOf<paths['/resource/virtual-machines/bulk/delete']['post']>, 'ids'>;
export type _VmResizeBody = Requires<BodyOf<paths['/resource/virtual-machines/{id}/size']['put']>, 'skuId'>;
export type _VmRescueBody = Requires<
  BodyOf<paths['/resource/virtual-machines/{id}/rescue']['post']>,
  'sourceType' | 'sourceImageId'
>;

// — GPU —

export type _GpuCreateBody = Requires<
  BodyOf<paths['/resource/gpu']['post']>,
  | 'name'
  | 'datacenterId'
  | 'seriesId'
  | 'gpuCount'
  | 'sshKeyId'
  | 'imageId'
  | 'skuCode'
  | 'username'
  | 'resourceGroupId'
>;
export type _GpuUpdateBody = Requires<
  BodyOf<paths['/resource/gpu/{id}']['put']>,
  'name' | 'username' | 'resourceGroupId' | 'sshKeyId'
>;
export type _GpuBulkStartBody = Requires<BodyOf<paths['/resource/gpu/bulk/start']['post']>, 'ids'>;
export type _GpuBulkStopBody = Requires<BodyOf<paths['/resource/gpu/bulk/stop']['post']>, 'ids'>;
export type _GpuBulkResetBody = Requires<BodyOf<paths['/resource/gpu/bulk/reset']['post']>, 'ids'>;
export type _GpuBulkDeleteBody = Requires<BodyOf<paths['/resource/gpu/bulk/delete']['post']>, 'ids'>;

// — Volumes —

export type _VolumeCreateBody = Requires<
  BodyOf<paths['/resource/volumes']['post']>,
  'name' | 'datacenterId' | 'skuId' | 'resourceGroupId'
>;
export type _VolumeResizeBody = Requires<BodyOf<paths['/resource/volumes/{id}/resize']['put']>, 'newSizeGb'>;
export type _VolumeAttachBody = Requires<BodyOf<paths['/resource/volumes/{id}/attach']['put']>, 'virtualMachineId'>;
export type _VolumeBulkDeleteBody = Requires<BodyOf<paths['/resource/volumes/bulk/delete']['post']>, 'ids'>;
export type _VolumeBulkDetachBody = Requires<BodyOf<paths['/resource/volumes/bulk/detach']['post']>, 'ids'>;

// — Custom images —

export type _CustomImageUpdateBody = Requires<
  BodyOf<paths['/resource/custom-images/{id}']['put']>,
  | 'name'
  | 'description'
  | 'username'
  | 'uefi'
  | 'active'
  | 'config'
  | 'networkHotplug'
  | 'diskController'
  | 'networkAdapter'
>;
type CustomImageUpdateConfig = NonNullable<BodyOf<paths['/resource/custom-images/{id}']['put']>['config']>;
export type _CustomImageUpdateConfigFields = Requires<CustomImageUpdateConfig, 'type'>;
export type _CustomImageBulkEditBody = Requires<
  BodyOf<paths['/resource/custom-images/bulk/edit']['post']>,
  'ids' | 'data'
>;
type CustomImageBulkEditData = NonNullable<BodyOf<paths['/resource/custom-images/bulk/edit']['post']>['data']>;
export type _CustomImageBulkEditDataFields = Requires<CustomImageBulkEditData, 'active' | 'config' | 'networkHotplug'>;
type CustomImageBulkEditConfig = NonNullable<CustomImageBulkEditData['config']>;
export type _CustomImageBulkEditConfigFields = Requires<CustomImageBulkEditConfig, 'type'>;
export type _CustomImageBulkDeleteBody = Requires<BodyOf<paths['/resource/custom-images/bulk/delete']['post']>, 'ids'>;
export type _CustomImageDeployBody = Requires<
  BodyOf<paths['/resource/custom-images/{id}/deployments']['post']>,
  'datacenterIds'
>;
export type _CustomImageCreateBody = Requires<
  BodyOf<paths['/resource/custom-images']['post']>,
  | 'name'
  | 'imageType'
  | 'osFamily'
  | 'filename'
  | 'format'
  | 'contentLength'
  | 'uefi'
  | 'description'
  | 'diskController'
  | 'networkAdapter'
>;
export type _CustomImageRefreshPartUrlsBody = Requires<
  BodyOf<paths['/resource/custom-images/{id}/refresh-part-urls']['post']>,
  'partNumbers'
>;
export type _CustomImageCompleteMultipartBody = Requires<
  BodyOf<paths['/resource/custom-images/{id}/complete-multipart']['post']>,
  'parts'
>;
type CompleteMultipartPart = Element<
  NonNullable<BodyOf<paths['/resource/custom-images/{id}/complete-multipart']['post']>['parts']>
>;
export type _CustomImageCompleteMultipartPartFields = Requires<CompleteMultipartPart, 'partNumber' | 'etag'>;

// — SSH keys —

type SshKeyGenerateBranch = Extract<BodyOf<paths['/resource/ssh-keys']['post']>, { type: 'generate' }>;
/** `Requires` over `never` passes for any field, so a drifted discriminant has to fail on its own. */
export type _SshKeyGenerateBranchExists = AssertTrue<Not<IsNever<SshKeyGenerateBranch>>>;
export type _SshKeyGenerateBody = Requires<SshKeyGenerateBranch, 'type' | 'name' | 'algorithm' | 'passphrase'>;
type SshKeyUploadBranch = Extract<BodyOf<paths['/resource/ssh-keys']['post']>, { type: 'upload' }>;
export type _SshKeyUploadBranchExists = AssertTrue<Not<IsNever<SshKeyUploadBranch>>>;
export type _SshKeyUploadBody = Requires<SshKeyUploadBranch, 'type' | 'name' | 'publicKey'>;
export type _SshKeyBulkDeleteBody = Requires<BodyOf<paths['/resource/ssh-keys/bulk/delete']['delete']>, 'ids'>;
export type _SshKeyRenameBody = Requires<BodyOf<paths['/resource/ssh-keys/{id}']['put']>, 'name'>;
export type _SshKeyDefaultBody = Requires<BodyOf<paths['/resource/ssh-keys/{id}']['patch']>, 'isDefault'>;

// — Users —

/** `user invite` sends the invite branch, naming its `action` rather than leaving it to the default. */
type UserInviteBranch = Extract<BodyOf<paths['/users']['post']>, { action?: 'invite' }>;
export type _UserInviteBranchExists = AssertTrue<Not<IsNever<UserInviteBranch>>>;
export type _UserInviteBody = Requires<
  UserInviteBranch,
  'email' | 'firstName' | 'lastName' | 'action' | 'roleNames' | 'resourceGroupIds'
>;
export type _UserUpdateBody = Requires<BodyOf<paths['/users/{id}']['put']>, 'firstName' | 'lastName' | 'entityId'>;
export type _UserBulkDeleteBody = Requires<BodyOf<paths['/users/bulk/delete']['post']>, 'ids'>;
export type _UserBulkResendInviteBody = Requires<BodyOf<paths['/users/bulk/resend-invite']['post']>, 'ids'>;
export type _UserBulkAssignRolesBody = Requires<
  BodyOf<paths['/users/bulk/assign-roles']['post']>,
  'userIds' | 'roleName'
>;
export type _UserAssignRoleBody = Requires<
  BodyOf<paths['/users/{userId}/roles']['post']>,
  'roleName' | 'resourceGroupId'
>;
export type _UserBulkAssignResourceGroupsBody = Requires<
  BodyOf<paths['/users/bulk/assign-resource-groups']['post']>,
  'userIds' | 'resourceGroupIds'
>;
export type _UserPasswordResetBody = Requires<BodyOf<paths['/users/password-reset-request']['post']>, 'email'>;

// — Roles —

export type _RoleCreateBody = Requires<
  BodyOf<paths['/roles']['post']>,
  'name' | 'displayName' | 'description' | 'permissions'
>;
export type _RoleUpdateBody = Requires<
  BodyOf<paths['/roles/{id}']['put']>,
  'displayName' | 'description' | 'permissions'
>;
type RoleCreatePermission = Element<NonNullable<BodyOf<paths['/roles']['post']>['permissions']>>;
export type _RoleCreatePermissionFields = Requires<RoleCreatePermission, 'resource' | 'action'>;
type RoleUpdatePermission = Element<NonNullable<BodyOf<paths['/roles/{id}']['put']>['permissions']>>;
export type _RoleUpdatePermissionFields = Requires<RoleUpdatePermission, 'resource' | 'action'>;

// — Resource groups —

export type _ResourceGroupCreateBody = Requires<BodyOf<paths['/resource-groups']['post']>, 'name' | 'description'>;
export type _ResourceGroupUpdateBody = Requires<BodyOf<paths['/resource-groups/{id}']['put']>, 'name' | 'description'>;
export type _ResourceGroupBulkDeleteBody = Requires<BodyOf<paths['/resource-groups/bulk/delete']['post']>, 'ids'>;
export type _ResourceGroupAddMemberBody = Requires<BodyOf<paths['/resource-groups/{id}/members']['post']>, 'userId'>;
export type _ResourceGroupBulkAddMembersBody = Requires<
  BodyOf<paths['/resource-groups/bulk/add-members']['post']>,
  'userIds' | 'resourceGroupIds'
>;

// — API keys —

export type _ApiKeyCreateBody = Requires<
  BodyOf<paths['/auth/api-keys/me']['post']>,
  'name' | 'roleId' | 'expiresInDays'
>;
export type _ApiKeyStatusBody = Requires<BodyOf<paths['/auth/api-keys/{keyId}/status']['patch']>, 'enabled'>;

// — Audit log —

export type _AuditRetentionBody = Requires<BodyOf<paths['/audit-logs/retention']['put']>, 'retentionMonths'>;
export type _AuditExportBody = Requires<
  BodyOf<paths['/audit-logs/exports']['post']>,
  'windowStart' | 'windowEnd' | 'format' | 'filters'
>;

// — Jobs —

export type _JobsBatchBody = Requires<BodyOf<paths['/resource/jobs']['post']>, 'jobIds'>;

// ── Bulk operations ────────────────────────────────────────────────────────
//
// The bulk endpoints answer in three shapes: per-item results with a summary
// from the synchronous ones, one job per item from the asynchronous ones, and
// both halves at once from a custom image delete.

export type BulkSync = Ok<paths['/resource/virtual-machines/bulk/start']['post']>;
/**
 * One job per item, as the VM bulk delete answers. The volume bulk delete and
 * detach and the GPU bulk delete share the structure with a different
 * `resource` type; only `job` is read from any of them.
 */
export type BulkJobsAccepted = Accepted<paths['/resource/virtual-machines/bulk/delete']['post']>;
export type CustomImageBulkDeleteAccepted = Accepted<paths['/resource/custom-images/bulk/delete']['post']>;

// ── Catalogs ───────────────────────────────────────────────────────────────
//
// The catalogs a create reads its ids from: images grouped by category, VM
// sizes grouped by category, and volume sizes grouped by type.

export type CatalogImageGroup = Element<Ok<paths['/resource/data-centers/{id}/virtual-machine-images']['get']>>;
export type CatalogImage = Element<NonNullable<CatalogImageGroup['images']>>;
export type VmSizeCatalog = Ok<paths['/resource/data-centers/{id}/virtual-machine-sizes']['get']>;
export type VmSizeCategory = Element<VmSizeCatalog['categories']>;
export type VmSize = Element<VmSizeCategory['sizes']>;
export type VolumeSizeCatalog = Ok<paths['/resource/data-centers/{id}/volume-sizes']['get']>;
export type VolumeTypeGroup = Element<NonNullable<VolumeSizeCatalog['volumeTypes']>>;

/** One data center as the catalog lists it; the resources that live in one embed their own. */
export type Datacenter = Element<Ok<paths['/resource/data-centers']['get']>>;
export type _DatacenterFields = Requires<Datacenter, 'vpcCapable' | 'l2Capable' | 'vpnCapable'>;

// ── Site-to-site VPN ───────────────────────────────────────────────────────
//
// The list table, the detail, the parameter sheet a customer configures their
// own device from, both write bodies and the gateway. A rename on any of them
// would print an em dash with the type-check green.
//
// `gatewayKind` is guarded although nothing renders it yet: a field nothing
// reads is the one whose rename goes unnoticed, and the sheet will carry it.
// `job` is guarded on every 202 because `maybeWaitAll` drops an undefined id,
// so a rename there turns `--wait` into a silent no-op rather than an error.

type VpnConnectionItem = Element<Ok<paths['/resource/vpcs/{id}/vpn-connections']['get']>>;
export type _VpnConnectionFields = Requires<
  VpnConnectionItem,
  | 'id'
  | 'name'
  | 'description'
  | 'state'
  | 'providerState'
  | 'failureReason'
  | 'gatewayKind'
  | 'localEndpointAddress'
  | 'peerAddress'
  | 'peerCidrs'
  | 'ikeVersion'
  | 'encryption'
  | 'integrity'
  | 'dhGroup'
  | 'pfsGroup'
  | 'ikeLifetimeSeconds'
  | 'ipsecLifetimeSeconds'
  | 'dpd'
  | 'desiredApplied'
  | 'heldBy'
  | 'createdAt'
  | 'updatedAt'
>;

export type ResourceGroupListItem = Element<Ok<paths['/resource-groups']['get']>>;
/** The fields `resource-group list` renders. */
export type _ResourceGroupListFields = Requires<
  ResourceGroupListItem,
  'isDefault' | 'userCount' | 'resourceCounts' | 'description' | 'createdAt'
>;
export type ResourceGroupDetail = Ok<paths['/resource-groups/{id}']['get']>;
export type ResourceGroupMember = components['schemas']['ResourceGroupMember'];

/**
 * The resource group detail, which is paginated inside a single object.
 *
 * `totalPages` is how the detail says its `members` array is not all of them,
 * and the count beside "every live user belongs to it" is wrong without it.
 * The committed spec's detail model declares it, and declares it required, so
 * it is guarded here like anything else the CLI reads.
 */
export type _ResourceGroupDetailFields = Requires<
  ResourceGroupDetail,
  'isDefault' | 'members' | 'resourceCounts' | 'totalPages'
>;

type VpnConnectionDetailShape = Ok<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}']['get']>;
export type _VpnDetailFields = Requires<VpnConnectionDetailShape, 'parameterSheet'>;
export type _VpnParameterSheetFields = Requires<
  NonNullable<VpnConnectionDetailShape['parameterSheet']>,
  | 'reservedGatewayBlock'
  | 'localEndpointAddress'
  | 'localNetworks'
  | 'ikeVersion'
  | 'encryption'
  | 'integrity'
  | 'dhGroup'
  | 'pfsGroup'
  | 'ikeLifetimeSeconds'
  | 'ipsecLifetimeSeconds'
  | 'dpd'
>;

/** Every VPN connection 202 — create, update, reset, retry, delete — answers this shape. */
export type VpnConnectionAccepted = Accepted<paths['/resource/vpcs/{id}/vpn-connections']['post']>;
export type _VpnCreateAccepted = Requires<VpnConnectionAccepted, 'job' | 'resource'>;

export type _VpnGatewayFields = Requires<
  Ok<paths['/resource/vpcs/{id}/vpn-gateway']['get']>,
  | 'id'
  | 'vpcId'
  | 'kind'
  | 'state'
  | 'address'
  | 'reservedBlock'
  | 'failureReason'
  | 'heldBy'
  | 'createdAt'
  | 'updatedAt'
>;
/** Every VPN gateway 202 — build, retry, delete — answers this shape. */
export type VpnGatewayAccepted = Accepted<paths['/resource/vpcs/{id}/vpn-gateway']['post']>;
export type _VpnGatewayAccepted = Requires<VpnGatewayAccepted, 'job' | 'resource'>;

// The 202s the CLI reads only the job from. Each is what --wait follows.
export type _VpnUpdateAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}']['put']>,
  'job'
>;
export type _VpnResetAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}/reset']['post']>,
  'job'
>;
export type _VpnDeleteAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}']['delete']>,
  'job'
>;
export type _VpnGatewayDeleteAccepted = Requires<Accepted<paths['/resource/vpcs/{id}/vpn-gateway']['delete']>, 'job'>;

// ── Retries ────────────────────────────────────────────────────────────────
//
// Each retry reads only the job from its 202, and that job is what --wait
// follows, so a rename there would turn --wait into a silent no-op.

export type _VmRetryAccepted = Requires<VmAccepted, 'job'>;
export type _GpuRetryAccepted = Requires<GpuAccepted, 'job'>;
export type _VolumeRetryAccepted = Requires<VolumeAccepted, 'job'>;
export type _L2SegmentRetryAccepted = Requires<Accepted<paths['/resource/l2-segments/{id}/retry']['post']>, 'job'>;
export type _CustomImageDeploymentRetryAccepted = Requires<CustomImageDeploymentAccepted, 'job'>;
export type _VpcRetryAccepted = Requires<Accepted<paths['/resource/vpcs/{id}/retry']['post']>, 'job'>;
export type _SubnetRetryAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/subnets/{subnetId}/retry']['post']>,
  'job'
>;
export type _NsgRetryAccepted = Requires<Accepted<paths['/resource/vpcs/{id}/nsgs/{nsgId}/retry']['post']>, 'job'>;
export type _PublicIpRetryAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/public-ips/{ipId}/retry']['post']>,
  'job'
>;
export type _VpnRetryAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/vpn-connections/{connectionId}/retry']['post']>,
  'job'
>;
export type _VpnGatewayRetryAccepted = Requires<
  Accepted<paths['/resource/vpcs/{id}/vpn-gateway/retry']['post']>,
  'job'
>;
