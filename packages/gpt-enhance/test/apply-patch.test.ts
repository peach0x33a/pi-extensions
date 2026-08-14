import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPatch, parseApplyPatch } from "../src/apply-patch";
import {
  APPLY_PATCH_DESCRIPTION,
  APPLY_PATCH_LARK_GRAMMAR,
  createApplyPatchTool,
  registerApplyPatchSupport,
} from "../src/apply-patch-tool";

let directory: string;

function patch(body: string): string {
  return `*** Begin Patch\n${body}\n*** End Patch`;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), `pi-gpt-enhance-apply-${process.pid}-`));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("apply_patch parser", () => {
  it("parses every operation, multiple files, multiple chunks, anchors, and moves", () => {
    const parsed = parseApplyPatch(
      patch(
        [
          "*** Add File: notes/new.txt",
          "+first",
          "+second",
          "*** Delete File: notes/old.txt",
          "*** Update File: src/input.txt",
          "*** Move to: src/output.txt",
          "@@ section two",
          "-before",
          "+after",
          "@@",
          " tail",
          "+done",
          "*** End of File",
        ].join("\n"),
      ),
    );

    expect(parsed.hunks).toEqual([
      { kind: "add", path: "notes/new.txt", contents: "first\nsecond\n" },
      { kind: "delete", path: "notes/old.txt" },
      {
        kind: "update",
        path: "src/input.txt",
        movePath: "src/output.txt",
        chunks: [
          {
            changeContext: "section two",
            oldLines: ["before"],
            newLines: ["after"],
            isEndOfFile: false,
          },
          {
            changeContext: undefined,
            oldLines: ["tail"],
            newLines: ["tail", "done"],
            isEndOfFile: true,
          },
        ],
      },
    ]);
  });

  it.each([
    ["missing begin", "*** Add File: x\n+y\n*** End Patch", "first line"],
    ["missing end", "*** Begin Patch\n*** Add File: x\n+y", "last line"],
    ["unknown header", patch("*** Replace File: x"), "valid hunk header"],
    ["empty add", patch("*** Add File: x"), "Add file hunk"],
    ["empty update", patch("*** Update File: x"), "is empty"],
    ["empty chunk", patch("*** Update File: x\n@@"), "does not contain any lines"],
    ["bad update line", patch("*** Update File: x\n@@\n-old\ninvalid"), "context marker"],
    [
      "line after EOF",
      patch("*** Update File: x\n@@\n-old\n+new\n*** End of File\n+unexpected"),
      "context marker",
    ],
    ["environment id", patch("*** Environment ID: remote"), "valid hunk header"],
  ])("rejects malformed input: %s", (_name, input, message) => {
    expect(() => parseApplyPatch(input)).toThrow(message);
  });

  it("removes exactly one Pi-style leading at sign from paths", () => {
    const parsed = parseApplyPatch(
      patch("*** Add File: @plain.txt\n+one\n*** Add File: @@literal.txt\n+two"),
    );

    expect(parsed.hunks.map((hunk) => hunk.path)).toEqual(["plain.txt", "@literal.txt"]);
  });
});

