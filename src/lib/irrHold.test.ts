import { describe, it, expect } from "vitest";
import { irrbbLowHeld } from "./actionSurface";

const row = (ticker: string, irrBbRaw: unknown, irrHoldRaw: unknown) => ({ ticker, heldStatus: "HELD", irrBbRaw, irrHoldRaw });

describe("R23 reads IRR-HOLD (OB §3.4.8c)", () => {
  it("ONT IRR-BB 17.1% / IRR-HOLD 17.1% → no card", () => {
    expect(irrbbLowHeld([row("ONT", "17.1%", "17.1%")])).toEqual([]);
  });
  it("IQE.L IRR-BB 3.4% / IRR-HOLD 18.7% → no card", () => {
    expect(irrbbLowHeld([row("IQE.L", "3.4%", "18.7%")])).toEqual([]);
  });
  it("6324.T IRR-HOLD -1.2% → RED", () => {
    const [r] = irrbbLowHeld([row("6324.T", "20%", "-1.2%")]);
    expect(r.severity).toBe("RED");
    expect(r.text.startsWith("IRR-HOLD -1.2%")).toBe(true);
    expect(r.text).not.toContain("IRR-HOLD missing");
  });
  it("blank IRR-HOLD falls back to IRR-BB and flags IRR-HOLD missing", () => {
    const [r] = irrbbLowHeld([row("XYZ", "3.4%", "")]);
    expect(r.severity).toBe("RED");
    expect(r.irr).toBeCloseTo(3.4);
    expect(r.text).toContain("IRR-HOLD missing");
  });
});
