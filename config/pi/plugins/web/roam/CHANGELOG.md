## [Unreleased]

### Changed

- **Breaking:** the search tool's `numResults` parameter is now `limit`, with no alias (Pi's `web_search` too).
- A cancelled call fails with `Operation aborted`, and the fetch errors put parameter names in backticks.
- Paging hints read `Use offset=N to continue.` and `Fetch again from offset=0.`, as Pi's `read` does.

## [0.1.0]

### Added

- First version.
