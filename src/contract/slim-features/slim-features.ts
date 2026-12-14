import { z } from "zod";

/**
 * why: the slim features a lease may need (ADR 0105 §2), simslim v0.15.0 `features.go` in its order; the iOS driver holds the map to services, and one test holds the two lists equal. Every re-sync moves the protocol.
 */
export const SLIM_FEATURE_NAMES = [
  "push",
  "storekit",
  "app-store",
  "universal-links",
  "spotlight",
  "files-recents",
  "siri",
  "icloud",
  "keychain-sync",
  "contacts",
  "calendar",
  "reminders",
  "mail",
  "photos",
  "health",
  "homekit",
  "imessage",
  "widgets",
  "wallet",
  "maps",
  "weather",
  "news",
  "game-center",
  "find-my",
  "mdm",
  "app-clips",
  "screen-time",
] as const;
export const slimFeatureNameSchema = z.enum(SLIM_FEATURE_NAMES);
