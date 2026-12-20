/* ── Saved skills as a model reads them ──────────────────────────────────── */

import { fenceUntrustedData } from "../agent-loop/untrusted-fence";

/**
 * A saved skill as a model sees it: the description and steps a model wrote are
 * fenced. The name is limited to `[A-Za-z0-9_-]` on save and stays callable.
 */
export function skillForModel<
  T extends { description: string; steps_json?: string },
>(skill: T): T {
  return {
    ...skill,
    description: fenceUntrustedData(skill.description, "workflow-skill"),
    ...(skill.steps_json === undefined
      ? {}
      : { steps_json: fenceUntrustedData(skill.steps_json, "workflow-skill-steps") }),
  };
}
