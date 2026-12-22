// Preload for a built CLI child. The tsx loader option has no effect in a worker of that child, but this call has.
import { register } from "tsx/esm/api";

register();
