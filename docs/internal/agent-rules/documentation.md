# Agent rules: documentation

Rules for anyone (human or agent) writing or editing documentation, or any
user-visible string the CLI/HTTP API/MCP server prints. Violating these is
grounds for rejecting a change even if the prose reads well.

1. **There are two audiences, and they get two places.** The website's
   docs, `website/src/content/docs/docs/` (one `.mdx` page each, sidebar in
   `website/astro.config.mjs`), are for end users of the built tool —
   someone who installed `simlock` and wants to use, configure, or
   integrate with it. `docs/internal/` (plus `AGENTS.md` at the repo root
   and the module manuals, rule 7) is for maintainers and coding agents
   changing simlock itself — architecture, flows, ADRs, agent rules, and
   future ideas. Nothing else under `docs/` holds end-user docs.
   Before adding a new doc, decide which reader it is for and put it in the
   matching place; do not add a third category.
2. **An end-user doc never cites an ADR, and never links into
   `docs/internal/`.** A reader installing and using the tool does not need
   to know a decision record exists, why it was made, or what its number is.
   If a sentence's only content is "see ADR NNNN" or "see ARCHITECTURE.md",
   either state the fact directly and drop the citation, or delete the
   sentence — never leave a dangling reference to an internal doc standing in
   for an explanation. This applies to every page under
   `website/src/content/docs/` and to `README.md`.
3. **Nothing the running tool prints or returns ever names a file path in
   this repository.** `--help` text, usage banners, error messages, and HTTP
   error bodies must not tell a user to go read a specific markdown file —
   that file may not exist for someone who installed from a package registry
   rather than cloned the repo, and even when it does, a bare relative path
   means nothing outside a checkout. Point at a page of the website docs by
   its full URL (under `https://incubator.callstack.com/simlock/docs/`)
   if a pointer is useful at all, or say the thing directly instead of
   pointing anywhere. A change that moves or renames a page a message points
   at updates the message in the same change.
4. **A doc that genuinely serves both audiences gets split, not shared.**
   The website's events reference (event names, payloads, when they fire)
   and `docs/internal/EVENTS.md` (the same catalog plus the ADR citations,
   authoring-rule cross-references, and design rationale behind each row)
   are the model. When an event is added or changed, update both in the
   same change.
5. **Casing is a directory-level convention, and new files match their
   neighbors.** The top-level files directly under `docs/internal/` are
   `UPPER-CASE.md`. `docs/internal/adr/` and `docs/internal/agent-rules/`
   are their own established `lower-case.md` namespaces (ADR numbers,
   agent-rule topics), and website pages are `lower-case.mdx` — match
   whichever directory a new file lands in, don't introduce a third casing
   style.
6. **Links between the two audiences run one way.** A maintainer doc may
   link to a website page for the same feature (by its full URL under
   `https://incubator.callstack.com/simlock/docs/`); a website page
   never links into `docs/internal/` (see rule 2).
7. **A manual says what the code cannot, or it goes.**
   `src/<module>/AGENTS.md` (and `ui/AGENTS.md`) opens with one `Does:`
   line, then holds what a change must not break and an agent would not
   see in the file it is editing: an invariant that spans files, an order
   to keep, a "never", a trap, a known gap. It holds no file list, no import list, no inventory
   of commands, components or fields, no default (rule 8) and no steps
   that follow one function's body: the code says those, and a copy is
   edited with every change. A line that restates code is deleted, not
   fixed. The shape and the budget are in
   [../templates/manual.md](../templates/manual.md), and
   `src/docs-manuals.repo.test.ts` holds them. A `CLAUDE.md` beside a manual
   holds only `@AGENTS.md`, so Claude Code loads the manual when it reads
   a file in the module; other agents load it by the rule in the root
   `AGENTS.md`. A path that runs through several modules (startup,
   device selection, `device.exec`) is a flow doc under
   `docs/internal/flows/`, linked from each module's manual. A manual and
   a flow doc hold no rationale (the ADR does) and no history (git does);
   a known gap lives in its module's manual.

