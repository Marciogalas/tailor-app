# Tailor App (Saudi Arabia)

A mobile app for Saudi Arabia customers to save body measurements, track how
they change over time, get AI-assisted camera measurements, and hand a
digital profile straight to their tailor instead of re-measuring by hand
every visit. Built for a market where customers typically get garments
tailored roughly **6 times a year**, so keeping measurement history current
and easy to re-share is the core value.

## Stack

- **React Native + Expo** (TypeScript) — one codebase for iOS and Android,
  fast to iterate on with two collaborators, no native build toolchain
  required to get started.
- **React Navigation** — screen navigation.
- Camera-based measurement starts as a **stubbed screen** (see
  `docs/APP_CONCEPT.md`) — real body-measurement-from-photo requires either
  a specialized computer vision model/SDK or a third-party API; this is
  flagged as a separate milestone, not part of the initial scaffold.

## Getting started

```bash
npm install -g expo-cli   # if you don't have it
cd tailor-app
npm install
npx expo start
```

Scan the QR code with the Expo Go app (iOS/Android) to run it on your phone,
or press `i` / `a` in the terminal for a simulator.

## Project structure

```
tailor-app/
  App.tsx                        # entry point, sets up navigation
  src/
    navigation/AppNavigator.tsx  # screen routes
    screens/                     # one file per screen
    types/measurement.ts         # shared TypeScript types
    data/mockData.ts             # placeholder data until backend exists
  docs/
    APP_CONCEPT.md               # product notes / roadmap
    GITHUB_COLLAB.md             # how we work together on this repo
```

## Roadmap (high level)

1. Local-only prototype: create a customer profile, manually enter
   measurements, see history (this scaffold).
2. Backend + auth (e.g. Supabase or Firebase) so measurement profiles sync
   across devices and can be shared with a tailor shop.
3. Order/appointment flow: customer submits a tailoring request using saved
   measurements.
4. Camera-assisted measurement (research phase — see `docs/APP_CONCEPT.md`).
5. Arabic language + RTL layout support (recommended before wide release
   given the target market).

See `docs/GITHUB_COLLAB.md` for how to set this repo up with your friend.
