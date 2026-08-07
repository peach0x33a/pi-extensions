import { describe, expect, it } from "vitest";
import { FILLABLE_FIELDS, getEffortThinkingLevelMap, modelFromModelsDev } from "../field-mapper";
import { model } from "./fixtures";

const ALL_NULL = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
  max: null,
};

describe("getEffortThinkingLevelMap", () => {
  it("maps supported effort values to same-named Pi levels", () => {
    expect(
      getEffortThinkingLevelMap([{ type: "effort", values: ["low", "medium", "high"] }]),
    ).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("maps a none effort value to the off level", () => {
    expect(getEffortThinkingLevelMap([{ type: "effort", values: ["none", "high"] }])).toEqual({
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("ignores default and null values in the effort list", () => {
    expect(
      getEffortThinkingLevelMap([{ type: "effort", values: ["default", null, "medium"] }]),
    ).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: "medium",
      high: null,
      xhigh: null,
      max: null,
    });
  });

  it("maps the real models.dev deepseek-v4-flash shape (toggle + effort low/high/max)", () => {
    expect(
      getEffortThinkingLevelMap([
        { type: "toggle" },
        { type: "effort", values: ["low", "high", "max"] },
      ]),
    ).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
  });

  it("returns an all-null map when effort is absent or toggle-only", () => {
    expect(getEffortThinkingLevelMap([{ type: "toggle", values: ["on", "off"] }])).toEqual(
      ALL_NULL,
    );
    expect(getEffortThinkingLevelMap(undefined)).toEqual(ALL_NULL);
    expect(getEffortThinkingLevelMap([])).toEqual(ALL_NULL);
    expect(getEffortThinkingLevelMap([{ type: "budget_tokens", values: ["high"] }])).toEqual(
      ALL_NULL,
    );
  });
});

describe("modelFromModelsDev", () => {
  it("derives thinkingLevelMap from effort reasoning options", () => {
    const result = modelFromModelsDev(
      "deepseek-v4-flash",
      model({
        reasoning_options: [
          { type: "effort", values: ["none", "low", "medium", "high"] },
          { type: "toggle", values: ["on", "off"] },
        ],
      }),
    );
    expect(result.thinkingLevelMap).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("emits an all-null map for models without effort options", () => {
    const result = modelFromModelsDev(
      "deepseek-v4-flash",
      model({ reasoning_options: [{ type: "toggle", values: ["on", "off"] }] }),
    );
    expect(result.thinkingLevelMap).toEqual(ALL_NULL);
  });
});

describe("FILLABLE_FIELDS", () => {
  it("includes thinkingLevelMap so it is tracked and filtered automatically", () => {
    expect(FILLABLE_FIELDS).toContain("thinkingLevelMap");
  });
});
