import { describe, expect, it } from "vitest";

import { LEGACY_ROOT_CASES } from "@/lib/workflow/p2/legacy-root-cases";
import { legacyCaseRowToDomain } from "@/lib/workflow/p2/legacy-root-case-map";
import {
  deriveLegacyCurrentWorkflowId,
  deriveLegacyRootState,
  detectLegacyGroupConflict,
} from "@/lib/workflow/p2/legacy-root-conflicts";

describe("t07-p2 legacy root 表驱动（TS 侧基准）", () => {
  it.each(LEGACY_ROOT_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const rows = c.rows.map(legacyCaseRowToDomain);
    expect(deriveLegacyRootState(rows)).toBe(c.state);
    expect(deriveLegacyCurrentWorkflowId(rows)).toBe(c.current);
    expect(detectLegacyGroupConflict(rows)).toBe(c.state === "conflict_frozen");
  });
});
