# Agent rules: architecture

Rules for anyone (human or agent) writing simlock code. Violating these is
grounds for rejecting a change even if it works.

1. **The core is platform-agnostic.** Core modules must never import platform
   code, shell out to `simctl`/`avdmanager`/`adb`/`emulator`, or branch on
   platform. All platform behavior goes through the driver interface
   (`resolveSpec / provision / makeReady / reclaim / shutdown / destroy /
   estimate`).
2. **iOS and Android are encapsulated in their own driver modules.** Nothing
   outside `drivers/ios` may reference simctl concepts (UDIDs are opaque
   strings to the core); nothing outside `drivers/android` may reference
   AVDs, snapshots, adb serials, or ports. This extends to configuration and
   to the lease environment: `drivers.<platform>.*` config entries, the
   keys a driver declares under its platform's section (`ios.slim`,
   `android.emulator`; ADR 0065) and the `environment` map a driver
   returns with a grant are **opaque to the core** — it stores, merges,
   and forwards them without interpreting a single key. A core module
   that knows what `deviceRoot` means for iOS, what `ios.slim` holds, or
   that `ANDROID_ADB_SERVER_PORT` is a port, has leaked. One exception,
   also to rule 7: the agent-device host runs `xcrun simctl` itself to
   build agent-device's iOS runner, only in its private set
   ([ADR 0116](../adr/0116-a-macos-worker-may-make-and-delete-a-throwaway-simulator-in-a-private-set-to-build-agent-devices-ios-runner.md) §3).
3. **Adding a driver must require zero core changes.** If a new driver needs
   a core edit, the driver interface has leaked — fix the interface, don't
   special-case the core.
4. **Each distinct functionality is its own module** with an explicit public
   surface: leasing, queueing, registry, capacity, cleanup, event bus,
   drivers, CLI protocol. No cross-module reach-ins to internals — if module
   A needs module B's data, B exposes it deliberately or A subscribes to B's
   events.
5. **Loose coupling via the bus is for observers only.** Transactional flows
   (lease request → queue → provision → ready → grant) are explicit direct
   call chains. Never implement a step of a workflow as an event handler.
6. **The device state machine is the single source of truth.** All state
   transitions go through the core's transition function; drivers and rules
   never mutate device state directly. Do not add platform-specific states.
7. **All destructive operations go through driver verbs** invoked by the core
   (lease path or the cleanup reaper). No module calls `destroy`/`erase`
   ad hoc.
8. **The daemon owns all state; the CLI is a thin client.** No decision logic
   or state caching in the CLI beyond rendering and holding the lease
   connection.
9. **Every external API is accessed through a port interface** (`Filesystem`,
   `ProcessRunner`, `Clock`, `SystemStats`, …) injected at startup — never
   import `fs`/`child_process` or call `Date.now()`/`setTimeout` directly in
   application code. Tests use the in-memory/fake implementations; if a new
   external dependency appears, define its port first:
   [the ports manual](../../../src/ports/AGENTS.md) says how.
10. **A rule is enforced in exactly one place.** Never implement the same
    decision twice — not in two modules, not on two code paths through one
    module, not "once for the fast path and once for the general path". If
    two call sites both have to answer the same question, one of them calls
    the other or they both call a third; whichever shape you pick, deleting
    the duplicate must be part of the change, not a follow-up.

    This is not a style preference. Duplicated enforcement does not stay
    duplicated — it *diverges*, and it diverges silently, because each copy
    keeps passing its own tests. The two copies then answer differently
    depending on which path a caller happened to take, which reads to
    everyone downstream as non-determinism rather than as a bug with an
    address.

    Worked example, from this repo: the gateway's `noWait` rejection was
    enforced both in `FleetLeaseCoordinator#admit`'s direct look and in
    `#dispatch`'s ordered walk. Four consecutive review rounds each found a
    real defect in that loop, and each fix to one path opened a gap in the
    other — a request that answered `NO_CAPACITY` immediately or waited in
    the queue depending on whether *unrelated* requests happened to be
    queued at the time. No single patch closed it; the duplication was the
    defect, and it was only fixed by making one path call the other.

    So when a review finding says "and the same check in the other path
    needs updating too", treat that sentence as the finding. Fix the
    duplication, not the symptom.

    The same holds for knowledge. A constant, an environment key, an id
    format or a list of allowed values (the platforms) is known to one
    module, and the others ask it through its surface. Where a boundary
    forbids the import (the contract imports nothing, ADR 0003), the copy
    is checked by a test that fails when the two disagree. The
    agent-device lease TTL floor, 5 s, is set in agent-device's config check
    (`definition.ts`) and again in its TTL parser (`front/ttl.ts`): the day one changes, the other is wrong.
