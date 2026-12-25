import { createHash } from "node:crypto";
import { Octokit } from "@octokit/rest";
import { GitHubClient } from "../github.js";
import type { VectorStore } from "../store.js";
import type { PipelineContext } from "../types.js";

export const REPO = "owner/repo";

type Fields = { [name: string]: Fields | null };
type Kind = "PullRequest" | "Issue";

export interface FakeItem {
  kind: Kind;
  /** The item as GraphQL returns it, every field present. */
  node: Record<string, any>;
  /**
   * Its place in a listing ordered by UPDATED_AT. Usually equal to node.updatedAt, but on GitHub some PRs sit far below
   * the updatedAt they report: 13 of 3,632 in a recorded listing, by up to two months.
   */
  listedAt: string;
}

export interface FakeRequest {
  kind: "prs" | "issues" | "nodes" | "rest";
  variables: Record<string, any>;
  /** Fields asked for on each item. */
  fields: string[];
  /** Items in the answer. */
  rows: number;
}

/** Reads what one of the app's own queries selects, so the fake answers with exactly that. */
function selectionOf(query: string): Fields {
  const tokens: string[] = query.replace(/\([^()]*\)/g, " ").match(/\.\.\.|\w+|[{}]/g) ?? [];
  let i = tokens.indexOf("{") + 1;
  const block = (): Fields => {
    const fields: Fields = {};
    while (tokens[i] !== "}") {
      let name = tokens[i++];
      if (name === "...") {
        name = `on ${tokens[i + 1]}`;
        i += 2;
      }
      fields[name] = null;
      if (tokens[i] === "{") {
        i++;
        fields[name] = block();
      }
    }
    i++;
    return fields;
  };
  return block();
}

function project(value: any, fields: Fields | null): any {
  if (fields === null || value === null) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, fields));
  return Object.fromEntries(
    Object.entries(fields).map(([name, sub]) => {
      if (!(name in value)) throw new Error(`fake GitHub: Field '${name}' doesn't exist`);
      return [name, project(value[name], sub)];
    }),
  );
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** What fetch throws when the other side closes the connection. */
export const dropped = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
export const badGateway = () => json({ message: "Bad Gateway" }, 502);
export const refused403 = (seconds = 60) =>
  json({ message: "You have exceeded a secondary rate limit." }, 403, { "retry-after": String(seconds) });
export const refused200 = (seconds = 60) =>
  json({ errors: [{ type: "RATE_LIMITED", message: "You have exceeded a secondary rate limit." }] }, 200, {
    "retry-after": String(seconds),
  });
/** GitHub stopped a query that used too many resources and sent what it had. */
export const partlyAnswered = () =>
  json({
    data: { nodes: [] },
    errors: [{ type: "RESOURCE_LIMITS_EXCEEDED", message: "Resource limits for this query exceeded." }],
  });
/** HTTP 200 without a body, which GitHub sent for a page that took it 11.7 s. */
export const emptyAnswer = () => new Response("", { headers: { "content-type": "application/json" } });
/** A good answer whose second half never arrived. */
export const cutOff = () =>
  new Response('{"data":{"nodes":[{"id":', { headers: { "content-type": "application/json" } });

/** An in-memory repository behind octokit's own fetch, so errors and headers reach the app the way GitHub's do. */
export class FakeGitHub {
  readonly items = new Map<string, FakeItem>();
  requests: FakeRequest[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** GitHub's clock. Independent of the local one on purpose. */
  now = Date.parse("2026-06-01T00:00:00Z");
  /** Runs before each answer; a returned response (or a throw) replaces it. `count` starts at 1. */
  intercept?: (request: FakeRequest, count: number, answer: () => Response) => unknown;
  private lastNumber = 0;

  stamp(): string {
    return new Date(this.now).toISOString().replace(".000Z", "Z");
  }

  add(kind: Kind, fields: Record<string, any> = {}): FakeItem {
    const number = ++this.lastNumber;
    const at = this.stamp();
    const common = {
      id: `${kind}_${number}`,
      number,
      title: `${kind} ${number}`,
      body: `body of ${number}`,
      state: "OPEN",
      author: { login: `user${number % 7}`, __typename: number % 7 === 0 ? "Bot" : "User" },
      createdAt: at,
      updatedAt: at,
      closedAt: null,
      labels: { nodes: [{ name: "triage" }] },
    };
    const prOnly = {
      additions: number,
      deletions: 1,
      changedFiles: 2,
      headRefOid: `sha-${number}`,
      closingIssuesReferences: { totalCount: 0, nodes: [] },
      reviews: { totalCount: 0 },
      files: { totalCount: 1, nodes: [{ path: "src/a.ts" }] },
      statusCheckRollup: { state: "PENDING" },
    };
    const node = { ...common, ...(kind === "PullRequest" ? prOnly : {}), ...fields };
    const item: FakeItem = { kind, node, listedAt: at };
    this.items.set(node.id, item);
    return item;
  }

  /** An ordinary change: updatedAt and the place in the listing both move to now. */
  update(item: FakeItem, fields: Record<string, any> = {}): void {
    Object.assign(item.node, fields, { updatedAt: this.stamp() });
    item.listedAt = item.node.updatedAt;
  }

  /** A change GitHub makes without moving updatedAt, such as a CI result. */
  updateSilently(item: FakeItem, fields: Record<string, any>): void {
    Object.assign(item.node, fields);
  }

  /** updatedAt moves but the item keeps its old place in the listing. */
  updateInPlace(item: FakeItem, fields: Record<string, any> = {}): void {
    Object.assign(item.node, fields, { updatedAt: this.stamp() });
  }

  close(item: FakeItem): void {
    this.update(item, { state: "CLOSED", closedAt: this.stamp() });
  }

  reopen(item: FakeItem): void {
    this.update(item, { state: "OPEN", closedAt: null });
  }

  /** The account was deleted or hidden: the node is gone. */
  remove(item: FakeItem): void {
    this.items.delete(item.node.id);
  }

  list(kind: Kind, states: string[] = ["OPEN"]): FakeItem[] {
    return [...this.items.values()]
      .filter((item) => item.kind === kind && states.includes(item.node.state))
      .sort((a, b) => (a.listedAt < b.listedAt ? 1 : a.listedAt > b.listedAt ? -1 : b.node.number - a.node.number));
  }

  client(sleep: (ms: number) => Promise<void> = async () => {}): GitHubClient {
    const client = new GitHubClient("token", "owner", "repo", undefined, sleep);
    (client as any).octokit = new Octokit({ request: { fetch: this.fetch } });
    return client;
  }

  private fetch = async (url: string, init: { body?: string } = {}): Promise<Response> => {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      const { request, answer } = init.body ? this.graphql(JSON.parse(init.body)) : this.rest(new URL(url));
      this.requests.push(request);
      // a turn of the event loop, so requests that are sent together really overlap
      await new Promise((resolve) => setImmediate(resolve));
      const replaced = await this.intercept?.(request, this.requests.length, answer);
      return replaced instanceof Response ? replaced : answer();
    } finally {
      this.inFlight--;
    }
  };

