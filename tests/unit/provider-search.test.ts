import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderSearchUnavailableError,
  createProviderSearchDescriptor,
  runProviderSearch,
  type ProviderSearchContract,
  type ProviderSearchInput,
} from "../../src/worker/lib/provider-search";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider search contract", () => {
  it("declares search-only descriptor metadata and preserves typed results", async () => {
    const descriptor = createProviderSearchDescriptor("demo", "fixture", "fixture-search-v1");
    expect(descriptor).toEqual({
      providerId: "demo",
      runtime: "fixture",
      revision: "fixture-search-v1",
      operations: ["search"],
      delivery: [],
      mediaPolicies: [],
    });

    type Result = { items: Array<{ id: string; kind: "track" }>; hasMore: boolean };
    const search = vi.fn(async (input: ProviderSearchInput): Promise<Result> => ({
      items: [{ id: `fixture_${input.page}`, kind: "track" }],
      hasMore: false,
    }));
    const provider: ProviderSearchContract<Result> = {
      descriptor,
      configuration: "configured",
      search,
    };

    const result = await runProviderSearch(provider, { keyword: "fixture", page: 2 });
    expect(search).toHaveBeenCalledWith({ keyword: "fixture", page: 2 });
    expect(Object.keys(search.mock.calls[0][0]).sort()).toEqual(["keyword", "page"]);
    expect(result).toEqual({ items: [{ id: "fixture_2", kind: "track" }], hasMore: false });
  });

  it("fails closed while unconfigured without invoking the adapter or network", async () => {
    const fetchProbe = vi.fn();
    vi.stubGlobal("fetch", fetchProbe);
    const search = vi.fn(async () => ({ id: "unused" }));
    const provider: ProviderSearchContract<{ id: string }> = {
      descriptor: createProviderSearchDescriptor("demo", "fixture", "fixture-search-v1"),
      configuration: "unconfigured",
      search,
    };

    await expect(runProviderSearch(provider, { keyword: "fixture", page: 1 }))
      .rejects.toBeInstanceOf(ProviderSearchUnavailableError);
    await expect(runProviderSearch(provider, { keyword: "fixture", page: 1 }))
      .rejects.toMatchObject({ code: "provider_search_unavailable", providerId: "demo" });
    expect(search).not.toHaveBeenCalled();
    expect(fetchProbe).not.toHaveBeenCalled();
  });
});
