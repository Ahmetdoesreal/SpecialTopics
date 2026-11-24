// API-03: the panel's lists follow the API's pages (Link: rel="next"), so an
// event with 300 tickets shows all of them, not the first 100.
import { describe, expect, it, vi } from "vitest";
import { createHttpApi, MAX_PAGES, nextPageQuery } from "../../apps/organizer-panel/src/api/httpApi.js";
import { ApiError } from "../../apps/organizer-panel/src/api/mockApi.js";

/** A fake API that pages `items` `size` at a time, as services/api does. */
function pagedFetch(items, size, { key = null, total = items.length } = {}) {
  const urls = [];
  const fetch = vi.fn(async (url) => {
    urls.push(url);
    const { searchParams } = new URL(url, "http://panel.test");
    const start = Number(searchParams.get("cursor") ?? 0);
    const page = items.slice(start, start + size);
    const headers = { "Content-Type": "application/json", "X-Total-Count": String(total) };
    if (start + size < items.length) {
      const next = new URLSearchParams(searchParams);
      next.set("limit", String(size));
      next.set("cursor", String(start + size));
      headers.Link = `<?${next}>; rel="next"`;
    }
    return new Response(JSON.stringify(key ? { [key]: page } : page), { status: 200, headers });
  });
  return { fetch, urls };
}

const TICKETS = Array.from({ length: 300 }, (_, n) => ({ id: `${"ab".repeat(32)}:${n}`, event_id: "bahar" }));

describe("nextPageQuery", () => {
  it("reads the query of a next link and nothing else", () => {
    expect(nextPageQuery('<?event_id=x&limit=100&cursor=WyJhIl0>; rel="next"')).toBe("event_id=x&limit=100&cursor=WyJhIl0");
    expect(nextPageQuery('<?a=1>;rel="next"')).toBe("a=1");
    expect(nextPageQuery('<?a=1>; rel="prev"')).toBeNull();
    expect(nextPageQuery("")).toBeNull();
    expect(nextPageQuery(null)).toBeNull();
  });
});

describe("panel lists read every page", () => {
  it("gets all 300 tickets of an event and keeps the filter on each page", async () => {
    const { fetch, urls } = pagedFetch(TICKETS, 100);
    const api = createHttpApi({ fetch });
    const tickets = await api.listTickets({ event_id: "bahar" });
    expect(tickets).toHaveLength(300);
    expect(tickets.map((t) => t.id)).toEqual(TICKETS.map((t) => t.id));
    expect(urls).toEqual([
      "/api/tickets?event_id=bahar",
      "/api/tickets?event_id=bahar&limit=100&cursor=100",
      "/api/tickets?event_id=bahar&limit=100&cursor=200",
    ]);
  });

  it("joins transfer pages inside { items } and sends the token on each page", async () => {
    const transfers = Array.from({ length: 7 }, (_, n) => ({ id: `t${n}`, status: "flagged" }));
    const { fetch } = pagedFetch(transfers, 3, { key: "items" });
    const api = createHttpApi({ fetch, getToken: () => "organizer-secret" });
    const { items } = await api.listTransfers({ status: "flagged" });
    expect(items.map((t) => t.id)).toEqual(transfers.map((t) => t.id));
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [, init] of fetch.mock.calls) expect(init.headers.Authorization).toBe("Bearer organizer-secret");
  });

  it("makes one request when the list fits in a page", async () => {
    const { fetch } = pagedFetch([{ id: "bahar" }], 100);
    const api = createHttpApi({ fetch });
    expect(await api.listEvents()).toEqual([{ id: "bahar" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops after MAX_PAGES when a server keeps sending next links", async () => {
    const fetch = vi.fn(
      async () =>
        new Response("[]", { status: 200, headers: { "Content-Type": "application/json", Link: '<?cursor=x>; rel="next"' } }),
    );
    const api = createHttpApi({ fetch });
    const error = await api.listEvents().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem.code).toBe("too_many_pages");
    expect(fetch).toHaveBeenCalledTimes(MAX_PAGES);
  });

  it("turns an error on a later page into the API's problem", async () => {
    let call = 0;
    const fetch = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response("[1]", { status: 200, headers: { Link: '<?cursor=bad>; rel="next"' } });
      }
      const problem = { type: "/problems/validation", title: "Validation failed", status: 422, code: "validation_failed" };
      return new Response(JSON.stringify(problem), { status: 422, headers: { "Content-Type": "application/problem+json" } });
    });
    const error = await createHttpApi({ fetch })
      .listEvents()
      .catch((e) => e);
    expect(error.problem.code).toBe("validation_failed");
  });
});
