// why: a request's token is checked once, when it arrives, so what it opened and still holds would
// outlive the token. This is the one record of those connections: each kind enters when it opens,
// leaves when it ends, and is closed here when its token is revoked.
import type { Identity } from "../auth/index.js";

export interface TokenConnections {
  track(identity: Pick<Identity, "principal" | "via">, close: () => void): () => void;
  closeForToken(tokenId: string): void;
}

export const TOKEN_REVOKED_CLOSE = { code: 4003, reason: "token revoked" } as const;

export function createTokenConnections(): TokenConnections {
  const open = new Map<string, Set<{ readonly close: () => void }>>();
  // why: a connection can take seconds to open after its token was checked, so one whose token was revoked meanwhile is closed as it enters.
  const revoked = new Set<string>();
  return {
    closeForToken: (tokenId) => {
      revoked.add(tokenId);
      const connections = open.get(tokenId);
      open.delete(tokenId);
      for (const connection of connections ?? []) connection.close();
    },
    track: (identity, close) => {
      // why: a handover's principal is its owner's token, so it ends with it; a proxy sign-in has no token to revoke.
      if (identity.via !== "token" && identity.via !== "handover") return () => undefined;
      const tokenId = identity.principal;
      if (revoked.has(tokenId)) {
        close();
        return () => undefined;
      }
      const connection = { close };
      const connections = open.get(tokenId) ?? new Set();
      connections.add(connection);
      open.set(tokenId, connections);
      return () => {
        connections.delete(connection);
        if (connections.size === 0 && open.get(tokenId) === connections) open.delete(tokenId);
      };
    },
  };
}
