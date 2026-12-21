# Agent rules: testing

Rules for writing tests in this repo. A test is a claim about behaviour that
outlives the person who wrote it, so these are binding in the same way the
other files here are: a change whose tests violate them is rejected even
though the suite is green — being green is exactly the failure mode.

Start with a user goal and a plausible way it could fail. Prefer a fast
integration test that would catch that failure through the interface the
user relies on. Among tests that exercise the same path and catch the same
faults, keep the simplest (rules 6 to 9).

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

2. **Every test must be able to fail, for the right reason.** For a new
   or strengthened test, see a *named assertion* fail on the missing
   behaviour or temporarily break that behaviour, run the test and
   restore the code. A test that still passes is not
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

3. **Cover use cases and contracts.** For a changed workflow, drive the
   real command, HTTP route, MCP tool or console action through the
   collaborating modules. Fake the device or external service. Assert the
   result and any consequential state through what the caller can do or
   see next. For example, at capacity, close a lease and acquire another.
   A successful close alone could leave the slot occupied.

   Protect each distinct promised outcome, including observable failures,
   fallbacks, recovery, stored records and events. A public module contract
   can itself be the use case. Choose representative inputs by outcome and
   risk. Add another case only for a distinct obligation or a credible
   fault that the others miss. A changed function, branch, line count or
   coverage score alone never calls for a test.

   **Strict areas** in [toolchain.md](toolchain.md) also need a test for a
   path no normal journey exposes (a safety check, an interleaving), when
   losing it does harm: it touches a device simlock does not own, loses a
   lease or grants it twice, leaks a device or a capacity slot, corrupts or
   loses stored state, or lets bad wire input through. Name the harm. A
   path whose loss does none of these follows the rest of this rule like
   any other code: being in a strict area is no reason for a test. One
   scenario can protect many paths.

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

7. **Reuse, extend, then add.** Search across test lanes. If an existing
   assertion catches the fault through the required entry point, run it
   and cite it. Otherwise extend the nearest relevant scenario. Add a
   separate test only for a gap that needs a different setup, action or
   independent failure check. Keep unrelated workflows separate. Grouping
   duplicate inputs in a table still pays for every case.

   Each spec Tests line identifies an obligation. Several lines can cite
   different assertions in the same scenario. Preserve every specified
   case and seam. Run a shared contract suite over its implementations.
   Skip duplicate checks of helpers, forwarding, field mapping or private
   steps the scenario already proves.

   | What could break | Where to test |
   | --- | --- |
   | User action, wiring, error or recovery across modules | Fast integration through the user's entry point, with the platform faked |
   | Complex parsing or policy boundaries, a race, a safety invariant or a module contract hard to exercise above | A focused test through the module surface (rule 6), limited to the distinct risk |
   | Interpretation of external output | A recording of the real output |
   | Real device behaviour | The slow lane when the device is essential |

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
   `main` keeps its reproduction as its regression test. For a defect
   found in a pull request, use the failing scenario or extend the nearest
   one (rule 7). If a new test is necessary, the fix report names the
   test it could not extend and why. A review asks for a test only for such a defect, or for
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

11. **A test costs every later run: it earns its place and wastes no time.**
    Each shape below was found in many tests at once when the suite was cut
    by half. Check every test you write or change against both lists.

    Signs a test is worth little. Extend another test or write none:

    - **The same behaviour again in another role.** "Through a gateway", "on
      a worker", "over HTTP too", where that path only forwards. One test
      proves the forwarding. Repeat a case only where the role's own code
      decides differently.
    - **A grid of states and verbs.** Release, expiry and a restart, each for
      a ready, absent and quarantined device. Keep one case per outcome the
      code distinguishes.
    - **Rows that take the same branch.** A second model name, a second
      refusal reason or a third port proves nothing the first did not.
    - **One route's copy of a shared check.** "Answers 403 to an agent
      token" is one test over every route (rule 8).
    - **A call that was not made, or was made once.** "Startup calls
      `listManaged` once per platform" pins the code, not a promise. Assert
      what the user would lose, unless the call itself is the harm (a second
      device created, a download repeated).
    - **A value restated.** A test that the default is 1, or that a message
      has these words, fails only when someone changes it on purpose.
    - **Someone else's code.** That a menu closes on Escape, a table pages or
      SQLite keeps a row is the library's test. Ours is what we do with it.
    - **An interleaving nobody can see.** A race earns a test for the harm it
      does (a leaked device, a lost lease), not one for each await it could
      fall between.
    - **Tests of the tools that test.** A check that runs on every commit is
      exercised by running. A helper, a lint rule or an agent script gets its
      normal path and the failure that would do harm, not a suite.

    Signs a test is slow. Vitest prints each test's time: over 300 ms in the
    unit lane or 5 s in e2e needs a reason you can name (a real process, a
    restart), and is otherwise one of these:

    - **Waiting on a poll.** Await the promise that already answers (the
      command's exit, the response, the event) before polling for its side
      effect. A poll keeps the lane's interval.
    - **Waiting out a real default.** A lock test sat through SQLite's 5 s
      busy timeout. Make the bound an option of the module and pass 50 ms.
    - **Waiting to prove nothing happened.** Drive the clock past the moment
      it would (rule 10), or assert what makes it impossible.
    - **A delay built into the test's own child.** Wait for the child's first
      output, prove once by hand that a late child still passes, and commit
      no delay.
    - **Closing a server that keeps connections alive.** `server.close()`
      waits seconds for them: call `closeAllConnections()` with it.
    - **A daemon, process or page per row.** Start it once and loop the rows
      inside one test. An e2e daemon costs 2 to 3 s in CI, and the test lint
      fails an e2e table that starts one per row.
    - **A variant tested in the slowest lane.** An e2e test proves that a
      command is wired end to end, once. Its refusals, filters, limits and
      fields are cases of the in-process test (rule 7).
    - **Data bigger than the boundary.** Three parallel uploads prove what
      ten do. A size counts only on the two sides of its limit.
    - **Reading the repository once per test.** Scan or parse it once per
      file and let each test ask the result (`src/structure.repo.test.ts`).