describe("apply_patch filesystem behavior", () => {
  it("applies all operations and uses virtual state for repeated paths", async () => {
    await writeFile(join(directory, "remove.txt"), "obsolete\n");
    await writeFile(join(directory, "source.txt"), "heading\nleft\ncenter\nright\n");
    await writeFile(join(directory, "moved.txt"), "overwritten\n");

    const summary = await applyPatch(
      patch(
        [
          "*** Add File: nested/value.txt",
          "+draft",
          "*** Update File: nested/value.txt",
          "@@",
          "-draft",
          "+final",
          "*** Delete File: remove.txt",
          "*** Update File: source.txt",
          "*** Move to: moved.txt",
          "@@ heading",
          "-left",
          "+LEFT",
          "@@",
          "-right",
          "+RIGHT",
          "*** End of File",
        ].join("\n"),
      ),
      directory,
    );

    expect(await readFile(join(directory, "nested/value.txt"), "utf8")).toBe("final\n");
    expect(await exists(join(directory, "remove.txt"))).toBe(false);
    expect(await exists(join(directory, "source.txt"))).toBe(false);
    expect(await readFile(join(directory, "moved.txt"), "utf8")).toBe(
      "heading\nLEFT\ncenter\nRIGHT\n",
    );
    expect(summary).toBe(
      "Success. Updated the following files:\n" +
        "A nested/value.txt\n" +
        "M nested/value.txt\n" +
        "M moved.txt\n" +
        "D remove.txt\n",
    );
  });

  it("overwrites an existing Add target and adds a trailing newline to updates", async () => {
    const addTarget = join(directory, "replace.txt");
    const updateTarget = join(directory, "no-newline.txt");
    await writeFile(addTarget, "old add contents\n");
    await writeFile(updateTarget, "old update contents");

    await applyPatch(
      patch(
        [
          "*** Add File: replace.txt",
          "+new add contents",
          "*** Update File: no-newline.txt",
          "@@",
          "-old update contents",
          "+new update contents",
        ].join("\n"),
      ),
      directory,
    );

    expect(await readFile(addTarget, "utf8")).toBe("new add contents\n");
    expect(await readFile(updateTarget, "utf8")).toBe("new update contents\n");
  });

  it("falls back to forward search when an End of File hunk is not at EOF", async () => {
    const path = join(directory, "early.txt");
    await writeFile(path, "target\nmiddle\nend\n");

    await applyPatch(
      patch(
        ["*** Update File: early.txt", "@@", "-target", "+changed", "*** End of File"].join("\n"),
      ),
      directory,
    );

    expect(await readFile(path, "utf8")).toBe("changed\nmiddle\nend\n");
  });

  it("uses an anchor and End of File to select later duplicate regions", async () => {
    const path = join(directory, "duplicates.txt");
    await writeFile(path, "item\nkeep\nmarker\nitem\nkeep\nitem\nkeep\n");

    await applyPatch(
      patch(
        [
          "*** Update File: duplicates.txt",
          "@@ marker",
          "-item",
          "+middle",
          "@@",
          "-item",
          "-keep",
          "+last",
          "*** End of File",
        ].join("\n"),
      ),
      directory,
    );

    expect(await readFile(path, "utf8")).toBe("item\nkeep\nmarker\nmiddle\nkeep\nlast\n");
  });

  it.each([
    ["exact", "key=value\n", "key=value"],
    ["trailing whitespace", "key=value   \n", "key=value"],
    ["surrounding whitespace", "   key=value   \n", "key=value"],
    [
      "Unicode punctuation and spaces",
      "label\u2009=\u00a0\u201cfast\u201d \u2014 top\u2011level\n",
      'label = "fast" - top-level',
    ],
  ])("matches the %s tier", async (_tier, original, expectedLine) => {
    const path = join(directory, "match.txt");
    await writeFile(path, original);

    await applyPatch(
      patch(`*** Update File: match.txt\n@@\n-${expectedLine}\n+matched`),
      directory,
    );

    expect(await readFile(path, "utf8")).toBe("matched\n");
  });

  it("resolves relative paths from cwd and preserves absolute paths", async () => {
    const absolute = join(directory, "absolute.txt");
    const summary = await applyPatch(
      patch(`*** Add File: @relative.txt\n+relative\n*** Add File: @${absolute}\n+absolute`),
      directory,
    );

    expect(await readFile(join(directory, "relative.txt"), "utf8")).toBe("relative\n");
    expect(await readFile(absolute, "utf8")).toBe("absolute\n");
    expect(summary).toBe(`Success. Updated the following files:\nA relative.txt\nA ${absolute}\n`);
  });

  it("groups output as A, M, D while preserving order within each group", async () => {
    await writeFile(join(directory, "m2.txt"), "two\n");
    await writeFile(join(directory, "d2.txt"), "delete two\n");
    await writeFile(join(directory, "m1.txt"), "one\n");
    await writeFile(join(directory, "d1.txt"), "delete one\n");

    const summary = await applyPatch(
      patch(
        [
          "*** Delete File: d2.txt",
          "*** Update File: m2.txt",
          "@@",
          "-two",
          "+TWO",
          "*** Add File: a2.txt",
          "+two",
          "*** Add File: a1.txt",
          "+one",
          "*** Delete File: d1.txt",
          "*** Update File: m1.txt",
          "@@",
          "-one",
          "+ONE",
        ].join("\n"),
      ),
      directory,
    );

    expect(summary).toBe(
      "Success. Updated the following files:\n" +
        "A a2.txt\nA a1.txt\n" +
        "M m2.txt\nM m1.txt\n" +
        "D d2.txt\nD d1.txt\n",
    );
  });

  it.each([
    [
      "later missing source",
      ["*** Add File: should-not-exist.txt", "+created", "*** Delete File: absent.txt"].join("\n"),
    ],
    [
      "later context mismatch",
      [
        "*** Add File: should-not-exist.txt",
        "+created",
        "*** Update File: stable.txt",
        "@@",
        "-not present",
        "+changed",
      ].join("\n"),
    ],
    [
      "virtual parent conflict",
      ["*** Add File: parent", "+file", "*** Add File: parent/child.txt", "+child"].join("\n"),
    ],
  ])("performs zero writes for deterministic failure: %s", async (_name, body) => {
    const stable = join(directory, "stable.txt");
    await writeFile(stable, "unchanged\n");

    await expect(applyPatch(patch(body), directory)).rejects.toThrow();

    expect(await readFile(stable, "utf8")).toBe("unchanged\n");
    expect(await exists(join(directory, "should-not-exist.txt"))).toBe(false);
    expect(await exists(join(directory, "parent"))).toBe(false);
  });
});