  private graphql({ query, variables }: { query: string; variables: Record<string, any> }) {
    const selection = selectionOf(query);
    if (selection.nodes) {
      const ids: string[] = variables.ids;
      if (ids.length > 100) throw new Error("fake GitHub: You may not provide more than 100 node ids");
      const [[on, fields]] = Object.entries(selection.nodes) as Array<[string, Fields]>;
      const answer = () => {
        const errors: unknown[] = [];
        const nodes = ids.map((id, i) => {
          const item = this.items.get(id);
          if (item) return on === `on ${item.kind}` ? project(item.node, fields) : {};
          errors.push({
            type: "NOT_FOUND",
            path: ["nodes", i],
            message: `Could not resolve to a node with the global id of '${id}'.`,
          });
          return null;
        });
        return json(errors.length > 0 ? { data: { nodes }, errors } : { data: { nodes } });
      };
      const request: FakeRequest = { kind: "nodes", variables, fields: Object.keys(fields), rows: ids.length };
      return { request, answer };
    }

    const [[name, connection]] = Object.entries(selection.repository!) as Array<[string, Fields]>;
    const page = () => {
      const all = this.list(name === "pullRequests" ? "PullRequest" : "Issue", variables.states);
      const place = (item: FakeItem) => `${item.listedAt}#${String(item.node.number).padStart(8, "0")}`;
      const rest = variables.cursor ? all.filter((item) => place(item) < variables.cursor) : all;
      const rows = rest.slice(0, variables.pageSize);
      return {
        totalCount: all.length,
        pageInfo: { hasNextPage: rest.length > rows.length, endCursor: rows.length ? place(rows.at(-1)!) : null },
        nodes: rows.map((item) => item.node),
      };
    };
    const request: FakeRequest = {
      kind: name === "pullRequests" ? "prs" : "issues",
      variables,
      fields: Object.keys(connection.nodes!),
      rows: page().nodes.length,
    };
    return { request, answer: () => json({ data: { repository: { [name]: project(page(), connection) } } }) };
  }

  private rest(url: URL) {
    const isPR = url.pathname.endsWith("/pulls");
    const perPage = Number(url.searchParams.get("per_page"));
    const start = (Number(url.searchParams.get("page")) - 1) * perPage;
    const rows = this.list(isPR ? "PullRequest" : "Issue").slice(start, start + perPage);
    const answer = () =>
      json(
        rows.map(({ node }) => ({
          number: node.number,
          node_id: node.id,
          title: node.title,
          body: node.body,
          state: "open",
          user: node.author && {
            // REST marks the login of an app, GraphQL does not
            login: node.author.__typename === "Bot" ? `${node.author.login}[bot]` : node.author.login,
            type: node.author.__typename,
          },
          created_at: node.createdAt,
          updated_at: node.updatedAt,
          closed_at: null,
          labels: node.labels.nodes,
          ...(isPR ? { merged_at: null, head: { sha: node.headRefOid } } : {}),
        })),
      );
    const request: FakeRequest = { kind: "rest", variables: {}, fields: [], rows: rows.length };
    return { request, answer };
  }
}

export const DIMENSIONS = 8;

/** A vector that depends on every character of the text, so a wrong text shows up as a wrong vector. */
export function vectorOf(text: string): number[] {
  const bytes = createHash("sha256").update(text).digest().subarray(0, DIMENSIONS);
  return Array.from(bytes, (b) => b - 127.5);
}

export function scanContext(store: VectorStore, github: GitHubClient, maxItems = 5000): PipelineContext {
  return {
    config: { max_prs: maxItems, batch_size: 50 } as PipelineContext["config"],
    env: {
      GITHUB_TOKEN: "token",
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "test-model",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "local",
    },
    owner: "owner",
    repo: "repo",
    repoFull: REPO,
    github,
    store,
    embedder: {
      dimensions: DIMENSIONS,
      embed: async (text) => vectorOf(text),
      embedBatch: async (texts) => texts.map(vectorOf),
    },
  };
}
