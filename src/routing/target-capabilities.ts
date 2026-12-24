import { claudeModel } from "../claude-models.js";
import { object } from "../plain-object.js";
import {
  RoutingError,
  type AccessProfile,
  type Item,
  type RouteTarget,
} from "./routing-types.js";

/** Only evidence-backed model/product limits belong here; unknown membership limits stay unknown. */
export function validateTargetCapabilities(
  profile: AccessProfile,
  target: RouteTarget,
  body: Item,
  hasTools: boolean,
): void {
  const maximum = body["max_tokens"];
  if (
    maximum !== undefined &&
    (typeof maximum !== "number" ||
      !Number.isSafeInteger(maximum) ||
      maximum < 1)
  )
    throw new RoutingError("invalid_output_limit");
  const incompatible = () => {
    throw new RoutingError("target_capability_unavailable", 422);
  };
  if (profile.provider !== "claude") return;
  const capability = claudeModel(target.model);
  if (!capability) return;
  if (typeof maximum === "number" && maximum > capability.maxOutputTokens)
    incompatible();
  const choice = body["tool_choice"];
  const forced = ["any", "tool"].includes(String(object(choice)?.["type"]));
  if (hasTools && forced && !capability.forcedToolChoice) incompatible();
  if (
    capability.thinkingAlwaysOn &&
    object(body["thinking"])?.["type"] === "disabled"
  )
    incompatible();
}
