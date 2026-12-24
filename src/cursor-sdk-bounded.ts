import { err, ok, type Result } from "./result.js";

/** Start an operation of the SDK. A thrown error and a rejection give the same result. */
export const attempt = async <T>(start: () => T | Promise<T>): Promise<Result<T, unknown>> => {
  try { return ok(await start()); } catch (fault) { return err(fault); }
};

/** Wait for a promise that never rejects, but not longer than the limit. */
export const within = <T>(promise: Promise<T>, limitMs: number): Promise<Result<T, "timeout">> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(err("timeout")), limitMs);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(ok(value));
    });
  });
