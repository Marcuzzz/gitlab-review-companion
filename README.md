# GitLab Review Companion

A small VS Code extension next to GitLab Workflow (`gitlab.gitlab-workflow`), for reviewing merge requests:

- **Images in Markdown previews** of MR files (`gl-review:` documents). VS Code's preview can't load their relative images (401); this extension inlines them, read from GitLab through GitLab Workflow, else `git show`, else the working tree. Command **GitLab Review: Reload Images in Markdown Preview** clears its cache.
- **GitLab Review: Open Text Editor and Preview (2 windows)**: the file in a text editor with its preview beside it (editor title bar button on Markdown files, also in diff tabs).
- **Filter Tree** (funnel in the GitLab sidebar views): filters the tree in place with VS Code's tree find in filter mode; it matches the rows the tree has loaded (expanded folders), by name.
- **GitLab Review: Filter Merge Request Files**: type to filter the MR's changed files; picking one opens its diff. Button in the editor title of an MR file and in the GitLab sidebar views. Patterns too: `*.md`, `*.md,*.png`, `*.{png,json}`, `docs/**/*.png`, `*.md !research` (`!` leaves out), `*.md Administration` (words must occur in the path). Needs the MR's commits locally (`git fetch`).

Build and install: `python3 package.py && code --install-extension gitlab-review-companion-<version>.vsix`.

Updates: the extension checks the [GitHub releases](https://github.com/Marcuzzz/gitlab-review-companion/releases) shortly after startup and every 6 hours, installs a newer `.vsix` and offers to reload the window. Turn off `glReviewCompanion.autoUpdate` to be asked first; **GitLab Review: Check for Updates** checks right away. (VS Code's own Auto Update checkbox only works for Marketplace extensions.) Diagnostics: Output panel, "GitLab Review Companion".
