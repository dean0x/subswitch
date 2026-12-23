import { createHash } from "node:crypto";
import {
  type AccessProfile,
  type RouteTarget,
  type WireProtocol,
} from "./routing-types.js";

export const ownerKey = (
  p: AccessProfile,
  target: RouteTarget,
  protocol: WireProtocol,
  generation: string,
): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        target.profile,
        p.provider,
        p.product,
        p.account,
        p.credential,
        p.baseUrl,
        target.model,
        protocol,
        generation,
      ]),
    )
    .digest("hex");
