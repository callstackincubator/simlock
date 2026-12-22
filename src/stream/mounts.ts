import type { Role } from "../contract/index.js";
import type { ModuleIdentity, ModuleLease } from "../modules/index.js";
import {
  handleStreamRequest,
  relayedDeviceTargetOf,
  relayedLeaseTargetOf,
  streamTargetOf,
  type StreamEnds,
  type StreamServiceOptions,
} from "./service.js";

// why: exhaustive over `ModuleIdentity["role"]` so a new role cannot fall through quietly.
function toStreamRole(role: ModuleIdentity["role"]): Role {
  switch (role) {
    case "operator":
      return "admin";
    case "viewer":
      return "viewer";
    case "agent":
    case "worker":
      return "agent";
  }
}

// why: the shape the HTTP layer mounts, declared here rather than imported from `src/http`, because a
// stream is the same exchange whether a console on this host asks for it or a gateway relays one, and a
// component that imports the front end it is mounted into cannot be mounted into a relay as well.
export interface StreamMount {
  handle(request: Request, identity: StreamIdentity): Promise<Response>;
}

// why: `expiresAt` is set for an identity that signed in through a proxy and for a token made with an expiry; a token with none and the local socket have none.
export interface StreamIdentity {
  readonly principal: string;
  readonly role: ModuleIdentity["role"];
  readonly expiresAt?: number | undefined;
  readonly onRevoked?: StreamEnds["onRevoked"];
}

export interface StreamRelayTarget {
  (request: Request, tenant: string): Promise<Response>;
}

export interface StreamLeaseHandler {
  (request: Request, identity: StreamIdentity, lease: ModuleLease): Promise<Response>;
}

// why: the lease is resolved and its owner checked by the HTTP layer before this runs, so the handler
// takes the lease as given and names a stream by it.
export function createStreamLeaseHandler(options: StreamServiceOptions): StreamLeaseHandler {
  return (request, identity, lease) =>
    handleStreamRequest(
      options,
      request,
      {
        principal: identity.principal,
        role: toStreamRole(identity.role),
      },
      {
        leaseId: lease.id,
        ...(lease.workerId === undefined ? {} : { workerId: lease.workerId }),
        ...(lease.workerLeaseId === undefined ? {} : { workerLeaseId: lease.workerLeaseId }),
      },
      identity,
    );
}

export function createStreamMount(options: StreamServiceOptions): StreamMount {
  return {
    handle: (request, identity) =>
      handleStreamRequest(
        options,
        request,
        {
          principal: identity.principal,
          role: toStreamRole(identity.role),
        },
        streamTargetOf(new URL(request.url).pathname),
        identity,
      ),
  };
}

export function createStreamRelayTarget(options: StreamServiceOptions): StreamRelayTarget {
  // why: a relay is admitted only from a gateway session, and the gateway has already refused a caller
  // that is not an operator, so a device stream on this door is served whatever the tenant.
  return (request, tenant) => {
    const { pathname } = new URL(request.url);
    return handleStreamRequest(
      options,
      request,
      { principal: tenant, role: "admin" },
      relayedDeviceTargetOf(pathname) ?? relayedLeaseTargetOf(pathname),
    );
  };
}
