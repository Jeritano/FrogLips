import type { ServerStatus } from "../../types";

/** The status of a model that has no server process here to ask: one loaded
 *  inside the app, or one that runs somewhere else. */
export function readyStatus(model: string, backend: string): ServerStatus {
  return {
    running: true,
    ready: true,
    model,
    backend,
    host: "",
    port: 0,
    last_error: null,
  };
}

/** The status once such a model is stopped. */
export function stoppedStatus(): ServerStatus {
  return {
    running: false,
    ready: false,
    model: null,
    backend: null,
    host: "",
    port: 0,
    last_error: null,
  };
}
