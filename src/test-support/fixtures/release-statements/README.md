# Statements of who built a release

- `0.5.0.json`, `0.12.0.json`: what `https://registry.npmjs.org/-/npm/v1/attestations/simlock@<version>`
  answered on 2026-12-25.
- `trusted-root.json`: sigstore's keys (`trusted_root.json` of `tuf-repo-cdn.sigstore.dev`) of the same day.
  They verify the two above without the network.
- `signed-by-others.json`: statements about a made-up simlock 1.2.3, one per signer that is not ours, or is
  ours and says something else, with the keys that verify them. Made once with `@sigstore/mock` 0.12.1, whose
  private keys were thrown away: a certificate names the workflow, the issuer and, in the field
  `1.3.6.1.4.1.57264.1.18`, the workflow that was started. The first is signed as our own workflow signs.

A statement is checked at the time in its log entry, so none of these expires.
