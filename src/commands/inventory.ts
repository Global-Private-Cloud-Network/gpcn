// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { printOutput, type OutputFormat } from '../lib/output.js';
import { yesNo } from '../lib/flags.js';
import {
  resolveDatacenterId,
  listImages,
  listVmSizes,
  listVolumeTypes,
  listRescueIsos,
} from '../lib/resolveCatalog.js';
import { resolveVmId } from '../lib/resolveCompute.js';
import { outputOption } from '../lib/options.js';
import type { CatalogImage, Datacenter } from '../api/contract.js';

export function registerInventory(program: Command): void {
  const dc = program.command('dc').description('List available data centers');
  dc.addOption(outputOption())
    .option('--region <region>', 'Filter by exact region name')
    .option('--country <country>', 'Filter by exact country name')
    .option('--gpu', 'Only data centers that accept GPU provisioning')
    .option('--vpc', 'Only data centers where VPC subnets can be created')
    .option('--l2', 'Only data centers where L2 segments can be created')
    .option('--vpn', 'Only data centers where a VPN gateway can be built')
    .option('--search <query>', 'Search data centers')
    .action(async (opts) => {
      try {
        // The filter is `regionName`, not `region`; the latter is accepted and
        // ignored, so every result comes back unfiltered.
        const res = await get<Partial<Datacenter>[]>('resource/data-centers', {
          regionName: opts.region,
          countryName: opts.country,
          gpuEnabled: opts.gpu ? true : undefined,
          vpcCapable: opts.vpc ? true : undefined,
          l2Capable: opts.l2 ? true : undefined,
          vpnCapable: opts.vpn ? true : undefined,
          search: opts.search,
          limit: 100,
        });
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Code', 'Name', 'Region', 'Country', 'GPU', 'VPC', 'L2', 'VPN'],
          items.map((d) => [
            d.id ?? '—',
            d.code ?? '—',
            d.name ?? '—',
            d.regionName ?? '—',
            d.countryName ?? '—',
            yesNo(d.gpuEnabled),
            yesNo(d.vpcCapable),
            yesNo(d.l2Capable),
            yesNo(d.vpnCapable),
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  const inventory = program.command('inventory').description('Browse available VM sizes, volume sizes and images');

  inventory
    .command('vm-sizes')
    .description('List available VM sizes with the SKU ID used to create or upgrade')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .option('--vm <vm>', 'Restrict to sizes this VM can be upgraded to: VM ID or name')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const vmId = opts.vm ? await resolveVmId(opts.vm) : undefined;
        const sizes = await listVmSizes(datacenterId, vmId);
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          sizes,
          ['SKU Code', 'Name', 'vCPU', 'RAM (GB)', 'Disk (GB)', 'SKU ID'],
          sizes.map((s) => [
            s.skuCode ?? '—',
            s.name ?? '—',
            s.cpu ?? '—',
            s.ram ?? '—',
            s.disk ?? '—',
            s.skuId ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  inventory
    .command('volume-sizes')
    .description('List available volume types and sizes with their SKU IDs')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const groups = await listVolumeTypes(datacenterId);
        const fmt = opts.output as OutputFormat;
        const rows = groups.flatMap((g) =>
          (g.availableSizes ?? []).map((s) => [
            g.componentCode ?? '—',
            g.name ?? '—',
            s.sizeGb ?? '—',
            s.displayName ?? '—',
            s.skuId ?? '—',
          ]),
        );
        printOutput(fmt, groups, ['Type Code', 'Type', 'Size (GB)', 'Display Name', 'SKU ID'], rows);
      } catch (err) {
        handleError(err);
      }
    });

  inventory
    .command('rescue-isos')
    .description('List the ISOs a VM can be rescued from (not the same as OS images)')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const isos = await listRescueIsos(datacenterId);
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          isos,
          ['ID', 'Name'],
          isos.map((i) => [i.id ?? '—', i.name ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });

  inventory
    .command('images')
    .description('List available OS images')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .option('--search <query>', 'Filter images by name')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        // The endpoint groups images by category, so flatten before display.
        let images: CatalogImage[] = await listImages(datacenterId);
        if (opts.search) {
          const needle = String(opts.search).toLowerCase();
          images = images.filter((i) => i.name?.toLowerCase().includes(needle));
        }
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          images,
          ['ID', 'Name', 'Source', 'Username'],
          images.map((i) => [i.id ?? '—', i.name ?? '—', i.source ?? '—', i.username ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });
}
