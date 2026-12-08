# Development rules

- Keep each task within one feature branch based on the latest main; never push directly to main.
- Make small, scoped patches; no placeholder modules, unrelated changes or temporary branches/files to trigger CI.
- Read repository rules and scripts before editing. Run lint, typecheck, tests and build before submission when available; document unavailable checks honestly.
- Compare main...branch before opening a PR. Include Summary, Validation and Scope in the description.
- Review PR state, exact head SHA, changed files, CI and scope before merging. Merge only after successful CI using expected head SHA; verify merged state, merge commit and timestamp afterward.
- Stop and disclose unexpected changes, lost commits, wrong branches or CI failures before attempting recovery.
- Never commit private business code, SDK binaries without redistribution permission, credentials, signing keys or generated APKs.
- Do not implement later phases in P0. No direct dependency on third-party packaging plugins.
