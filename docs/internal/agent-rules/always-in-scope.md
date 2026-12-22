# Shared scope

These obligations apply even when the spec omits them. Build and review
them; don't require the spec to repeat them. A conflict with a binding
rule or accepted ADR needs explicit maintainer authorization to amend it.

1. Correct claims the change introduces or invalidates in docs, comments,
   test titles and module manuals. Record unrelated drift as a nonblocking note.
   Update README and website claims for public changes (`change-public-surface`).
2. Correct help, usage and errors. Keep repo paths out of product messages;
   test commands they recommend.
3. Update both event catalogs when an event changes (`add-event`).
4. Exercise changed use cases through real collaborators, including relevant
   failure, recovery and later state. Extend existing scenarios first.
   In a strict area, cover each path whose loss does harm (testing rule 3).
5. Check invariants across their entire scope.
6. Enforce each decision in one place.
7. Give external APIs a port and a fake.
8. Validate shape and bounds of wire inputs before use or storage (safety 10).
9. Keep module imports behind `index.ts`; use one factory for host wiring.
   New modules need a manual and architecture entry (`add-module-or-driver`).
   Keep only knowledge the code cannot express in manuals.
10. Register otherwise invisible entries and dependencies in `.fallowrc.json`.
11. Comments explain `why:` or go.
12. Follow `vendor-third-party-code` for licenses, notices, checksums and inventory.

CI proves the suite; missing local full-suite results are not a finding.