8. **Point at a value's source; never copy it.** A doc, manual or comment
   that needs a number, default, limit or version that code defines names
   the constant and its file (`PROTOCOL_VERSION_RANGE` in
   `src/contract/protocol/protocol.ts`), not its value, and never counts the items a
   list beside it or another file holds ("these commands", not "seven
   commands"). An end-user doc that must show a value shows it, and the PR
   that changes the value updates it.
9. **A change to the public surface updates the website in the same
   change.** The public surface is everything a user or an integrator
   meets: CLI commands, flags, output and exit codes; configuration keys
   and defaults; HTTP routes, bodies and error codes; MCP tools; the
   `simlock/client` and `simlock/admin` exports; events; console screens;
   prerequisites and install steps. A change that adds, removes or alters
   any of it updates every website page that describes it — the guide
   that walks through it and the reference table that lists it — within
   rule 13, and adds a page to the sidebar when a new task needs one. Nothing generates
   these pages: the author and the reviews keep them true. The push hook
   and CI run `.agents/scripts/docs-surface-check.mjs`, which fails a
   change to the surface files its header lists that changes no page under
   `website/src/content/docs/`, unless a commit carries the trailer
   `Docs: none (<reason>)`.
10. **A rule goes in the strongest place that can hold it.** In this
    order: a test or a lint rule; a hook's refusal message; a `why:`
    comment at the one spot it binds (architecture rule 17); the module's
    manual (rule 7); a rule file in this directory. Before writing prose,
    ask whether a check could hold the rule instead. Once a check holds
    it, the prose is one line that names the check, not a description of
    what the check does.
11. **The steps of a task are a skill.** What an agent does for a task it
    can name before it starts (add an event, write a test, run the slow
    lane) lives in `.claude/skills/<name>/SKILL.md`: the steps in the
    order the agent acts, each citing the rule that binds it by file and
    number. Its `description` says what the skill does and when to load
    it, because the description is all an agent sees before it loads the
    skill. A rule file says what must hold and a manual what a change in
    its module must not break; steps that stay inside one module stay in
    that module's manual, and the skill names the section. A lesson
    learned while following a skill is an edit to that skill in the same
    change. A skill copies no rule in full and no value (rule 8). No doc lists the skills: the
    harness shows an agent each one's description, and a second list
    would only drift from it. `.agents/skills` is a link to the same
    folder, for a harness that reads skills there. For the paths in
    `.agents/scripts/skill-paths.mjs`, a hook names the skill to an agent
    that edits one. `src/skills.repo.test.ts` holds the shape.
12. **What a later session must know goes in the repository, never in
    one machine's memory.** The harness's own memory stays on the machine
    that wrote it and reaches no sub-agent, so `.claude/settings.json`
    turns it off. A fact worth keeping goes in the strongest place that
    can hold it (rule 10): a check, a `why:` comment, the module's manual,
    the skill of the task it belongs to, a rule file; something that
    waits is a labelled issue. What none of those holds is a note,
    `.agents/memory/<name>.md`: one dated fact, how it was established,
    and what would show it no longer holds. A note names no person,
    customer, competitor, credential or machine: this repository is
    public. A session starts with one line per note that has no `paths`;
    a note with `paths` is sent to an agent that edits a matching file.
    A note is a holding place: the weekly `garden-notes` routine moves
    one into a stronger place when one can hold it, and deletes one that
    is false. The `remember` skill holds the steps, and
    `node .agents/scripts/notes.mjs --check` the shape
    (`src/memory.repo.test.ts`).
13. **An end-user doc says what a user needs to use the tool, and no
    more.** A page under `website/src/content/docs/` says what to run,
    what to set, what comes back that a user reads or acts on, and what to
    do when it fails. It leaves out how the tool works inside (which
    process answers, what it stores, the order of its steps), why it was
    built that way, and a catalogue of every answer, message or exit code
    each case of a command can produce. An entry added to or changed in
    the errors reference
    (`website/src/content/docs/docs/reference/errors.mdx`) names a code a
    user acts on. A surface change edits the sentence a user reads; it
    does not add a row per case. The mechanics and the reasons belong in
    the manual, the flow doc or the ADR (rule 7).
