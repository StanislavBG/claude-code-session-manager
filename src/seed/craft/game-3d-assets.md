# Craft: 3D assets for real-time games

What makes a 3D asset ready to drop into a game engine without hand fixes. The project's own
CLAUDE.md names the asset sources, the export pipeline, the clip-name contract and the engine.

## Sources of truth

- Every asset is built from committed source scripts. An exported file (.glb and the like) is
  output: never edit it by hand.
- A .blend is a source only when the project says so. Do not mix two toolchains in one asset
  unless the work is the port itself.
- If the project pins tool versions or keeps spec snapshots, read them first and write to that
  version, not to what you remember. If a tool is missing, report it; do not install around it.

## Repeatable changes

- Re-running a script rebuilds the same asset; it never adds to it.
- An interactive tool session is scratch space. Anything worth keeping goes back into the
  committed script and is rebuilt through the project's own build command.

## Names are contracts

- The engine looks up parts, bones, joints, materials, shapes and clips by name. Never rename
  or delete one unless the task says so; new names follow the existing scheme.

## Inspect before you change

- Read the current asset's structure and numbers before you write to it. Never assume a value
  you can read.

## Geometry and budgets

- Watertight, no non-manifold edges, no floating shells, no paper-thin walls, no parts that
  cut through each other.
- Stay within the triangle and material budget the task or the project states. Report the
  counts before and after.
- Work in meters. Keep one up-axis in the source and let the exporter convert to the engine's.

## Animation

- 30 fps unless the project says otherwise.
- Loops are seamless: the last frame equals the first and the tangents match.
- Locomotion cycles stay in place unless root motion is asked for. Every cycle in a set shares
  one phase convention, so the engine can blend them.
- Key clear poses first, then polish spacing, overlap and follow-through.
- For every locomotion cycle, report its natural speed: stride length ÷ cycle duration, in
  game units. Feet must not slide at that speed.
- Deformation holds at extreme poses: no collapsed joints, no candy-wrapper twists, no parts
  that collide on the way there.

## Checks

1. Run the toolchain's strict checks and lint, and the project's asset contract tests. A
   non-zero exit is a failure.
2. Render and look. Make a contact sheet from several angles for each new or changed asset, and
   a strip of frames for each new or changed clip. Open every image and criticize it:
   silhouette, proportions, arcs, contacts, intersections.
3. Measure what can be measured: triangle and material counts, loop-seam difference, natural
   speed.
4. Export, then confirm in the engine through its command line: import, tests, a few rendered
   frames.

Never claim a visual quality you did not look at. Say what a human artist should still check.
