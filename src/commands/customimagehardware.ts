// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The two hardware settings an image carries for the VMs made from it, shared
// by `gpcn custom-image upload` and `gpcn custom-image update`.

import { printError } from '../lib/output.js';
import { fail } from '../lib/exit.js';

const DISK_CONTROLLERS = ['virtio', 'sata'];
const NETWORK_ADAPTERS = ['virtio', 'e1000'];

/**
 * The hardware fields the flags ask for, refused here when the API would
 * refuse them, because an upload is better stopped before the transfer.
 */
export function hardwareFields(opts: { diskController?: string; networkAdapter?: string }): {
  diskController?: string;
  networkAdapter?: string;
} {
  const fields: { diskController?: string; networkAdapter?: string } = {};
  if (opts.diskController !== undefined) {
    if (!DISK_CONTROLLERS.includes(opts.diskController)) {
      printError(`Unknown disk controller '${opts.diskController}'. Use: ${DISK_CONTROLLERS.join(', ')}`);
      fail();
    }
    fields.diskController = opts.diskController;
  }
  if (opts.networkAdapter !== undefined) {
    if (!NETWORK_ADAPTERS.includes(opts.networkAdapter)) {
      printError(`Unknown network adapter '${opts.networkAdapter}'. Use: ${NETWORK_ADAPTERS.join(', ')}`);
      fail();
    }
    fields.networkAdapter = opts.networkAdapter;
  }
  return fields;
}
