#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { DEFAULT_API_URL, callEndpoint } from "./call.js";
import type { Endpoint } from "./endpoints.generated.js";
import { registerSearchTools } from "./search.js";
import { SelectionError, readSetting, selectTools } from "./select.js";
import { version } from "./version.js";

/**
 * Every parameter is a text in the URL, so 2 and "2" are the same, and apps send both. A long id sent as a number has lost
 * its last digits before it gets here (7391234567890123456 arrives as 7391234567890124000): that would be a paid call
 * about something else, so it is refused.
 */
function asText(value: unknown, context: z.RefinementCtx) {
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    context.addIssue({ code: "custom", message: "this number is too long to arrive exactly. Send it as text, in quotes" });
    return z.NEVER;
  }
  return typeof value === "number" || typeof value === "boolean" ? String(value) : value;
}

/** The tool's input shape, built from the endpoint's own parameter list. Its description still says text for each one. */
function inputShape(endpoint: Endpoint) {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const param of endpoint.params) {
    let text = z.string().describe(param.description);
    if (param.maxLength) text = text.max(param.maxLength);
    if (param.pattern) text = text.regex(new RegExp(param.pattern));
    const field = z.preprocess(asText, text);
    shape[param.name] = param.required ? field : field.optional();
  }
  return shape;
}

export function buildServer(apiKey = process.env.SCRAPINGRABBIT_API_KEY, baseUrl = process.env.SCRAPINGRABBIT_API_URL ?? DEFAULT_API_URL, selection = selectTools(undefined)) {
  const server = new McpServer({ name: "scrapingrabbit", version });
  const call = async (endpoint: Endpoint, args: Record<string, unknown>) => {
    const result = await callEndpoint(endpoint, args, apiKey, baseUrl);
    // The note is a block of its own, so the first one stays plain JSON.
    const texts = result.note ? [result.text, result.note] : [result.text];
    return { content: texts.map((text) => ({ type: "text" as const, text })), isError: !result.ok };
  };
  if (selection.search) registerSearchTools(server, inputShape, call);
  for (const endpoint of selection.direct) {
    server.registerTool(
      endpoint.name,
      {
        title: endpoint.title,
        // The API's own description already says what the call costs.
        description: endpoint.description,
        inputSchema: inputShape(endpoint),
        annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
      },
      (args: Record<string, unknown>) => call(endpoint, args),
    );
  }
  return server;
}

// Run as a program (not when imported): serve over stdio. npm starts a bin through a symlink, so compare real paths;
// comparing the raw argv path would silently never start the server when installed.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const selection = selectTools(readSetting(process.argv.slice(2), process.env));
    await buildServer(undefined, undefined, selection).connect(new StdioServerTransport());
  } catch (error) {
    if (!(error instanceof SelectionError)) throw error;
    // stdout belongs to the protocol. Apps show stderr in their MCP log.
    process.stderr.write(`scrapingrabbit-mcp did not start (SCRAPINGRABBIT_TOOLS or --tools). ${error.message}\n`);
    process.exitCode = 2;
  }
}
