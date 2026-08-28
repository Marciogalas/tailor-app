import React from "react";
import { View, Text, FlatList, StyleSheet } from "react-native";
import { mockMeasurementHistory } from "../data/mockData";
import type { MeasurementSet } from "../types/measurement";

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function MeasurementRow({ item }: { item: MeasurementSet }) {
  return (
    <View style={styles.row}>
      <View style={styles.rowHeader}>
        <Text style={styles.date}>{formatDate(item.takenAt)}</Text>
        <Text style={styles.source}>{item.source === "camera-ai" ? "AI estimate" : "Manual"}</Text>
      </View>
      <Text style={styles.values}>
        Chest {item.values.chestCm}cm · Waist {item.values.waistCm}cm · Shoulder {item.values.shoulderCm}cm ·
        Sleeve {item.values.sleeveLengthCm}cm · Length {item.values.garmentLengthCm}cm
      </Text>
      {item.notes ? <Text style={styles.notes}>{item.notes}</Text> : null}
    </View>
  );
}

export default function MeasurementHistoryScreen() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>Measurement History</Text>
      <Text style={styles.hint}>
        Most tailoring customers re-measure about 6 times a year — this keeps every version on record.
      </Text>
      <FlatList
        data={[...mockMeasurementHistory].reverse()}
        keyExtractor={(item) => item.id}
        renderItem={MeasurementRow}
        contentContainerStyle={{ paddingBottom: 40 }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, paddingTop: 60, backgroundColor: "#fff" },
  title: { fontSize: 22, fontWeight: "700", marginBottom: 4 },
  hint: { fontSize: 13, color: "#777", marginBottom: 20 },
  row: { borderBottomWidth: 1, borderBottomColor: "#eee", paddingVertical: 12 },
  rowHeader: { flexDirection: "row", justifyContent: "space-between" },
  date: { fontWeight: "600" },
  source: { fontSize: 12, color: "#888" },
  values: { marginTop: 6, color: "#333", fontSize: 13 },
  notes: { marginTop: 4, fontSize: 12, color: "#a66", fontStyle: "italic" },
});
