export const FRONT_MOUNT = "agent-device";

export const FRONT_PREFIX = `/v1/${FRONT_MOUNT}`;

export const PROXY_BASE_PATH = "/agent-device";

// why: agent-device sends this header on every upload, artifact download and diagnostics request once it holds a lease; a gateway routes by it.
export const LEASE_HEADER = "x-agent-device-lease-id";

// why: the front tells the host which handed-over lease a call belongs to, since agent-device's own lease id is not the lease simlock ends; the host reads it and the proxy never forwards it.
export const ATTACH_HEADER = "x-simlock-lease-id";

// why: the front marks the re-allocate it makes after agent-device forgot a lease, so the host can tell it from an open; the front drops any copy a client sends.
export const RESTORE_HEADER = "x-simlock-restore";