describe("apply_patch tool definition", () => {
  it("matches the Codex custom-tool contract and executes from ctx.cwd", async () => {
    const tool = createApplyPatchTool();
    expect(tool.name).toBe("apply_patch");
    expect(tool.label).toBe("Apply Patch");
    expect(tool.description).toBe(APPLY_PATCH_DESCRIPTION);
    expect(tool.promptSnippet).toBeUndefined();
    expect(tool.promptGuidelines).toBeUndefined();
    expect(tool.executionMode).toBe("sequential");
    expect(tool.parameters).toEqual({
      type: "object",
      required: ["input"],
      properties: { input: { type: "string" } },
      additionalProperties: false,
    });
    expect(tool.constrainedSampling).toEqual({
      type: "grammar",
      variants: { openai_lark: APPLY_PATCH_LARK_GRAMMAR },
    });

    const result = await tool.execute(
      "call-1",
      { input: patch("*** Add File: from-cwd.txt\n+created") },
      undefined,
      undefined,
      { cwd: directory } as never,
    );
    expect(result.content).toEqual([
      { type: "text", text: "Success. Updated the following files:\nA from-cwd.txt\n" },
    ]);
    expect(result.details).toEqual({
      summary: "Success. Updated the following files:\nA from-cwd.txt\n",
      truncated: false,
      totalLines: 2,
      totalBytes: 53,
    });
    expect(await readFile(join(directory, "from-cwd.txt"), "utf8")).toBe("created\n");
  });
});

type FakeToolApi = {
  allTools: Array<{ name: string; sourceInfo: Record<string, string> }>;
  activeTools: string[];
  registerTool: ReturnType<typeof vi.fn>;
  setActiveTools: ReturnType<typeof vi.fn>;
  handlers: Map<string, (...args: any[]) => unknown>;
};

