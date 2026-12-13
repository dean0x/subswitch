import { RELAY_DRAIN_MS } from "../../src/relay-handover.js";

// Use a short drain bound in a real CLI child without a production test flag.
globalThis.setTimeout = new Proxy(globalThis.setTimeout, {
  apply(schedule, receiver, args: unknown[]) {
    return Reflect.apply(schedule, receiver, args[1] === RELAY_DRAIN_MS ? [args[0], 2500, ...args.slice(2)] : args);
  },
});
