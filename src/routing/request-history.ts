import { createHash } from "node:crypto";
import { object } from "../plain-object.js";
import {
  RoutingError,
  type ActionContext,
  type Item,
  type OriginatingClient,
  type WireProtocol,
} from "./routing-types.js";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** Resolves conversation scope and copies the request. */
export class RequestHistory {
  resolve(
    body: Item,
    _client: OriginatingClient,
    route: string,
    _protocol: WireProtocol,
    context?: ActionContext,
  ): { conversation: string; full: Item } {
    const previous = body["previous_response_id"];
    const requestedConversation = context
      ? this.conversationKey(body, route, context)
      : undefined;
    if (previous === undefined || previous === null)
      return {
        conversation:
          requestedConversation ?? this.conversationKey(body, route),
        full: structuredClone(body),
      };
    if (typeof previous !== "string")
      throw new RoutingError("invalid_continuation_id");
    throw new RoutingError("continuation_state_lost", 409);
  }

  private conversationKey(
    body: Item,
    route: string,
    context?: ActionContext,
  ): string {
    const firstInput = Array.isArray(body["messages"])
      ? body["messages"][0]
      : inputItems(body["input"])[0];
    return hash(
      JSON.stringify([
        "claude-code",
        context?.namespace ?? "single-target",
        context?.conversationId ?? hash(JSON.stringify(firstInput) ?? ""),
        context?.agentId ?? "root",
        route,
      ]),
    );
  }
}

const inputItems = (input: unknown): Item[] => {
  if (Array.isArray(input)) return input.map((value) => {
    const item = object(value);
    if (!item) throw new Error("invalid_input_item");
    return item;
  });
  return typeof input === "string" ? [{ type: "message", role: "user", content: input }] : [];
};