function fakeToolApi(
  allTools: FakeToolApi["allTools"] = [],
  activeTools: string[] = ["read", "plan_mode"],
): FakeToolApi {
  const state: FakeToolApi = {
    allTools,
    activeTools: [...activeTools],
    registerTool: vi.fn(),
    setActiveTools: vi.fn((next: string[]) => {
      state.activeTools = [...next];
    }),
    handlers: new Map(),
  };
  state.registerTool.mockImplementation((definition: { name: string }) => {
    state.allTools.push({
      name: definition.name,
      sourceInfo: {
        path: "/extension/gpt-enhance",
        source: "package",
        scope: "project",
        origin: "package",
        baseDir: "/extension",
      },
    });
  });
  return state;
}

function extensionApi(state: FakeToolApi): Parameters<typeof registerApplyPatchSupport>[0] {
  return {
    registerTool: state.registerTool,
    getAllTools: vi.fn(() => state.allTools),
    getActiveTools: vi.fn(() => [...state.activeTools]),
    setActiveTools: state.setActiveTools,
    on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
      state.handlers.set(event, handler);
    }),
  } as never;
}

const eligibleModel = { api: "openai-responses", id: "gpt-5.6-sol" };
const ineligibleModel = { api: "anthropic-messages", id: "claude-custom" };
const lifecycleEvent = { type: "session_start", reason: "startup" };

async function invokeHandler(
  state: FakeToolApi,
  event: string,
  eventValue: unknown,
  model: unknown,
): Promise<void> {
  await state.handlers.get(event)?.(eventValue, { model });
}

describe("apply_patch tool ownership and activation", () => {
  it("is opt-in and does not register when disabled", async () => {
    const state = fakeToolApi();
    const support = registerApplyPatchSupport(extensionApi(state), { enabled: false });
    expect(support.state()).toBe("off");
    expect(state.handlers.size).toBe(0);
    expect(state.registerTool).not.toHaveBeenCalled();
  });

  it("waits for an eligible model before registering", async () => {
    const state = fakeToolApi();
    const support = registerApplyPatchSupport(extensionApi(state), { enabled: true });
    expect(support.state()).toBe("inactive");

    await invokeHandler(state, "session_start", lifecycleEvent, undefined);
    await invokeHandler(
      state,
      "model_select",
      { type: "model_select", model: ineligibleModel },
      ineligibleModel,
    );
    expect(state.registerTool).not.toHaveBeenCalled();
    expect(state.setActiveTools).not.toHaveBeenCalled();

    await invokeHandler(
      state,
      "model_select",
      { type: "model_select", model: eligibleModel },
      eligibleModel,
    );
    expect(state.registerTool).toHaveBeenCalledOnce();
    expect(state.activeTools).toEqual(["read", "plan_mode", "apply_patch"]);
    expect(support.state()).toBe("active");
  });

  it("registers once and reconciles all three lifecycle points", async () => {
    const state = fakeToolApi();
    registerApplyPatchSupport(extensionApi(state), { enabled: true });

    await invokeHandler(state, "session_start", lifecycleEvent, eligibleModel);
    expect(state.registerTool).toHaveBeenCalledOnce();
    expect(state.activeTools).toEqual(["read", "plan_mode", "apply_patch"]);

    await invokeHandler(
      state,
      "model_select",
      { type: "model_select", model: ineligibleModel },
      ineligibleModel,
    );
    expect(state.activeTools).toEqual(["read", "plan_mode"]);

    state.activeTools = ["read"];
    await invokeHandler(
      state,
      "before_agent_start",
      { type: "before_agent_start", prompt: "next" },
      eligibleModel,
    );
    expect(state.activeTools).toEqual(["read", "apply_patch"]);

    const setCalls = state.setActiveTools.mock.calls.length;
    await invokeHandler(
      state,
      "before_agent_start",
      { type: "before_agent_start", prompt: "same" },
      eligibleModel,
    );
    expect(state.setActiveTools).toHaveBeenCalledTimes(setCalls);
  });

  it("leaves a foreign same-name tool and its active state untouched", async () => {
    const state = fakeToolApi(
      [
        {
          name: "apply_patch",
          sourceInfo: {
            path: "/other/extension",
            source: "other-package",
            scope: "project",
            origin: "package",
            baseDir: "/other",
          },
        },
      ],
      ["read", "apply_patch"],
    );
    const support = registerApplyPatchSupport(extensionApi(state), { enabled: true });

    await invokeHandler(state, "session_start", lifecycleEvent, eligibleModel);
    await invokeHandler(
      state,
      "model_select",
      { type: "model_select", model: ineligibleModel },
      ineligibleModel,
    );

    expect(state.registerTool).not.toHaveBeenCalled();
    expect(state.setActiveTools).not.toHaveBeenCalled();
    expect(state.activeTools).toEqual(["read", "apply_patch"]);
    expect(support.state()).toBe("external");
  });

  it("stops managing the name if ownership changes after registration", async () => {
    const state = fakeToolApi();
    registerApplyPatchSupport(extensionApi(state), { enabled: true });
    await invokeHandler(state, "session_start", lifecycleEvent, eligibleModel);
    const setCalls = state.setActiveTools.mock.calls.length;

    state.allTools = [
      {
        name: "apply_patch",
        sourceInfo: {
          path: "/other/extension",
          source: "other-package",
          scope: "project",
          origin: "package",
          baseDir: "/other",
        },
      },
    ];
    await invokeHandler(
      state,
      "before_agent_start",
      { type: "before_agent_start", prompt: "takeover" },
      ineligibleModel,
    );

    expect(state.setActiveTools).toHaveBeenCalledTimes(setCalls);
    expect(state.activeTools).toContain("apply_patch");
  });
});

