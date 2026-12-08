// Plain http is sent to https before anything else happens: a GET or HEAD of a page on a real
// hostname answers 301 with the https address and nothing more. A browser on http never stores the
// Secure session cookie, so without this a sign-in over a typed or pasted http:// address looks
// like a wrong password (Safari does not upgrade such an address by itself). Left as they are:
// the device API (a Pi calls it at whatever address it was given, and a 301 would turn its POSTs
// into GETs), every other method, the local names the tests and the dev server use, and a server
// started for plain http.
import { beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { setupAdmin } from "./helpers.js";

const ask = (url, init = {}) => SELF.fetch(url, { redirect: "manual", ...init });
const moved = async (url, init) => {
  const res = await ask(url, init);
  return [res.status, res.headers.get("location")];
};

// A dev server started for plain http: the worker reads the same env object the tests import
// (test/tunnel.test.js sets its secrets the same way).
async function plainHttpServer(fn) {
  env.PIPLAYER_INSECURE_COOKIES = "1";
  try {
    return await fn();
  } finally {
    delete env.PIPLAYER_INSECURE_COOKIES;
  }
}

// wrangler.toml routes[0]: the host wrangler dev shows the worker unless it is given --local-upstream.
const ROUTE = "http://projectors.photogen5000.com";

beforeAll(async () => {
  // Before any account exists, when every page still answers 303 to /setup: the 301 comes first.
  expect(await moved("http://projection5000.com/looper")).toEqual([301, "https://projection5000.com/looper"]);
  // The first thing e2e/run_e2e.py asks its plain-http dev server (check_setup_flow).
  expect(await plainHttpServer(() => moved(`${ROUTE}/`))).toEqual([303, "/setup"]);
  await setupAdmin();
});

describe("plain http on a real hostname", () => {
  it("GET and HEAD of a page are 301 to the same address on https, query string and all, with no cookie", async () => {
    const res = await ask("http://projection5000.com/looper");
    expect([res.status, res.headers.get("location")]).toEqual([301, "https://projection5000.com/looper"]);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toBe("");
    expect(await moved("http://projection5000.com/login?next=/play")).toEqual([301, "https://projection5000.com/login?next=/play"]);
    expect(await moved("http://projection5000.com/looper", { method: "HEAD" })).toEqual([301, "https://projection5000.com/looper"]);
    // whatever the path, a page or not: the router is not asked
    expect(await moved("http://www.projection5000.com/")).toEqual([301, "https://www.projection5000.com/"]);
    expect(await moved("http://projection5000.com/no-such-page")).toEqual([301, "https://projection5000.com/no-such-page"]);
    expect(await moved("http://projection5000.com/static/style.css")).toEqual([301, "https://projection5000.com/static/style.css"]);
  });

  it("the upload host is sent to its own https address", async () => {
    expect(await moved("http://upload.projection5000.com/")).toEqual([301, "https://upload.projection5000.com/"]);
  });

  it("the device API is answered as before: a Pi's call is never redirected", async () => {
    const res = await ask("http://projection5000.com/api/sync/nope");
    expect([res.status, await res.json()]).toEqual([401, { detail: "Missing bearer token" }]);
    expect((await ask("http://projection5000.com/api/health")).status).toBe(200);
    const post = await ask("http://projection5000.com/api/screenshots/nope", { method: "POST" });
    expect([post.status, await post.json()]).toEqual([401, { detail: "Missing bearer token" }]);
  });

  it("a POST is not a 301", async () => {
    // no session, so the form goes back to the sign-in page as it always did
    expect(await moved("http://projection5000.com/login", { method: "POST" })).toEqual([303, "/login?expired=1"]);
  });

  it("https is answered, not redirected again", async () => {
    const res = await ask("https://projection5000.com/login");
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
  });
});

describe("local names stay on http", () => {
  it("localhost, 127.0.0.1, [::1] and names ending in .test or .localhost are answered as before", async () => {
    for (const origin of ["http://piplayer.test", "http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://console.localhost", "http://staging.test:8787"]) {
      expect((await ask(`${origin}/login`)).status, origin).toBe(200);
    }
  });

  it("a real name that only looks local is redirected", async () => {
    for (const host of ["contest", "localhost.example.com", "127.0.0.1.example.com", "test.example.com"]) {
      expect(await moved(`http://${host}/login`), host).toEqual([301, `https://${host}/login`]);
    }
  });
});

// The hostname cannot tell such a dev server from the live site, so the switch that makes its
// cookie usable on http (PIPLAYER_INSECURE_COOKIES=1: npm run dev and every e2e runner pass it,
// production never does) keeps its pages on http too. e2e/run_e2e.py and run_upload_e2e.py start
// theirs without --local-upstream.
describe("a server started for plain http", () => {
  it("answers its pages over http as before, under the route's host too", async () => {
    await plainHttpServer(async () => {
      const res = await ask(`${ROUTE}/login`);
      expect(res.status).toBe(200);
      // the cookie a browser on http keeps: no Secure, which is why nothing needs https here
      expect(res.headers.get("set-cookie")).toMatch(/^piplayer_session=[^;]+; HttpOnly; SameSite=Lax; /);
      expect(await moved(`${ROUTE}/dashboard`)).toEqual([303, "/login"]);
      expect((await ask(`${ROUTE}/static/style.css`)).status).toBe(200);
    });
  });

  it("without that switch the same address is redirected", async () => {
    expect(await moved(`${ROUTE}/login`)).toEqual([301, "https://projectors.photogen5000.com/login"]);
  });
});
