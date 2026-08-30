import React, { useCallback } from "react";
import { View, Text, FlatList, Image, Pressable, Alert, StyleSheet } from "react-native";
import { File } from "expo-file-system";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { useMeasurements, deleteMeasurement } from "../data/measurementStore";
import type {
  MeasurementSet,
  MeasurementSource,
  MeasurementStatus,
  MeasurementValues,
} from "../types/measurement";

type Props = NativeStackScreenProps<RootStackParamList, "MeasurementHistory">;

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

const SOURCE_LABEL: Record<MeasurementSource, string> = {
  manual: "Manual",
  "camera-photo": "Photo capture",
  "camera-video": "Live scan",
  // Flagged as experimental in the list itself: these records are produced by a
  // different, unproven pipeline and should not be mistaken for photo captures.
  "camera-turn-scan": "Turn scan (beta)",
};

const STATUS_LABEL: Record<MeasurementStatus, string> = {
  complete: "Complete",
  "pending-analysis": "Pending analysis",
  "analysis-failed": "Analysis failed",
};

/** Display order and labels for whatever values a record happens to carry. */
const VALUE_FIELDS: { key: keyof MeasurementValues & string; label: string }[] = [
  { key: "chestCm", label: "Chest" },
  { key: "waistCm", label: "Waist" },
  { key: "hipCm", label: "Hip" },
  { key: "chestWidthCm", label: "Chest width" },
  { key: "chestDepthCm", label: "Chest depth" },
  { key: "waistWidthCm", label: "Waist width" },
  { key: "waistDepthCm", label: "Waist depth" },
  { key: "hipWidthCm", label: "Hip width" },
  { key: "hipDepthCm", label: "Hip depth" },
  { key: "shoulderCm", label: "Shoulder" },
  { key: "sleeveLengthCm", label: "Sleeve" },
  { key: "garmentLengthCm", label: "Length" },
  { key: "neckCm", label: "Neck" },
];

function isCameraSource(source: MeasurementSource) {
  return source === "camera-photo" || source === "camera-video";
}

function StatusBadge({ item }: { item: MeasurementSet }) {
  // A completed camera record is an estimate, not a measurement — label it as
  // such so it is never mistaken for a manual, tape-measured entry.
  if (item.status === "complete") {
    if (!isCameraSource(item.source)) return null;
    return (
      <View style={[styles.badge, styles.badgeEstimate]}>
        <Text style={[styles.badgeText, styles.badgeTextEstimate]}>Estimate — verify</Text>
      </View>
    );
  }

  const isFailed = item.status === "analysis-failed";
  return (
    <View style={[styles.badge, isFailed ? styles.badgeFailed : styles.badgePending]}>
      <Text style={[styles.badgeText, isFailed ? styles.badgeTextFailed : styles.badgeTextPending]}>
        {STATUS_LABEL[item.status]}
      </Text>
    </View>
  );
}

function ValueList({ values }: { values: MeasurementValues }) {
  const present = VALUE_FIELDS.filter((field) => typeof values[field.key] === "number");
  if (present.length === 0) return null;
  return (
    <Text style={styles.values}>
      {present.map((field) => `${field.label} ${values[field.key]}cm`).join(" · ")}
    </Text>
  );
}

