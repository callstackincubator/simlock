export type TokenRole = "agent" | "viewer" | "operator" | "worker";

export interface TokenRecord {
  readonly id: string;
  readonly hash: string;
  readonly role: TokenRole;
  readonly label?: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly workerId?: string;
}

export function isExpired(record: TokenRecord, now: number): boolean {
  return record.expiresAt !== undefined && now >= record.expiresAt;
}

export interface TokenOperations {
  create(
    role: TokenRole,
    label?: string,
    expiresInMs?: number,
  ): Promise<{ record: TokenRecord; secret: string }>;
  list(): Promise<TokenRecord[]>;
  revoke(id: string): Promise<TokenRecord | undefined>;
  verify(secret: string): Promise<TokenRecord | undefined>;
}
