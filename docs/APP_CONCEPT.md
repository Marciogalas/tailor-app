# Product notes

## Why this app

In Saudi Arabia, many people (especially for thobes, abayas, and formal
wear) have garments custom-tailored rather than bought off-the-rack, and
re-visit a tailor roughly **6 times a year** (seasonal wear, Eid, weddings,
work formalwear, etc.). Each visit currently tends to mean re-measuring by
hand. A digital measurement profile that a customer owns and can hand to
any participating tailor removes that friction and creates a reason to
open the app repeatedly (which also makes reminders/notifications and a
tailor marketplace viable later).

## Core features (this scaffold covers #1-2 as UI-only stubs)

1. **Customer measurement profile** — chest, waist, shoulder, sleeve
   length, thobe/abaya length, neck, etc. Fields should be configurable
   since men's thobes and women's abayas need different measurement sets.
2. **Measurement history** — every time measurements are updated, keep the
   old version. Useful to see body changes over time and required before
   camera-based auto-measurement can meaningfully show "predicted vs. last
   manual measurement" comparisons.
3. **Camera-based auto-measurement (research milestone, not yet built)** —
   this is the hardest part of the product. Two realistic paths:
   - **Third-party API/SDK** (e.g. a body-measurement-from-photo vendor).
     Fastest to ship, but adds a paid dependency and less control over
     accuracy for local garment types (thobe length, etc.).
   - **Custom pose-estimation model** (e.g. on-device with MediaPipe Pose
     or a cloud CV model), converting detected body landmarks + a
     reference object (like a credit card or A4 sheet) into real-world
     measurements. More engineering effort, more control, no per-call
     vendor cost.
   Recommendation: ship manual measurement entry first (this scaffold),
   validate people actually use the app repeatedly, then invest in camera
   measurement once there's a working audience.
4. **Order/booking flow** (future) — customer sends saved measurements +
   fabric/style choice to a tailor and tracks order status.

## Market-specific considerations

- **Arabic + RTL layout** should be planned early — React Native supports
  RTL, but retrofitting it after a lot of UI is built is more painful than
  designing for it from the start.
- **Measurement units**: default to cm, but confirm with actual tailors in
  the target market which unit/system they use in practice.
- **Privacy**: body measurement data is sensitive — plan on-device storage
  or an encrypted backend from the start rather than bolting it on later.
