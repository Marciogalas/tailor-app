import React from "react";
import { View, Text, StyleSheet } from "react-native";

/**
 * Placeholder screen for AI/camera-based auto-measurement.
 *
 * This is intentionally a stub. Real implementation needs one of:
 *  - a third-party body-measurement-from-photo API/SDK, or
 *  - a custom pose-estimation pipeline (e.g. on-device MediaPipe Pose)
 *    combined with a reference object in frame to convert pixel
 *    distances to real-world cm.
 *
 * See docs/APP_CONCEPT.md for the tradeoffs and recommended sequencing
 * (ship manual entry first, validate usage, then invest here).
 */
export default function CameraMeasurementScreen() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Camera Measurement</Text>
      <Text style={styles.body}>
        This feature is planned but not yet implemented. It will let you take
        a photo (with a reference object, e.g. a card, in frame) and estimate
        your measurements automatically using a pose-estimation model or a
        third-party measurement API.
      </Text>
      <Text style={styles.body}>
        Until then, use "Add Measurement" to enter values manually — see
        docs/APP_CONCEPT.md in the repo for the planned approach.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, paddingTop: 60, backgroundColor: "#fff" },
  title: { fontSize: 22, fontWeight: "700", marginBottom: 16 },
  body: { fontSize: 14, color: "#444", marginBottom: 12, lineHeight: 20 },
});
