import React, { useState } from "react";
import { View, Text, TextInput, StyleSheet, Pressable, Alert, ScrollView } from "react-native";

const FIELDS: { key: string; label: string }[] = [
  { key: "chestCm", label: "Chest (cm)" },
  { key: "waistCm", label: "Waist (cm)" },
  { key: "shoulderCm", label: "Shoulder (cm)" },
  { key: "sleeveLengthCm", label: "Sleeve length (cm)" },
  { key: "garmentLengthCm", label: "Garment length (cm)" },
  { key: "neckCm", label: "Neck (cm)" },
];

export default function NewMeasurementScreen() {
  const [values, setValues] = useState<Record<string, string>>({});

  function handleSave() {
    // TODO: persist to backend / local storage once one exists.
    // For now this just confirms the shape of the data being captured.
    Alert.alert("Saved (mock)", JSON.stringify(values, null, 2));
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 20, paddingTop: 60 }}>
      <Text style={styles.title}>New Measurement</Text>
      {FIELDS.map((field) => (
        <View key={field.key} style={styles.fieldGroup}>
          <Text style={styles.label}>{field.label}</Text>
          <TextInput
            style={styles.input}
            keyboardType="numeric"
            placeholder="0"
            value={values[field.key] ?? ""}
            onChangeText={(text) => setValues((prev) => ({ ...prev, [field.key]: text }))}
          />
        </View>
      ))}
      <Pressable style={styles.button} onPress={handleSave}>
        <Text style={styles.buttonText}>Save Measurement</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#fff" },
  title: { fontSize: 22, fontWeight: "700", marginBottom: 20 },
  fieldGroup: { marginBottom: 14 },
  label: { fontSize: 13, color: "#555", marginBottom: 4 },
  input: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  button: {
    backgroundColor: "#111",
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 10,
  },
  buttonText: { color: "#fff", fontWeight: "600" },
});