11. **Every wait that crosses a process boundary is bounded, and the budget
    does not reset.** An RPC to a worker, a handshake, a subscription, a
    forwarded command: each needs an explicit deadline, and a caller that
    times out must leave the far side no worse off. A budget that restarts
    on an internal state change (a waiter cycling `processing` -> `queued`,
    a link reconnecting) is not a bound at all — the caller can wait forever
    while every individual wait looks bounded. Say what the budget is
    measured from, and make it monotonic from there.
12. **Every exit from a method leaves its subject in exactly one named
    state.** A waiter, lease, timer, subscription or callback is, at every
    return and every throw, either terminal or in a state something else is
    driving — never both, never neither, and never live after the thing it
    belongs to has settled. Two pieces of bookkeeping that must agree about
    one subject will eventually disagree; keep the state in one place and
    let the other read it. The tell is a resource that "usually" gets
    cleaned up on the happy path: enumerate the exits instead, including
    the ones that throw.
13. **A claim in a comment or doc is part of the change.** If your change
    makes a nearby comment, doc paragraph or test name false, fix it or
    delete it in the same commit — a stale claim is worse than no claim,
    because it is trusted. Do not trust the comments you are reading either:
    verify a strong claim about an invariant against the code before relying
    on it, and treat one that is no longer true as a defect you found.
    A false comment that rule 17 does not allow is deleted, not fixed.
14. **A module's public surface is its `index.ts`.** A component that is a
    directory exports what others may use from `index.ts`, and nothing
    outside the directory imports a file inside it, except the `index.ts`
    or `testing.ts` of a component nested inside it (`contract/operations`
    inside `contract`); the directory's own tests may, and another
    component's tests may import its `testing.ts`, which holds fakes and
    test wiring and nothing production code uses.
    Every directory under `src/` with an `index.ts` is a component without
    being listed anywhere, and `pnpm lint` enforces this for all of them
    (ADR 0027). Two components never import each other, directly or
    through a third: a cycle means they are one module or a decision sits
    in the wrong one; a unit test enforces it. The breaches that predate
    the check are listed in `.dependency-cruiser-known-violations.json` and
    `.dependency-cruiser-known-cycles.json`; those lists only shrink. The
    console enters the contract's `grammar` and `inbox` families through their
    indexes like any other component. A single-file
    component's surface is what the file exports, and a component whose
    surface has grown past one file becomes a directory with an index, not
    a second file others reach into.
15. **Dependencies point from the optional to the required, never back.**
    The lease transaction (request book, queue, acquisition, planner,
    provisioner, lifecycle, release, reclaim, registry, capacity) is the
    required core. Everything that improves on it without being needed for
    a lease to be granted and released — the warm pool, the cleanup reaper,
    the health monitor, doctor, the capacity observer, the console — is
    optional, and the dependency runs one way: the optional component reads
    the core through ports it is handed and acts through the core's own
    verbs; no required component imports, calls or holds a port to an
    optional one. The test is that the composition root can wire the
    optional component or nothing, and the transaction behaves the same
    minus the improvement. A required component that "just needs one
    answer" from an optional one has the dependency backwards: either the
    answer belongs in the core, or the optional component should react to
    the core's committed fact instead. When the required side calls the
    optional one through an interface, the required side declares it and
    exports it from its index: leasing declares `LeaseEndParticipant`,
    agent-device implements it, and leasing never learns agent-device
    exists.
