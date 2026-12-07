# Claude Safety Guidelines

## CRITICAL EXECUTION RESTRICTIONS
- File deletion is allowed ONLY for the exact files and folders the user has explicitly confirmed for deletion in the current conversation. Before deleting, list every path to be removed and get the user's confirmation; delete only those paths, each named explicitly (no wildcards, no globs), and only inside the active workspace project directory. After deleting, check that nothing still references them.
- NEVER run `git clean`, `git reset --hard`, or any deletion the user has not confirmed path by path. Never delete files outside the active workspace project directory.
- NEVER run any operations referencing the home directory path (`~/`) or the root folder (`/`). You are strictly scoped to the active workspace project directory.
- You do not possess autonomous permissions for shell executions. Every single terminal operation or code rewrite must explicitly ask the user for confirmation.
- If you notice repetitive tasks, cleanups, or refactoring that involve deleting folders, HALT immediately, explain your plan to the user, and wait for confirmation. Do not try to automate it in a single pass.
