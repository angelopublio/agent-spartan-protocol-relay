# Changelog

## [0.7.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.6.0...v0.7.0) (2026-12-25)


### Features

* support Antigravity CLI as producer and reviewer ([9ed5cd1](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/9ed5cd196f070fe97b17c131f69b9e9e50b2d429))
* support Antigravity CLI as producer and reviewer ([3715ae8](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/3715ae86e28847c26b6f5a55929297077b4a3e42))

## [0.6.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.5.0...v0.6.0) (2026-12-24)


### Features

* name agent sessions by role and leave the cockpit alone ([301d435](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/301d435bb0bfff8b9acca7344d3bf5c63be2f64d))

## [0.5.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.4.0...v0.5.0) (2026-12-23)


### Features

* set the review limit in AGENTS.md ([53788a2](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/53788a2c9fe1e16ecd30e4f28ceb3da42a0979d2))

## [0.4.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.3.0...v0.4.0) (2026-12-23)


### Features

* say in AGENTS.md where the tasks are and what the cockpit may commit ([b4ea8f3](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/b4ea8f3e70540542e000f84fe5c38a558ad6bd89))

## [0.3.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.2.0...v0.3.0) (2026-12-23)


### Features

* support Grok as reviewer with separate folders ([b13e377](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/b13e377f6c231d980d39a28a78e09ec7e412f761))


### Bug Fixes

* **hosts:** start Grok reviewers with a read-only sandbox ([042ae9f](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/042ae9fc6f79d32935602df3a6eaced823c09d64))

## [0.2.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.4...v0.2.0) (2026-12-23)


### Features

* **doctor:** show which folders a bound host does not trust yet ([76d7dbd](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/76d7dbdbebae8f1c77f2187164afe0dcd5ac7a07))
* keep tasks in a separate operational root ([ce8bcc5](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/ce8bcc5353fe903cca8a415c16953c245797652b))


### Bug Fixes

* **relay:** refuse to type a round into a host's open dialog ([4708680](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/47086802ced35e894a863fb63cbc5e09847c9781))
* **relay:** wait for a question a host asks while it opens ([7b8dd98](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/7b8dd98a2f48351ec7b10241edb7f7c0d077b822))

## [0.1.4](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.3...v0.1.4) (2026-11-28)


### Bug Fixes

* **relay:** announce an operator stop instead of dying in silence ([5ad38d4](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/5ad38d4800aabf5a6fc1c2e2d0ae26dc63d17faf))

## [0.1.3](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.2...v0.1.3) (2026-11-28)


### Bug Fixes

* scope agent names to the repository so two checkouts never collide ([27c8999](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/27c899977cc8840b871c8a0616cf6850386dc85a))

## [0.1.2](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.1...v0.1.2) (2026-11-27)


### Bug Fixes

* reject an unusable skill and keep a BLOCKED review out of the budget ([dea9c98](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/dea9c9894e3ac97d2d282f03aa76a9dbef6693c6))

## [0.1.1](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.0...v0.1.1) (2026-11-27)


### Bug Fixes

* close the relay's producer pane when the task completes ([de95932](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/de95932f524ae2f490ef900ce8b463cba4511029))
* derive the review budget and arbitration from the captures on disk ([0f7c939](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/0f7c93917ad6a0581e2c01cc9299700f4487f4bb))
* press Enter when any unsent prompt text sits in Cursor's input box ([#6](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/6)) ([d59f8b4](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/d59f8b4bf0ae1a418a03fc816b5109710dd52399))
* press the dropped Enter throughout the stall grace period ([c8c75e2](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/c8c75e240d628f0acb74dc20df1f970edcc6d3e2))
* refuse a review capture that lost the round's response ([#10](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/10)) ([ae40e5d](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/ae40e5d53dc1088b19d124efc46a5b27542cb4fb))
* reuse a free agent pane instead of splitting one per round ([c76fc11](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/c76fc11d4322473902cb9a5f1e986a9b9867b9b7))

## [0.1.0](https://github.com/angelopublio/agent-spartan-protocol-relay/compare/v0.1.0...v0.1.0) (2026-11-26)


### Features

* relay and cockpit for the Agent Spartan Protocol in herdr ([b449ec7](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/b449ec76957484e95c5119dbf89cd53017f84f57))
* spartan-relay workspace opens or recreates a repository's herdr workspace ([#1](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/1)) ([1f74656](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/1f74656b1c0290481a6dd6ef6568ecb62fc4cc4a))


### Bug Fixes

* accept only the protocol's canonical handoff identifiers ([#3](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/3)) ([a9d7cf1](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/a9d7cf10ee30e62390466fff513a5e2025667e7c))
* explain a handoff identifier outside the HX-NNN format ([#2](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/2)) ([ffa3ebf](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/ffa3ebf374afe76d4ba524e5b10334411f592805))
* press Enter once when a prompt sits unsent in the agent's input box ([#5](https://github.com/angelopublio/agent-spartan-protocol-relay/issues/5)) ([dc5f6fa](https://github.com/angelopublio/agent-spartan-protocol-relay/commit/dc5f6fa686a63e0121b17514c9d3b8622859bc17))
