/**
 * Prompts library — e2e coverage for PRD 32.
 *
 * Removed: all four tests (tab mount, seed categories, Use prompt → TweakModal,
 * Edit root template) — the Prompts tab no longer exists: there is no 'prompts'
 * NavKey in src/renderer/lib/navKey.ts and no Prompts library surface in
 * src/renderer. Its os.homedir() override fixture went with them; any future
 * prompts spec must seed under createSandbox().home and launchApp({ sandbox }).
 */
export {}
