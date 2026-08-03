# cealshell.toml (point at a .rbxm without a release)

By default the proxy installs the `.rbxm`/`.rbxmx` asset attached to a repo's latest
release. Creators who don't want to cut releases can instead commit a
`cealshell.toml` to the repo's default branch. When present it takes precedence
over releases — the proxy reads it and serves the `.rbxm` it points to.

```toml
[package]
version = "1.2.0"               # required
rbxm = "dist/Marble.rbxm"       # required: repo-relative path, or an absolute URL
name = "marble"                 # optional (defaults to the repo name)
description = "A bouncing marble"   # optional
release_notes = "..."           # optional, shown as the install notes
```

Notes:
- The manifest is read from the default branch (`HEAD`), so a manifest install
  always tracks the committed file. Bumping `version` re-labels the same rolling
  source — unlike release assets, the file is not pinned/immutable.
- Keys may also be written at the document root, without the `[package]` header.
- Works for every source provider (GitHub, Codeberg). For GitHub the `.rbxm` is
  served from `raw.githubusercontent.com`; for Codeberg from the Forgejo raw API.
