## Memory

The developer keeps notes that last across sessions in a git repository. Use the `memory` command; do not edit the
repository by hand.

- Before you start a task, run `memory search <words>` with a few words about the repository, tool or topic at hand,
  and read what looks relevant with `memory show <file>`.
- When you learn something a later session would need and could not cheaply find again (a repository's quirk, a
  command that works, a decision the developer made, a preference they stated), save it:
  `memory add --title "<short title>" --tags <tag,tag> "<the note, a few sentences>"`.
- One fact per memory. Do not save task progress, secrets, or anything the code or its docs already say.
- If a memory is wrong, remove it with `memory rm <file>` and add the corrected one.
