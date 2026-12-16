# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.12.0]

### Changed

- feat: read the iOS tree with the idb companion's guest reader ([#74](https://github.com/MetaMask/device-mcp/pull/74))
- ci: migrate npm publishing to v8 ([#73](https://github.com/MetaMask/device-mcp/pull/73))

### Fixed

- fix: only dismiss an alert that is on screen ([#72](https://github.com/MetaMask/device-mcp/pull/72))
- fix: quote Android input text for the device shell ([#71](https://github.com/MetaMask/device-mcp/pull/71))
- fix: mask typed text in child-process errors ([#70](https://github.com/MetaMask/device-mcp/pull/70))

## [0.11.0]

### Added

- feat: warn when an iOS snapshot falls back from axbridge ([#67](https://github.com/MetaMask/device-mcp/pull/67))

### Fixed

- fix: match element identifiers exactly ([#68](https://github.com/MetaMask/device-mcp/pull/68))

## [0.10.0]

### Fixed

- fix: allow typing empty text on iOS ([#65](https://github.com/MetaMask/device-mcp/pull/65))

## [0.9.0]

### Added

- feat: HermesClient, a persistent Hermes CDP connection ([#54](https://github.com/MetaMask/device-mcp/pull/54))
- feat: report truncated iOS accessibility trees as snapshot warnings ([#59](https://github.com/MetaMask/device-mcp/pull/59))

### Fixed

- fix: refuse Android taps on a covered target (TARGET_OBSCURED) ([#61](https://github.com/MetaMask/device-mcp/pull/61))
- fix: adb empty typeText clears the field; verify dismissKeyboard ([#60](https://github.com/MetaMask/device-mcp/pull/60))

## [0.8.0]

### Fixed

- fix: accept a tap that hits the target's own container ([#55](https://github.com/MetaMask/device-mcp/pull/55))
- fix: exact element match first; add elements idb axbridge drops on iOS 18+ ([#52](https://github.com/MetaMask/device-mcp/pull/52))
- fix: hit-test iOS taps; refuse off-screen Android taps ([#51](https://github.com/MetaMask/device-mcp/pull/51))
- fix: scrollToElement succeeds only when the element is in the viewport ([#50](https://github.com/MetaMask/device-mcp/pull/50))
- fix: iOS key presses, back and text clearing ([#48](https://github.com/MetaMask/device-mcp/pull/48))
- fix: one snapshot per tap; cache idb describe per connection ([#47](https://github.com/MetaMask/device-mcp/pull/47))
- fix: pin Node.js to 24.22.1 in .nvmrc ([#53](https://github.com/MetaMask/device-mcp/pull/53))
- fix: fix critical/high vulnerabilities and upgrade npm publish to v7 ([#46](https://github.com/MetaMask/device-mcp/pull/46))

## [0.7.0]

### Added

- feat: add android clipboard helper ([#42](https://github.com/MetaMask/device-mcp/pull/42))
- feat: add session-scoped IDB companion teardown ([#43](https://github.com/MetaMask/device-mcp/pull/43))

### Changed

- fix: correct IDB recovery error reporting and resend safety ([#44](https://github.com/MetaMask/device-mcp/pull/44))

## [0.6.0]

### Added

- feat: faster, correct Android snapshots on busy screens ([#39](https://github.com/MetaMask/device-mcp/pull/39))
- feat: read idb describe-all nested format ([#38](https://github.com/MetaMask/device-mcp/pull/38))

## [0.5.0]

### Fixed

- fix: send Origin header for Hermes CDP connections ([#35](https://github.com/MetaMask/device-mcp/pull/35))

## [0.4.2]

### Added

- feat: add android webview cdp ([#31](https://github.com/MetaMask/device-mcp/pull/31))

## [0.4.1]

### Fixed

- fix: emit valid signerSha256 in helper manifest across apksigner vers… ([#29](https://github.com/MetaMask/device-mcp/pull/29))

## [0.4.0]

### Fixed

- fix: make idb gestures scroll and report correct device geometry ([#27](https://github.com/MetaMask/device-mcp/pull/27))
- fix: make simulator element extraction work across iOS 17-26 ([#25](https://github.com/MetaMask/device-mcp/pull/25))
- fix: code scanner error for java files ([#26](https://github.com/MetaMask/device-mcp/pull/26))
- fix: UI automator staleness issue ([#23](https://github.com/MetaMask/device-mcp/pull/23))

## [0.3.3]

### Changed

- feat: add public `kind` discriminator to DeviceBackend ([#21](https://github.com/MetaMask/device-mcp/pull/21))

## [0.3.2]

### Changed

- fix: enable simulator accessibility bridge for idb snapshots ([#19](https://github.com/MetaMask/device-mcp/pull/19))

## [0.3.1]

### Changed

- Export generateLocators/formatLocators ([#17](https://github.com/MetaMask/device-mcp/pull/17))

## [0.3.0]

### Added

- Add Hermes CDP tools (`hermes_cdp`, `hermes_targets`) for inspecting the React Native Hermes JS runtime via Metro ([#14](https://github.com/MetaMask/device-mcp/pull/14))

### Changed

- Make screenshot base64 encoding optional — `DeviceBackend.screenshot(outputPath, { encode })` accepts `{ encode: false }` to return only the file `path` and skip base64 encoding. `ScreenshotResult.data` is now optional; the default (`encode: true`) preserves existing behavior ([#15](https://github.com/MetaMask/device-mcp/pull/15))
- The Appium backend now saves the screenshot to `outputPath` when one is provided (previously the argument was ignored) ([#15](https://github.com/MetaMask/device-mcp/pull/15))

### Fixed

- Fix `device_screenshot` failing on macOS — the captured PNG is now read in-process via `fs.readFile(path, 'base64')` instead of shelling out to the `base64` CLI, which is not portable (BSD `base64` on macOS rejects the GNU positional-file syntax that was used previously) ([#15](https://github.com/MetaMask/device-mcp/pull/15))

### Security

- Harden screenshot and screen-recording file writes across the ADB, IDB, and Appium backends — default captures now use a private per-process temporary directory (`0700`) with unpredictable names instead of the predictable `/tmp/device-mcp-*-<timestamp>` paths, files are written owner-only (`0600`), and a symlink at the destination is never followed. Caller-supplied output paths can be confined to a single directory via the new `DEVICE_MCP_OUTPUT_DIR` environment variable

## [0.2.0]

### Added

- Add get element text and mapping to all backends ([#9](https://github.com/MetaMask/device-mcp/pull/9))
- Add device selection tools ([#7](https://github.com/MetaMask/device-mcp/pull/7))

## [0.1.0]

### Added

- Initial release of `@metamask/device-mcp`
- MCP server with stdio transport and lazy backend initialization
- Three backends: iOS (IDB), Android (ADB), Appium/BrowserStack (W3C WebDriver)
- `.device-session` file for attaching to existing Appium sessions or creating new ones
- 16 MCP tools: `device_snapshot`, `device_screenshot`, `device_info`, `device_tap_element`, `device_tap_coordinates`, `device_type`, `device_swipe`, `device_long_press`, `device_wait_for`, `device_app_state`, `device_open_app`, `device_close_app`, `device_press_button`, `device_dismiss_keyboard`, `device_dismiss_alert`, `device_logs`

[Unreleased]: https://github.com/MetaMask/device-mcp/compare/v0.12.0...HEAD
[0.12.0]: https://github.com/MetaMask/device-mcp/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/MetaMask/device-mcp/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/MetaMask/device-mcp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/MetaMask/device-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/MetaMask/device-mcp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/MetaMask/device-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/MetaMask/device-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/MetaMask/device-mcp/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/MetaMask/device-mcp/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/MetaMask/device-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/MetaMask/device-mcp/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/MetaMask/device-mcp/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/MetaMask/device-mcp/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/MetaMask/device-mcp/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/MetaMask/device-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/MetaMask/device-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MetaMask/device-mcp/releases/tag/v0.1.0
