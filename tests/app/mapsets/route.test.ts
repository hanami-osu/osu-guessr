import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import fs from "fs";
import path from "path";

type RouteModule = typeof import("@/app/mapsets/[category]/[token]/route");

const redisGetMock = mock(async (key: string) => (key === "media:sessiontoken" || key === "media:othertoken" ? "route-test.ogg" : null));
mock.module("@/lib/infra/redis", () => ({ default: { get: redisGetMock, set: async () => "OK" } }));

let mediaRoute: RouteModule;

const testFile = path.join(process.cwd(), "mapsets", "audio", "route-test.ogg");
const content = "0123456789";

beforeAll(async () => {
    mediaRoute = await import("@/app/mapsets/[category]/[token]/route");
    fs.writeFileSync(testFile, content);
});

afterAll(() => {
    fs.rmSync(testFile, { force: true });
});

const routeContext = (category: string, token: string) => ({ params: Promise.resolve({ category, token }) });

const request = (category: string, token: string, init?: RequestInit) => new Request(`http://localhost/mapsets/${category}/${token}`, init);

describe("mapset media route", () => {
    test("serves the mapped file with cache and range headers", async () => {
        const response = await mediaRoute.GET(request("audio", "sessiontoken"), routeContext("audio", "sessiontoken"));
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("audio/ogg");
        expect(response.headers.get("Cache-Control")).toBe("public, max-age=604800, stale-while-revalidate=2592000");
        expect(response.headers.get("Accept-Ranges")).toBe("bytes");
        expect(response.headers.get("ETag")).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
        expect(response.headers.get("ETag")).not.toContain("sessiontoken");
        expect(await response.text()).toBe(content);
    });

    test("hashes the validator so it differs across sessions", async () => {
        const first = await mediaRoute.GET(request("audio", "sessiontoken"), routeContext("audio", "sessiontoken"));
        const second = await mediaRoute.GET(request("audio", "sessiontoken"), routeContext("audio", "sessiontoken"));
        const other = await mediaRoute.GET(request("audio", "othertoken"), routeContext("audio", "othertoken"));
        expect(second.headers.get("ETag")).toBe(first.headers.get("ETag"));
        expect(other.headers.get("ETag")).not.toBe(first.headers.get("ETag"));
    });

    test("serves a closed byte range", async () => {
        const response = await mediaRoute.GET(
            request("audio", "sessiontoken", { headers: { Range: "bytes=2-5" } }),
            routeContext("audio", "sessiontoken"),
        );
        expect(response.status).toBe(206);
        expect(response.headers.get("Content-Range")).toBe("bytes 2-5/10");
        expect(await response.text()).toBe("2345");
    });

    test("serves an open-ended range", async () => {
        const response = await mediaRoute.GET(
            request("audio", "sessiontoken", { headers: { Range: "bytes=8-" } }),
            routeContext("audio", "sessiontoken"),
        );
        expect(response.status).toBe(206);
        expect(response.headers.get("Content-Range")).toBe("bytes 8-9/10");
        expect(await response.text()).toBe("89");
    });

    test("serves a suffix range", async () => {
        const response = await mediaRoute.GET(
            request("audio", "sessiontoken", { headers: { Range: "bytes=-3" } }),
            routeContext("audio", "sessiontoken"),
        );
        expect(response.status).toBe(206);
        expect(await response.text()).toBe("789");
    });

    test("returns 416 for an unsatisfiable range", async () => {
        const response = await mediaRoute.GET(
            request("audio", "sessiontoken", { headers: { Range: "bytes=20-30" } }),
            routeContext("audio", "sessiontoken"),
        );
        expect(response.status).toBe(416);
        expect(response.headers.get("Content-Range")).toBe("bytes */10");
    });

    test("returns 304 when the etag matches", async () => {
        const first = await mediaRoute.GET(request("audio", "sessiontoken"), routeContext("audio", "sessiontoken"));
        const etag = first.headers.get("ETag")!;
        const second = await mediaRoute.GET(
            request("audio", "sessiontoken", { headers: { "If-None-Match": etag } }),
            routeContext("audio", "sessiontoken"),
        );
        expect(second.status).toBe(304);
    });

    test("HEAD returns headers without a body", async () => {
        const response = await mediaRoute.HEAD(request("audio", "sessiontoken"), routeContext("audio", "sessiontoken"));
        expect(response.status).toBe(200);
        expect(response.headers.get("Accept-Ranges")).toBe("bytes");
        expect(await response.text()).toBe("");
    });

    test("returns 404 for unknown tokens, unknown categories, and wrong extensions", async () => {
        expect((await mediaRoute.GET(request("audio", "unknowntoken"), routeContext("audio", "unknowntoken"))).status).toBe(404);
        expect((await mediaRoute.GET(request("videos", "sessiontoken"), routeContext("videos", "sessiontoken"))).status).toBe(404);
        expect((await mediaRoute.GET(request("backgrounds", "sessiontoken"), routeContext("backgrounds", "sessiontoken"))).status).toBe(
            404,
        );
    });
});
