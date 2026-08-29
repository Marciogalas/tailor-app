/**
 * Optional 3D model for the turn demo.
 *
 * Metro resolves require() at bundle time, so a require() pointing at a file
 * that doesn't exist is a BUILD failure, not a runtime one that a try/catch
 * could absorb. That's why this indirection exists: the model is opt-in, and
 * until the file is present TurnDemo3D falls back to a procedural figure built
 * from primitives, which needs no asset at all.
 *
 * To use a real model:
 *   1. Download "Mini Characters 1" (CC0) from https://kenney.nl/assets/mini-characters-1
 *   2. Take any single character .glb from the pack.
 *   3. Save it as assets/models/person.glb
 *   4. Replace the null below with the require() on the next line.
 *
 * CC0 means public domain — no attribution required and no licensing ambiguity
 * for a commercial app, which is why Kenney is the right source here.
 */
export const PERSON_MODEL: number | null = null;
// export const PERSON_MODEL = require("../../assets/models/person.glb");
