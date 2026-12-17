# Explicit cross-host check

Use only for a named real-network or independent-worker risk. State the
topology and expected observation first. Keep coordination outside Simlock.
The daily driver is the gateway and client, the spare is the device worker.
Running a second device worker on the daily driver needs separate permission.

1. Confirm the maintainer's per-host grants and the same candidate checksum
   on both hosts, except for a deliberate version compatibility exercise.
   Use separate test homes. Take a release reservation on each host before
   starting services. Keep owner tokens local. If either fails, immediately
   release the other and report the missing resource.
2. Renew on each host as for a local run. Bind the gateway to the test
   network, join the spare, then exercise the applicable gateway and remote
   HTTP briefs across hosts. Check worker identity, the next operation after
   interruption, and release from the gateway and worker views. Never infer
   independent-worker coverage from a single worker.
3. On loss of either reservation, stop issuing work. Clean up only owned
   resources with a valid reservation on that host, release both claims and
   report leftovers. Keep these observations separate from routine baselines.