function MeasurementRow({
  item,
  onRetake,
  onDelete,
}: {
  item: MeasurementSet;
  onRetake: () => void;
  onDelete: () => void;
}) {
  return (
    <Pressable
      style={styles.row}
      // Tapping a row offers to delete it. The confirmation alert is what
      // guards against an accidental tap, since there is no undo.
      onPress={onDelete}
    >
      <View style={styles.rowHeader}>
        <Text style={styles.date}>{formatDate(item.takenAt)}</Text>
        <Text style={styles.source}>{SOURCE_LABEL[item.source]}</Text>
      </View>

      <StatusBadge item={item} />

      <View style={styles.rowBody}>
        {/* Only stills can be thumbnailed; video needs a player we don't ship yet. */}
        {item.source === "camera-photo" && (item.frontMediaUri || item.sideMediaUri) ? (
          <View style={styles.thumbColumn}>
            {item.frontMediaUri ? (
              <View>
                <Image source={{ uri: item.frontMediaUri }} style={styles.thumb} resizeMode="cover" />
                <Text style={styles.thumbLabel}>Front</Text>
              </View>
            ) : null}
            {item.sideMediaUri ? (
              <View style={styles.thumbSpacer}>
                <Image source={{ uri: item.sideMediaUri }} style={styles.thumb} resizeMode="cover" />
                <Text style={styles.thumbLabel}>Side</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        <View style={styles.rowBodyText}>
          {item.status === "complete" ? (
            <ValueList values={item.values} />
          ) : item.status === "pending-analysis" ? (
            <Text style={styles.pendingText}>
              Captured — no measurements extracted yet. This can&apos;t be sent to a tailor.
            </Text>
          ) : (
            <>
              <Text style={styles.pendingText}>
                {item.notes ?? "Measurement extraction failed for this capture."}
              </Text>
              <Pressable style={styles.retryButton} onPress={onRetake}>
                <Text style={styles.retryButtonText}>Retake photo</Text>
              </Pressable>
            </>
          )}

          {/* On failures the note is already shown above as the reason. */}
          {item.notes && item.status !== "analysis-failed" ? (
            <Text style={styles.notes}>{item.notes}</Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

export default function MeasurementHistoryScreen({ navigation }: Props) {
  const measurements = useMeasurements();

  const confirmDelete = useCallback((item: MeasurementSet) => {
    Alert.alert("Delete this measurement?", "This can't be undone.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          const removed = deleteMeasurement(item.id);
          // Drop the captured photos/video too, otherwise deleted records leave
          // orphaned files filling up the document directory.
          for (const uri of [removed?.frontMediaUri, removed?.sideMediaUri]) {
            if (!uri) continue;
            try {
              const file = new File(uri);
              if (file.exists) file.delete();
            } catch {
              // The record is already gone; a stranded file isn't worth surfacing.
            }
          }
        },
      },
    ]);
  }, []);

  return (
    <View style={styles.container}>
      <Text style={styles.hint}>
        Most tailoring customers re-measure about 6 times a year — this keeps every version on
        record. Tap a measurement to delete it.
      </Text>
      <FlatList
        data={[...measurements].reverse()}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <MeasurementRow
            item={item}
            onRetake={() => navigation.navigate("CameraMeasurement")}
            onDelete={() => confirmDelete(item)}
          />
        )}
        contentContainerStyle={{ paddingBottom: 40 }}
        ListEmptyComponent={<Text style={styles.pendingText}>No measurements recorded yet.</Text>}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, backgroundColor: "#fff" },
  hint: { fontSize: 13, color: "#777", marginBottom: 20 },
  row: { borderBottomWidth: 1, borderBottomColor: "#eee", paddingVertical: 12 },
  rowHeader: { flexDirection: "row", justifyContent: "space-between" },
  date: { fontWeight: "600" },
  source: { fontSize: 12, color: "#888" },
  rowBody: { flexDirection: "row", marginTop: 6 },
  rowBodyText: { flex: 1 },
  thumbColumn: { marginRight: 12 },
  thumb: { width: 54, height: 54, borderRadius: 8, backgroundColor: "#eee" },
  thumbLabel: { fontSize: 10, color: "#888", textAlign: "center", marginTop: 2 },
  thumbSpacer: { marginTop: 8 },
  values: { color: "#333", fontSize: 13, lineHeight: 19 },
  pendingText: { color: "#777", fontSize: 13, lineHeight: 19 },
  notes: { marginTop: 4, fontSize: 12, color: "#a66", fontStyle: "italic" },
  retryButton: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginTop: 10,
  },
  retryButtonText: { fontSize: 13, fontWeight: "600", color: "#111" },
  badge: {
    alignSelf: "flex-start",
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    marginTop: 6,
  },
  badgePending: { backgroundColor: "#fdf1dc" },
  badgeFailed: { backgroundColor: "#fbe4e4" },
  badgeEstimate: { backgroundColor: "#e8eef7" },
  badgeText: { fontSize: 11, fontWeight: "700" },
  badgeTextPending: { color: "#8a6100" },
  badgeTextFailed: { color: "#9b2c2c" },
  badgeTextEstimate: { color: "#2c4a7c" },
});
