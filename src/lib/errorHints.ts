// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * The next step to print under an API refusal that has one.
 *
 * Some refusals name a thing the caller has to do first but not the command
 * that does it. `VPN_GATEWAY_REQUIRED` is the worked case: the API says
 * "Create the VPC's VPN gateway before creating a VPN connection", which is
 * accurate and still leaves the reader hunting, because the command that
 * creates it lives two levels down in a different group. The sentence the API
 * owns stays the API's; this adds the line it cannot know.
 *
 * Keyed on the machine code rather than the message, so a reworded sentence
 * does not silently drop the hint.
 *
 * A hint is a plain string where the code says everything on its own, or a
 * function of the refusal's details where it does not. `RESOURCE_BUSY` needs
 * the second form: its sentence names the work holding the resource but not
 * the job doing it, and the job id is in the details alone — so the hint is
 * built from them, and a refusal that does not carry one gets the read that
 * finds the job rather than a command with a placeholder in it.
 */

/**
 * The job holding the resource, when the refusal names one.
 *
 * Read off `details.heldBy`, which every resource read also carries. A holder
 * without a string `jobId` reads as none, because there is nothing to follow.
 */
function heldBy(details: unknown): { jobId: string } | undefined {
  const held = (details as { error?: { details?: { heldBy?: unknown } } } | undefined)?.error?.details?.heldBy;
  if (typeof held !== 'object' || held === null) return undefined;
  const jobId = (held as { jobId?: unknown }).jobId;
  return typeof jobId === 'string' ? { jobId } : undefined;
}

type Hint = string | ((details: unknown) => string | undefined);

export const ERROR_HINTS: Readonly<Record<string, Hint | undefined>> = {
  VPN_GATEWAY_REQUIRED: "Create it first with 'gpcn vpc vpn gateway create <vpc> --wait'.",
  VPN_GATEWAY_NOT_FOUND: "Create one with 'gpcn vpc vpn gateway create <vpc> --wait'.",
  VPN_GATEWAY_EXISTS: "Read the one it has with 'gpcn vpc vpn gateway get <vpc>'.",
  VPN_GATEWAY_IN_USE: "List what still terminates on it with 'gpcn vpc vpn list <vpc>'.",
  VPN_GATEWAY_NOT_READY: "Check how far it has got with 'gpcn vpc vpn gateway get <vpc>'.",
  // VPN_GATEWAY_REMOVING has none on purpose. Its sentence already ends "retry
  // in a minute", and a hint that restates the message is noise under it.

  DATACENTER_UNAVAILABLE: "Try again later, or create it in another data center: list them with 'gpcn dc'.",

  // The sentence says what work holds the resource; the platform names the
  // holding job in the refusal's details, and that job is the thing to follow.
  // One route answers the refusal with no details at all, so the fallback
  // points at the read that finds the job. RESOURCE_NOT_RETRYABLE and
  // JOB_NOT_FOUND have none: their sentences already say what to do.
  RESOURCE_BUSY: (details) => {
    const h = heldBy(details);
    return h?.jobId
      ? `Follow it with 'gpcn job wait ${h.jobId}' and retry once it ends.`
      : "Find it with 'gpcn job list --live' and retry once it ends.";
  },
};

/** The hint for a machine code, or undefined when there is nothing useful to add. */
export function hintForErrorCode(code: string | undefined, details?: unknown): string | undefined {
  if (!code) return undefined;
  const hint = ERROR_HINTS[code];
  return typeof hint === 'function' ? hint(details) : hint;
}
