// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { ambiguous, includesFold, isUuid, notFound, resolveId } from './resolve.js';
import type {
  CatalogImage,
  CatalogImageGroup,
  CustomImageListItem,
  Datacenter,
  GpuInventory,
  VmSize,
  VmSizeCatalog,
  VmSizeCategory,
  VolumeSizeCatalog,
  VolumeTypeGroup,
} from '../api/contract.js';

// ── Catalog lookups ────────────────────────────────────────────────────────
//
// Creating a resource needs UUIDs the user does not have to hand: a datacenter
// id, an image id, and a SKU id. Each comes from a catalog endpoint keyed by
// datacenter, so these helpers turn the human-facing name or code the user
// typed into the identifier the API expects.

export async function resolveDatacenterId(nameOrCode: string): Promise<string> {
  if (isUuid(nameOrCode)) return nameOrCode;

  let res;
  try {
    res = await get<Partial<Datacenter>[]>('resource/data-centers', { limit: 100 });
  } catch (err) {
    handleError(err);
  }

  const items = Array.isArray(res.data) ? res.data : [];
  const needle = nameOrCode.toLowerCase();
  const exact = items.filter((d) => d.code?.toLowerCase() === needle || d.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = items.filter((d) => d.name?.toLowerCase().includes(needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'data center',
      nameOrCode,
      partial.map((d) => `${d.code ?? '—'}  ${d.name ?? '—'}`),
    );
  }

  notFound(
    'Data center',
    nameOrCode,
    items.map((d) => `${d.code ?? '—'}  ${d.name ?? '—'}`),
  );
}

/** The images endpoint returns images grouped by category; callers want them flat. */
export async function listImages(datacenterId: string): Promise<CatalogImage[]> {
  let res;
  try {
    res = await get<CatalogImageGroup[]>(`resource/data-centers/${datacenterId}/virtual-machine-images`);
  } catch (err) {
    handleError(err);
  }
  const groups = Array.isArray(res.data) ? res.data : [];
  return groups.flatMap((g) => g.images ?? []);
}

export async function resolveImageId(datacenterId: string, nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  const images = await listImages(datacenterId);
  const needle = nameOrId.toLowerCase();

  const exact = images.filter((i) => i.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = images.filter((i) => i.name?.toLowerCase().includes(needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'image',
      nameOrId,
      partial.map((i) => i.name ?? '—'),
    );
  }

  notFound(
    'Image',
    nameOrId,
    images.map((i) => i.name ?? '—'),
  );
}

export async function listVmSizes(datacenterId: string, vmId?: string): Promise<Partial<VmSize>[]> {
  let res;
  try {
    res = await get<VmSizeCatalog>(`resource/data-centers/${datacenterId}/virtual-machine-sizes`, { vmId });
  } catch (err) {
    handleError(err);
  }
  return (res.data?.categories ?? []).flatMap((c: Partial<VmSizeCategory>) => c.sizes ?? []);
}

/**
 * Resolves a VM size to the `skuId` that create and resize submit. Accepts a
 * SKU code ("vm-gen-small-1"), a display name, or a UUID passed straight through.
 */
export async function resolveVmSkuId(datacenterId: string, nameOrCode: string, vmId?: string): Promise<string> {
  if (isUuid(nameOrCode)) return nameOrCode;

  const sizes = await listVmSizes(datacenterId, vmId);
  const needle = nameOrCode.toLowerCase();

  const exact = sizes.filter((s) => s.skuCode?.toLowerCase() === needle || s.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].skuId) return exact[0].skuId;

  const partial = sizes.filter((s) => includesFold(s.skuCode, needle) || includesFold(s.name, needle));
  if (partial.length === 1 && partial[0].skuId) return partial[0].skuId;
  if (partial.length > 1) {
    ambiguous(
      'VM size',
      nameOrCode,
      partial.map((s) => `${s.skuCode ?? '—'}  ${s.name ?? '—'}`),
    );
  }

  notFound(
    'VM size',
    nameOrCode,
    sizes.map((s) => `${s.skuCode ?? '—'}  ${s.name ?? '—'} (${s.cpu ?? '?'} vCPU, ${s.ram ?? '?'} GB)`),
  );
}

export async function listVolumeTypes(datacenterId: string): Promise<VolumeTypeGroup[]> {
  let res;
  try {
    res = await get<VolumeSizeCatalog>(`resource/data-centers/${datacenterId}/volume-sizes`);
  } catch (err) {
    handleError(err);
  }
  return res.data?.volumeTypes ?? [];
}

/**
 * Volumes are provisioned by SKU, and the SKU encodes both the type and the
 * size — the API rejects a separate `sizeGb`. So a requested size only resolves
 * if the catalog offers that exact size for the chosen type.
 */
export async function resolveVolumeSkuId(datacenterId: string, sizeGb: number, type?: string): Promise<string> {
  const groups = await listVolumeTypes(datacenterId);

  const candidates =
    type === undefined
      ? groups
      : groups.filter((g) => {
          const needle = type.toLowerCase();
          return includesFold(g.componentCode, needle) || includesFold(g.name, needle);
        });

  if (candidates.length === 0) {
    notFound(
      'Volume type',
      type ?? '',
      groups.map((g) => `${g.componentCode ?? '—'}  ${g.name ?? '—'}`),
    );
  }

  const matches = candidates.flatMap((g) =>
    (g.availableSizes ?? [])
      .filter((s) => s.sizeGb === sizeGb && s.skuId)
      .map((s) => ({ group: g, size: s, skuId: s.skuId! })),
  );

  if (matches.length === 1) return matches[0].skuId;
  if (matches.length > 1) {
    ambiguous(
      'volume size',
      `${sizeGb} GB`,
      matches.map((m) => `${m.group.componentCode ?? '—'}  ${m.size.displayName ?? `${sizeGb} GB`}`),
    );
  }

  const offered = candidates.flatMap((g) =>
    (g.availableSizes ?? []).map((s) => `${g.componentCode ?? '—'}  ${s.sizeGb ?? '?'} GB  ${s.displayName ?? ''}`),
  );
  notFound('Volume size', `${sizeGb} GB`, offered);
}

/** One GPU series and where it is available, as the inventory reports it. */
type GpuSeries = GpuInventory['series'][number];

export async function listGpuSeries(params?: { code?: string; datacenterId?: string }): Promise<GpuSeries[]> {
  let res;
  try {
    res = await get<GpuInventory>('resource/gpu/inventory', {
      code: params?.code,
      datacenterId: params?.datacenterId,
    });
  } catch (err) {
    handleError(err);
  }
  return res.data?.series ?? [];
}

export async function resolveGpuSeriesId(nameOrCode: string, datacenterId?: string): Promise<string> {
  if (isUuid(nameOrCode)) return nameOrCode;

  const series = await listGpuSeries({ datacenterId });
  const needle = nameOrCode.toLowerCase();

  const exact = series.filter((s) => s.code?.toLowerCase() === needle || s.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = series.filter((s) => includesFold(s.code, needle) || includesFold(s.name, needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'GPU series',
      nameOrCode,
      partial.map((s) => `${s.code ?? '—'}  ${s.name ?? '—'}`),
    );
  }

  notFound(
    'GPU series',
    nameOrCode,
    series.map((s) => `${s.code ?? '—'}  ${s.name ?? '—'}`),
  );
}

/**
 * Lists the ISOs a VM can be rescued from in a datacenter.
 *
 * These are not the bootable OS templates that
 * `/data-centers/{id}/virtual-machine-images` returns — rescue boots from an
 * ISO, which the API serves from the custom-images collection behind an
 * imageType filter. Passing an OS image id here fails with "Source image not
 * found or not available in this datacenter".
 */
export async function listRescueIsos(datacenterId: string): Promise<Partial<CustomImageListItem>[]> {
  let res;
  try {
    res = await get<Partial<CustomImageListItem>[]>('resource/custom-images', {
      filter: { datacenterId, imageType: 'iso', active: 'true' },
      limit: 100,
    });
  } catch (err) {
    handleError(err);
  }
  return Array.isArray(res.data) ? res.data : [];
}

export async function resolveRescueIsoId(datacenterId: string, nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  const isos = await listRescueIsos(datacenterId);
  const needle = nameOrId.toLowerCase();

  const exact = isos.filter((i) => i.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = isos.filter((i) => includesFold(i.name, needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'rescue ISO',
      nameOrId,
      partial.map((i) => `${i.id ?? '—'}  ${i.name ?? '—'}`),
    );
  }

  notFound(
    'Rescue ISO',
    nameOrId,
    isos.map((i) => `${i.id ?? '—'}  ${i.name ?? '—'}`),
  );
}

// ── Custom images ──────────────────────────────────────────────────────────

/**
 * Resolves a custom image name to its id.
 *
 * Deliberately not scoped to a datacenter: an image exists at the tenant level
 * and is deployed to datacenters afterwards, so it is resolvable before it has
 * been deployed anywhere. `resolveRescueIsoId` is the datacenter-scoped
 * lookup, and only for ISOs a VM can actually boot.
 */
export async function resolveCustomImageId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/custom-images', 'custom image');
}
