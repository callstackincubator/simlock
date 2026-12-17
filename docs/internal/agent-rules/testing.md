# Agent rules: testing

Rules for writing tests in this repo. A test is a claim about behaviour that
outlives the person who wrote it, so these are binding in the same way the
other files here are: a change whose tests violate them is rejected even
though the suite is green — being green is exactly the failure mode.

A test is also a cost. Every later change to the code it covers runs it,
reads it, and may have to edit it. So the suite holds the fewest tests that
prove the behaviour, each at the cheapest level that can prove it
(rules 6 to 9).

A pin (`*.pin.test.ts`) is the one exception. It records what code does
today so a refactor can show it changed nothing, and the refactor's PR
deletes it before merge (delivery rule 18). Only rule 2 binds a pin, and
the test lint skips pin files. A pin the review promotes meets every rule
here and moves into its module's test file.

1. **A test's title is a claim, and the body must prove that claim.** A title
   that promises more than the body asserts is a defect, not a wording
   problem: it tells every later reader the case is covered when it is not,
   and that reader stops looking. If the body cannot prove the title, narrow
   the title to what it does prove. The claim goes in the title, never in a
   comment above the test (architecture rule 17). A title may claim one
   behaviour with several cases ("maps the installer's progress to the
   percentage the requester sees"): the body then checks every case, as one
   table when the cases differ only in data.

2. **Every test must be able to fail, for the right reason.** Before you
   trust a test, break the code it covers, run it, and watch it fail on a
   *named assertion* — then restore the code. A test that still passes is not
   a test; it is a green light wired to nothing. A test that fails only by
   timing out pins the schedule rather than the behaviour, and will keep
   passing when the behaviour is wrong but fast. This is the single most
   repeated defect in this repo's review history: assertions that hold
   equally against the correct and the broken implementation; rule 10 lists
   the shapes it takes. An assertion on an exact count of things the test
   does not own (pending timers, calls, events) fails the day unrelated code
   adds one, and fails only under some schedules: assert on what the title
   names. A count on a fake or clock that only this test drives is owned. A test that some input is refused
   starts from an input that is accepted, asserts that, then changes one
   thing: otherwise it stays green when the input is refused for another
   reason.

3. **What a caller can see is tested, once, at the invoker's seam; in a
   strict area, every path is.** Every behaviour a caller, a user, a
   stored record or an event can see has a test that goes red when its
   code is deleted, error paths and fallbacks included: one scenario test
   at the highest seam that can see it (a command, a route, a tool call,
   a module's `index.ts`), with the platform faked, its cases as a table.
   Branch coverage below that seam is not a goal, and a branch whose
   deletion nobody can see needs no test: it is a candidate for deletion. In the strict areas
   [toolchain.md](toolchain.md) names, which guard safety rules or state
   that runs under concurrency, production code that can be deleted with a
   green suite is untested, whether anyone can see the difference or not;
   only a log line is left to rule 8.
   When nothing goes red, whatever you believed covered the path stops short
   of the part that matters — usually because the test exercises an
   internal callback rather than the observable output the path exists to
   produce. Write the test that goes red, then restore the code. Mutation
   testing does this mechanically, weekly, for the newest changes on `main`
   ([toolchain.md](toolchain.md) says where it runs).

4. **A test that enforces a rule must see everything the rule covers.** A
   boundary or invariant test enforces its rule only where it happens to
   look. One that scans a single directory, follows only static imports, or
   checks only the first element of a collection leaves the rest
   unguarded — and reads, to everyone after you, as though the whole rule
   were covered.

5. **A flake is not diagnosed until it reproduces on a commit that predates
   the change.** "Probably unrelated" and "it passed when I re-ran it" are
   guesses. Check out the base commit, run the same test, and let the result
   decide; a failure that reproduces there is not yours to fix in this
   change, and one that does not reproduce is yours. Never skip, disable, or
   quarantine a test to get to green. A test of a fact Windows does not have
   (a POSIX mode, a launchd file) is skipped on `win32`: that is not
   skipping to get to green.
   Most flakes are written, not found: an assertion on a deadline, a
   duration, a throughput or a frame time without a fake clock passes on
   an idle machine and fails on a loaded runner. A bound on real time
   belongs in a `*.timing.test.ts` file or the slow lane, never in a unit
   or e2e assertion.
   Four more shapes are written the same way, and the test lint fails
   each one in a test file or a test helper (`.agents/test-shapes/`): a
   sleep on the real clock right before an assertion (wait for the event
   itself), a port picked with `freeLoopbackPort()` and bound later
   (`startOnFreePort`, `withHttpDaemon`), a loop that steps a fake clock
   a fixed number of turns at a time until something settles
   (`advanceUntil` in `src/test-support/`), and a test timeout above the
   unit lane's 20 s with no `why:` above it. Where the shape is right (a
   port wanted closed, a wait that proves nothing happened), a `why:`
   comment directly above it says so.
   Once a failure has reproduced on a base commit, it is recorded so nobody
   proves it again: an open issue labelled `flaky-test` names the test by
   file and title. A failure that matches an open `flaky-test` issue skips
   the base-commit run; link the issue in the PR instead. One that
   reproduced on base and has no issue gets a `bug:new` issue with that
   label. Closing the issue ends the exemption.

6. **Test a module through its surface.** A test drives a module through
   what its entry point exports, or through a host surface above it (a
   command, an HTTP route, a tool call). A test of an internal file earns
   its place only for pure logic with many cases (a planner, a parser) or
   for an ordering the surface cannot force, or when the file is a part of a
   decomposed module (ADR 0063 §2), and says which in a `why:`
   comment above its `describe`; any other goes through the surface, or is
   deleted when a surface test already proves its claim. What the module does to a port
   (a driver call, a download, a write) is output, and a fake port's record
   of it is a fair assertion; the exact sequence of those calls is not,
   unless the order is the claim. Internal state (a claim, a reservation, a
   private field or method) is proven by what happens next: "the slot is
   freed" is "a later request at the limit is granted". A change that keeps
   behaviour and only moves code edits no test; one that has to shows the
   tests pin structure, not behaviour. The exception is a decomposition
   that keeps behaviour: it may move a test to the part's interface, the
   claim and its cases staying, only the seam moving down (ADR 0063 §2).

7. **Prove each claim once, at the cheapest level that can prove it.**
   Before you add a test, search for one that already proves the claim or
   the behaviour next to it, and extend that one (a case, an assertion);
   write a new test only when none does. A spec's Tests line is one test:
   the cases it lists go in that test's body, as one table when they differ
   only in data, never one test per case. A contract several
   implementations share (the worker's and the gateway's handlers of one
   operation) is one suite run over each of them. Behaviour a change keeps
   "as today" is proved by the test that already proves it; a new test
   only when none does, or as the control case a new group of tests needs.
   A claim proved at one level is not proved again at another, nor through
   a second seam of the same level:

   | Claim                                                      | Level                                               |
   | ---------------------------------------------------------- | --------------------------------------------------- |
   | Modules are wired together; a wire format; what a command prints | end to end, with the platform faked           |
   | Branches, errors, ordering, safety rules                   | the module's surface (rule 6)                       |
   | What an external tool prints, and how it is read           | that tool's real output, recorded as a fixture      |
   | It works on a real device                                  | the slow lane, only where nothing cheaper proves it |

8. **A property every instance shares is one test.** When every instance
   of something must have the same property (every event matches its
   documented payload, every error body carries a code, every command has
   help text), one test checks every instance (rule 4), not one test per
   instance. A log line is tested only when the user docs describe it.
   Text that tells the user what to run is tested by running it: the
   command, with the values the code put in it, is one the product
   accepts. `src/daemon/runtime-missing-refusals.test.ts` does that for
   an Android lease request refused with `RUNTIME_MISSING`, on a worker
   and through a gateway; a new path that builds that refusal for a lease
   is a row there, as `seedRows` there does for an Android seed and
   `runtime-missing-refusals-ios.test.ts` for an iOS seed. The iOS lease
   and fleet install refusals have no such table yet.

9. **A regression test is for a bug that reached `main`.** A bug found on
   `main` keeps its reproduction as its regression test. A defect a review
   finds in a pull request is fixed and proven as rule 7 says: by extending
   the test that proves the behaviour next to it, and by a new test only
   when none does; the fix report then names the test it could not extend,
   and why. A review asks for a test only for such a defect, or for
   behaviour rule 3 or the spec requires: never for a case that cannot
   happen.
   A bug seen on a device or in a real tool's output keeps a slow-lane test or a recorded fixture as its regression test, or its PR says `No hardware test: <reason>`.
   Its triage report says which on its `Seen on:` line, one of `device`, `tool output` and `fakes`, which the `gh` shim holds to those words; the spec review judges the reason, and "a fake covers it" is none when the fake was typed by hand and the bug or its fix turns on how the real tool spells or shapes what it prints.
   What stands for a tool's output in a test is its recording (`src/drivers/recordings/`, replayed through `src/drivers/test-recordings.ts`), never a string typed to look like it; a level, a package id or an error line a fixture needs is read from there.

10. **The usual ways an assertion cannot fail.** Each of these passes
    against a broken implementation; check every test you write or change
    against the list:

    - **A clause of the title has no assertion.** "Grants X and reserves
      capacity" checks the grant only. Every clause gets its own assertion.
    - **"Every", "any" or "whatever" proved by one case.** Two cases at
      least, one of them the edge. A claim about a choice ("the least
      recently used", "the id breaks the tie") needs a fixture with something
      else to choose.
    - **Order, one write, or a state on the way, read from the end state.**
      Two writes, or the wrong order, end in the same state. Observe the
      order (events in sequence, a step held and its state asserted) or
      inject a fault between the writes.
    - **An assertion that a failure also satisfies.** `not.toBe(pending)`
      passes on a rejection; `toBeInstanceOf(Error)` passes on a
      `TypeError`; `x?.()` passes when nothing was recorded. Assert the
      exact value, or the named error and its code.
    - **An expected value the code under test computed.** `expect(total)
      .toBe(blocks * bsize)` with the code's own formula, or a value read
      back through the module the test exercises, passes whatever the
      formula gets wrong. Take expected values from a literal, a worked
      example or the spec. Comparing two outputs of the code is fair only
      when the claim is that they match (field order does not matter, routed
      equals direct), and one of them is also asserted against a literal.
    - **State read from a copy taken before the act.** Read it again from
      the system after.
    - **A time boundary not straddled.** One advance past both the old and
      the new deadline proves neither; assert just before and just after.
      Let pending work finish before asserting. To prove something never
      happens, advance past the moment it would.
