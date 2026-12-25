import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { fingerprint } from "../review-operations/contracts.js";
import { OperationsGitHub } from "../review-operations/github.js";
import { blobHash } from "../review-operations/integrity.js";

const repo = "example/project";
const root = `/repos/${repo}`;
const id = (name: string) => createHash("sha1").update(name).digest("hex");

// Only 40-hex ids are cacheable, so commits, trees and blobs all get real ones. No two PRs share an object.
function addPullRequest(routes: Map<string, unknown>, number: number, fileCount: number) {
  const commit = (side: string) => {
    const sha = id(`${side} commit ${number}`);
    const tree = id(`${side} tree ${number}`);
    const entries = Array.from({ length: fileCount }, (_, i) => {
      const bytes = Buffer.from(`${side} ${number}/${i}\n`);
      const blob = blobHash(bytes);
      routes.set(`${root}/git/blobs/${blob}`, {
        sha: blob,
        size: bytes.length,
        encoding: "base64",
        content: bytes.toString("base64"),
      });
      return { path: `file-${i}.ts`, type: "blob", mode: "100644", sha: blob };
    });
    routes.set(`${root}/git/commits/${sha}`, { sha, tree: { sha: tree } });
    routes.set(`${root}/git/trees/${tree}`, { tree: entries, truncated: false });
    return { sha, entries };
  };
  const base = commit("before");
  const head = commit("after");
  routes.set(`${root}/pulls/${number}`, {
    number,
    state: "open",
    title: `Fixture ${number}`,
    user: { login: "contributor" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    head: { sha: head.sha },
    base: { sha: base.sha },
    labels: [],
    changed_files: fileCount,
  });
  routes.set(
    `${root}/pulls/${number}/files`,
    head.entries.map(({ path, sha }) => ({ filename: path, status: "modified", sha })),
  );
  routes.set(`${root}/pulls/${number}/reviews`, []);
  routes.set(`${root}/issues/${number}/comments`, []);
  routes.set(`${root}/issues/${number}/timeline`, []);
  routes.set(`${root}/compare/${base.sha}...${head.sha}`, { merge_base_commit: { sha: base.sha } });
  routes.set(`${root}/commits/${head.sha}/status`, { state: "success", statuses: [] });
}

describe("Git object cache", () => {
  it("checks three open PRs of 90 files again without a single Git request", async () => {
    const routes = new Map<string, unknown>();
    const numbers = [1, 2, 3];
    for (const number of numbers) addPullRequest(routes, number, 90);
    const calls: string[] = [];
    const request = async (input: any) => {
      const path = new URL(input).pathname;
      calls.push(path);
      if (!routes.has(path)) throw new Error(`Unmocked request ${path}`);
      return new Response(JSON.stringify(routes.get(path)));
    };
    const source = new OperationsGitHub("fake", request as any);
    const gitCalls = () => calls.filter((path) => path.includes("/git/"));
    // One worker per PR, all sharing the client.
    const collect = () => Promise.all(numbers.map((number) => source.get(repo, "pr", number)));

    const first = await collect();
    expect(first.flatMap((evidence) => evidence.limitations)).toEqual([]);
    expect(new Set(gitCalls()).size).toBe(552);
    calls.length = 0;

    const second = await collect();
    for (const evidence of second) expect(await source.probe(evidence)).toBe(false);
    expect(gitCalls()).toHaveLength(0);
    // Mutable state is still read every time: comments twice per collection and once per probe.
    expect(calls.filter((path) => path.endsWith("/comments"))).toHaveLength(9);
    expect(second.map(fingerprint)).toEqual(first.map(fingerprint));
  });

  it("holds the newest 64 MiB of objects and drops older ones", async () => {
    const limit = 64 * 1024 * 1024;
    // Two sizes, so making room for a large object can take more than one eviction.
    const payloads = [60, 140].map((kib) => ({ encoding: "base64", content: "A".repeat(kib * 1024) }));
    let served = 0;
    const request = vi.fn(async () => {
      const payload = payloads[served++ % 2];
      return { status: 200, ok: true, headers: new Headers(), json: async () => payload };
    });
    const source = new OperationsGitHub("fake", request as any) as any;
    const read = (i: number) => source.getJSON(`${root}/git/blobs/${i.toString(16).padStart(40, "0")}`);

    let most = 0;
    for (let i = 0; i < 700; i++) {
      await read(i);
      most = Math.max(most, source.immutableBytes);
    }
    expect(most).toBeLessThanOrEqual(limit);
    expect(limit - source.immutableBytes).toBeLessThan(141 * 1024);
    const sizes = [...source.immutable.values()].map((entry: { size: number }) => entry.size);
    expect(source.immutableBytes).toBe(sizes.reduce((sum, size) => sum + size, 0));

    request.mockClear();
    for (let i = 100; i < 700; i++) await read(i);
    expect(request).not.toHaveBeenCalled();
    await read(0);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("counts an object once when several workers ask for it at the same moment", async () => {
    const payload = { encoding: "base64", content: "A".repeat(1024 * 1024) };
    const request = vi.fn(async () => ({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: async () => payload,
    }));
    const source = new OperationsGitHub("fake", request as any) as any;
    const read = (i: number) => source.getJSON(`${root}/git/blobs/${i.toString(16).padStart(40, "0")}`);

    // 40 MiB in total, but 120 MiB if every worker's copy counted.
    for (let i = 0; i < 40; i++) await Promise.all([read(i), read(i), read(i)]);
    request.mockClear();
    for (let i = 0; i < 40; i++) await read(i);
    expect(request).not.toHaveBeenCalled();
  });
});
