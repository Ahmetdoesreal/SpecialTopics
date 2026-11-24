// API-03: the wallet lists every ticket of its key, page after page.
import { describe, expect, it, vi } from "vitest";
import { ApiError, createWalletApi, MAX_PAGES, nextPageQuery } from "../../apps/wallet/src/api/walletApi.js";

const KEY = `02${"ab".repeat(32)}`;

function page(body, link) {
  const headers = { "Content-Type": "application/json" };
  if (link) headers.Link = link;
  return new Response(JSON.stringify(body), { status: 200, headers });
}

describe("wallet ticket list paging", () => {
  it("follows next links on the same path and joins the pages", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(page([{ id: "a" }, { id: "b" }], `<?holder_pubkey=${KEY}&limit=2&cursor=Yg>; rel="next"`))
      .mockResolvedValueOnce(page([{ id: "c" }]));
    const tickets = await createWalletApi({ fetch }).listTickets(KEY);
    expect(tickets.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      `/api/tickets?holder_pubkey=${KEY}`,
      `/api/tickets?holder_pubkey=${KEY}&limit=2&cursor=Yg`,
    ]);
  });

  it("gives up after MAX_PAGES pages", async () => {
    const fetch = vi.fn(async () => page([], '<?cursor=x>; rel="next"'));
    const error = await createWalletApi({ fetch })
      .listTickets(KEY)
      .catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem.code).toBe("too_many_pages");
    expect(fetch).toHaveBeenCalledTimes(MAX_PAGES);
  });

  it("parses only rel=next links", () => {
    expect(nextPageQuery('<?a=1&b=2>; rel="next"')).toBe("a=1&b=2");
    expect(nextPageQuery('<https://x/y>; rel="next"')).toBeNull();
    expect(nextPageQuery(undefined)).toBeNull();
  });
});
