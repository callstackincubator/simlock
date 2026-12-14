import type { AgentDeviceAvailability } from "./agent-device-supervisor.js";

export type AgentDeviceUpstreamState =
  | {
      readonly state: "running";
      readonly baseUrl: string;
      readonly token: string;
      readonly generation: number;
      readonly leaseMaxTtlMs: number;
    }
  | { readonly state: "unavailable"; readonly reason: string; readonly retriable: boolean };

export interface AgentDeviceUpstream {
  current(): AgentDeviceUpstreamState;
  fetch(request: Request): Promise<Response>;
}

export class SupervisorAgentDeviceUpstream implements AgentDeviceUpstream {
  // why: a request follows its caller's abort signal only through a weak reference, so a garbage collection of one nothing holds loses the abort and the call runs to undici's headers timeout.
  readonly #inFlight = new Set<Request>();

  constructor(readonly supervisor: { availability(): AgentDeviceAvailability }) {}

  current(): AgentDeviceUpstreamState {
    const availability = this.supervisor.availability();
    switch (availability.state) {
      case "running":
        return {
          baseUrl: availability.baseUrl,
          generation: availability.generation,
          leaseMaxTtlMs: availability.leaseMaxTtlMs,
          state: "running",
          token: availability.token,
        };
      case "unavailable":
        return {
          reason: availability.message,
          retriable: availability.reason === "start-failed",
          state: "unavailable",
        };
      default:
        return {
          reason: availability.state === "off" ? "off" : "starting",
          retriable: availability.state !== "off",
          state: "unavailable",
        };
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.#inFlight.add(request);
    try {
      return await globalThis.fetch(request);
    } finally {
      this.#inFlight.delete(request);
    }
  }
}
