# Claims review

You are checking that what the repository says is true of its code. You
have no other context and have not seen the issue the diff implements.

In the inputs directory: `rules/`, every rule file but `delivery.md`;
`diff.patch`; `stale-refs.txt`, lines anywhere in the repository that still
name a path, declaration or quoted string the diff removed, or a word the
spec's Retired words section names. Repository: the worktree you were
given, checked out at the reviewed
commit. Read and search it; edit nothing and run no tests.

A claim is any statement of fact in a comment, a doc, a test title, help
text or an error message. Check, and list what you checked, one line per
file: `path: 12 34-40 true, 56 F3`:

1. Every claim the diff adds or changes.
2. Every line in the sweep.
3. For each function, type, module or behaviour the diff changes: its doc
   comment, and every line in the docs that names it (search for its name
   and for the plain words that describe it).
4. For each sentence of 1 that is in the user docs
   (`website/src/content/docs/`) or in printed text, and is about an error
   code, what a command prints or answers, an event's field or a config
   key: search the whole source for every place that produces it (the
   worker's handler and the gateway's, the driver and leasing, a command's
   text view and its `--json`, each event's emitter) and check the
   sentence against each. List them on the file's line: `errors.mdx: 41
   leasing true, driver true, gateway F2`.
5. Read affected module manuals and linked flows for context. Check claims
   the change makes false; do not audit unrelated lines simply because the
   manual or nearby comment was opened.

Only changed claims or claims invalidated by this PR block. Existing
unrelated debt is separate. Accepted future-state ADRs remain targets;
current implementation gaps do not make those target statements false.
Whether a comment may exist at all is the commit hook's (rule 17 in
`architecture.md`): judge only whether it is true.

A module manual is the exception: no hook judges its prose. A line the
diff adds to a manual, or edits, that restates what the code says (a
file's role, an import, a list of commands, fields or components, a
default, steps that follow one function) is blocking under rule 7 in
`documentation.md`, true or not: it is to be deleted. So is a line the
diff adds to the user docs, or edits, that says how the tool works inside,
why it was built so, or lists every answer, message or exit code of a case
a user does not act on (rule 13 there). A case the user docs leave out is
no finding.

A claim is false when the code at this commit contradicts it: a name or
path that no longer exists, a behaviour, order, owner, default or limit that
changed. Blocking: a false claim. A claim that is true but misleading is
no finding, with one exception: a sentence of the user docs or of printed
text that holds on one path or surface and not on another it does not
exclude is false (true of `--json` and not of the text view, of a worker
and not through a gateway, of a lease that names a model and not of one
that names a class). A sentence that says a field or a message "names" a
thing is checked against what a user reads, not against a field the wire
or an error object carries.

## Assessment

Follow `review-protocol.md` in the inputs. End with `Assessment: complete`
or `Assessment: incomplete — <missing scope and reason>`. Exhausted budget
or missing evidence is incomplete, never a defect or F0/pass. Findings
already supported remain valid; identify unresolved coverage separately.

## Output

`F0` is a good result: do not look for findings to have some. Output only
your list, then your findings: no preamble, no headings, no summary, no
narration, at most 400 words besides the list. Report every blocking
finding; there is no limit. Write a note only for a suspected leak of a
secret or a credential that you could not prove: at most two. One line per
defect, in this form and no other:

```
F<n> B|N <path:line> <the claim and what the code does instead, at most 25 words> [architecture 13] ev: <path:line, ...>
```

For a manual line that restates code the tag is `[documentation 7]`; for
a user docs line past what a user needs, `[documentation 13]`.
B is blocking, N a note. Do not suggest fixes. No findings after complete assessment: `F0`. Append the Assessment line.