16. **Policy is a pure function; the mechanism that acts on it is separate.**
    A component whose behaviour is meant to be tuned — a routing policy, a
    cleanup rule, a capacity strategy, a warm-pool policy — keeps its
    decision in a pure function over a view, returning proposals, with the
    executor that claims, reserves and calls drivers beside it and shared.
    Changing the algorithm then changes the pure function and its tests
    and nothing else. `src/gateway/routing/`, `src/core/cleanup/` and
    `src/core/capacity/strategies/` are the precedents for the split;
    rules 19 and 20 say when a second policy gets a registry and what
    shape it takes.
17. **A comment says why, or it goes.** A comment starts with `why:` and
    says why the code does something a reader would not expect: a
    workaround for an upstream bug or unexpected behaviour (link it), a
    platform quirk, or an invariant the types cannot express (a lock to
    hold, an order to keep). Never what the code does, a list of other
    places, fields or callers, a pointer to another declaration, an ADR
    citation, history or plans. A test's claim goes in its title. Also
    allowed: a doc comment on a declaration `simlock/client` or
    `simlock/admin` exports (`src/client/index.ts`, `src/admin/index.ts`), a
    script's usage header, a comment that carries a link, and tool
    directives (`@ts-expect-error`, `oxlint-disable`, `fallow-ignore`,
    `Stryker disable`). This rule overrides the comment density of the code
    around you. `.agents/scripts/comment-lint.mjs` enforces the shape: the
    commit hook and CI reject every comment a change adds or edits that is
    none of these. The shape is not the whole rule: a `why:` that says what
    the code does is still a comment to delete, and a `why:` that is false
    is a claims finding (rule 13). Older comments are the weekly
    `garden-comments` routine's.
18. **A module hands out a capability, not its parts.** A module a change
    adds, or whose `index.ts` a change grows, exports a factory that takes
    its dependencies and returns a handle holding what a host plugs in (a
    lease-end participant, an HTTP mount, findings, `start` and `stop`),
    plus the types a caller passes or reads. It does not export the
    classes it is built from or pieces the caller must assemble; knowing
    its internal objects, the order to call them in or its shutdown order
    is the module's job. The test: the composition root imports from it
    only the factory and those types. An index that predates this rule is
    not a finding until a change grows it. The exception is a module that
    imports nothing and that no host wires, such as `shared` and
    `agent-identity`: it exports its pure functions directly.
19. **An extension point is added when a second implementation is named,
    not before.** Add an interface and a registry when a second
    implementation exists or is being built, or when an accepted ADR or
    the spec names one. Otherwise write a plain module behind its
    `index.ts` and no interface: an interface with one implementation and
    none named is a guess the second implementation usually proves wrong.
20. **Every extension point has the same shape.** The host that owns it
    declares:
    - a definition type (`<Thing>Definition`: `name`, its config schema
      and defaults, and `create`), exported from the host's `index.ts`
      when an implementation lives outside the host;
    - one registry keyed by name, and config and wire enums of the names
      derived from it, or, where a boundary forbids the import, checked
      against it by a test (rule 10);
    - one directory per implementation, entered through its `index.ts`;
    - one conformance suite every registered implementation runs
      (`describe.each` over the registry), beside each implementation's
      own tests.

    Adding an implementation is then a new directory, one registry line
    and its docs. `src/core/capacity/strategies/` is the closest
    precedent; its contract schemas are typed out by hand with no test
    that they match.
21. **A host never names an implementation.** The module that owns an
    extension point has no `kind === "<implementation>"`, no comparison
    against one stage's or rule's name, and no union of implementation
    names in its types. What varies by implementation comes from the
    implementation: a doctor finding carries its module, message and
    remedy instead of the host knowing `agent-device-unavailable`. The
    test: a new implementation changes no file of the host.
