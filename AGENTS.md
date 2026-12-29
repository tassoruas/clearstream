# ClearStream Workspace Rules

## Release, Versioning & Git Workflow

Follow strict Semantic Versioning on every completed change:

- **Minor bump (`X.Y.0`)** whenever adding new features.
- **Patch bump (`X.Y.Z`)** whenever fixing bugs or tuning existing behavior.

Before finishing any feature or fix:

1. **Sync the version string** across all files:
   - `manifest.json` (`version`)
   - `package.json` (`version`)
   - `package-lock.json` (root + `packages[""]` `version`)
   - `popup.html` (footer `vX.Y.Z`)
   - `README.md` (`dist/clearstream-X.Y.Z.zip` reference)
2. **Update `CHANGELOG.md`** (Keep a Changelog format) with a dated entry under `[X.Y.Z]`.
3. **Run the full test suite** (`npm test`) and confirm all suites pass.
4. **Rebuild the Chrome Web Store zip** (`npm run package`) and remove any superseded `dist/clearstream-*.zip`.
5. **Commit and tag locally:** stage all tracked/new project files, create a concise release commit on `main`, and add an annotated git tag `vX.Y.Z`. Do not push to `origin` unless explicitly requested.

## Extension Guardrails

- **Zero new permissions:** Keep `manifest.json` permissions strictly `["tabCapture", "offscreen", "storage", "activeTab"]`. Never add `tabs`, `scripting`, or host permissions without explicit user approval (adding permissions triggers Chrome Web Store re-review and disables existing installs until users re-accept).
- **Popup height ceiling:** All popup views (`popup-off`, `popup-live`, and in-popup `advancedView`) must remain `<= 600px` tall (enforced by `tests/e2e.mjs`).
- **Release package hygiene:** Keep `scripts/package.mjs`'s `INCLUDE` list limited to shippable runtime files (no tests, scratch artifacts, or dev tooling inside the zip).