describe("apply_patch coordination", () => {
  it("keeps preflight behind Pi's mutation queue", async () => {
    const path = join(directory, "queued.txt");
    await writeFile(path, "before\n");
    let applying: Promise<string> | undefined;
    let settled = false;

    await withFileMutationQueue(path, async () => {
      applying = applyPatch(
        patch("*** Update File: queued.txt\n@@\n-after queue\n+patched"),
        directory,
      );
      void applying.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      await writeFile(path, "after queue\n");
    });

    await expect(applying).resolves.toContain("M queued.txt");
    expect(await readFile(path, "utf8")).toBe("patched\n");
  });

  it("acquires multi-file queues in one global order", async () => {
    const first = applyPatch(
      patch("*** Add File: z.txt\n+first z\n*** Add File: a.txt\n+first a"),
      directory,
    );
    const second = applyPatch(
      patch("*** Add File: a.txt\n+second a\n*** Add File: z.txt\n+second z"),
      directory,
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("queue acquisition deadlocked")), 2_000);
    });

    try {
      await expect(Promise.race([Promise.all([first, second]), deadline])).resolves.toHaveLength(2);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    expect(await exists(join(directory, "a.txt"))).toBe(true);
    expect(await exists(join(directory, "z.txt"))).toBe(true);
  });

  it("honors an already-aborted signal before preflight", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancel before start"));

    await expect(
      applyPatch(patch("*** Add File: cancelled.txt\n+never"), directory, controller.signal),
    ).rejects.toThrow("cancel before start");
    expect(await exists(join(directory, "cancelled.txt"))).toBe(false);
  });

  it("checks the abort signal between commit actions", async () => {
    let checks = 0;
    const abortError = Object.assign(new Error("cancel between writes"), { name: "AbortError" });
    const signal = {
      throwIfAborted() {
        checks += 1;
        if (checks === 4) throw abortError;
      },
    } as AbortSignal;

    await expect(
      applyPatch(
        patch("*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second"),
        directory,
        signal,
      ),
    ).rejects.toThrow("cancel between writes");

    expect(await readFile(join(directory, "first.txt"), "utf8")).toBe("first\n");
    expect(await exists(join(directory, "second.txt"))).toBe(false);
  });
});
