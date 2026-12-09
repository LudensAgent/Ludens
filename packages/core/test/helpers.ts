import { readFile } from "node:fs/promises";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";

export type FetchInput = Parameters<typeof fetch>[0];
export type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

export interface FetchCall {
  url: string;
  init: FetchInit;
}

export function createFetch(
  handler: (url: string, init: FetchInit) => Promise<Response>
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: FetchInput, init?: FetchInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const requestInit: FetchInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as typeof fetch;

  return { fetchImpl, calls };
}

export function jsonResponse(
  body: unknown,
  init: ResponseInit = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

export function headersOf(init: FetchInit): Record<string, string> {
  return (init.headers ?? {}) as Record<string, string>;
}

export function bodyOf(init: FetchInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

export async function readFixture(relativePath: string): Promise<unknown> {
  const url = new URL(`./fixtures/${relativePath}`, import.meta.url);
  const text = await readFile(url, "utf8");
  return JSON.parse(text);
}

export function userMessage(
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id: "msg_user",
    role: "user",
    content: "hello",
    createdAt: 1,
    ...overrides,
  };
}

export function baseRequest(
  overrides: Partial<ModelRequest> = {}
): ModelRequest {
  return {
    requestId: "mcall_1",
    model: "model-name",
    messages: [userMessage()],
    tools: [],
    maxOutputTokens: 128,
    ...overrides,
  };
}

