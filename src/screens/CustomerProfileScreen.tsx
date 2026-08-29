import React, { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, StyleSheet, Pressable, Keyboard } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { useCustomer, updateCustomer } from "../data/customerStore";

type Props = NativeStackScreenProps<RootStackParamList, "CustomerProfile">;

/** Rejects values outside a plausible adult standing height. */
const MIN_HEIGHT_CM = 120;
const MAX_HEIGHT_CM = 230;

export default function CustomerProfileScreen({ route }: Props) {
  const customer = useCustomer();
  const heightInputRef = useRef<TextInput | null>(null);
  const [heightInput, setHeightInput] = useState(
    customer.heightCm ? String(customer.heightCm) : ""
  );
  const [error, setError] = useState<string | null>(null);

  // Arriving from the camera precondition: focus the field so adding a height
  // is a single tap away rather than a hunt down the screen.
  useEffect(() => {
    if (!route.params?.focusHeight) return;
    const timer = setTimeout(() => heightInputRef.current?.focus(), 350);
    return () => clearTimeout(timer);
  }, [route.params?.focusHeight]);

  function handleSaveHeight() {
    const parsed = Number(heightInput.replace(",", "."));
    if (!Number.isFinite(parsed) || parsed < MIN_HEIGHT_CM || parsed > MAX_HEIGHT_CM) {
      setError(`Enter a height between ${MIN_HEIGHT_CM} and ${MAX_HEIGHT_CM} cm.`);
      return;
    }
    setError(null);
    updateCustomer({ heightCm: Math.round(parsed * 10) / 10 });
    Keyboard.dismiss();
  }

  return (
    <View style={styles.container}>
      <View style={styles.row}>
        <Text style={styles.label}>Name</Text>
        <Text style={styles.value}>{customer.name}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Phone</Text>
        <Text style={styles.value}>{customer.phone}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Preferred garment</Text>
        <Text style={styles.value}>{customer.preferredGarment}</Text>
      </View>

      <View style={styles.divider} />

      <Text style={styles.sectionTitle}>Height</Text>
      <Text style={styles.sectionHint}>
        Camera measurement needs your height. A photo only gives positions in
        pixels — your height is the known length that turns those into
        centimetres, so estimates are only as accurate as this number.
      </Text>

      <View style={styles.fieldGroup}>
        <Text style={styles.label}>Height (cm)</Text>
        <TextInput
          ref={heightInputRef}
          style={styles.input}
          keyboardType="numeric"
          placeholder="175"
          value={heightInput}
          onChangeText={setHeightInput}
          returnKeyType="done"
          onSubmitEditing={handleSaveHeight}
        />
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Pressable style={styles.button} onPress={handleSaveHeight}>
        <Text style={styles.buttonText}>Save height</Text>
      </Pressable>

      {customer.heightCm ? (
        <Text style={styles.saved}>Saved: {customer.heightCm} cm</Text>
      ) : (
        <Text style={styles.saved}>Not set — camera measurement is unavailable until you add it.</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, backgroundColor: "#fff" },
  row: { marginBottom: 16 },
  label: { fontSize: 12, color: "#888" },
  value: { fontSize: 16, marginTop: 2 },
  divider: { height: 1, backgroundColor: "#eee", marginBottom: 20, marginTop: 4 },
  sectionTitle: { fontSize: 16, fontWeight: "600", marginBottom: 6 },
  sectionHint: { fontSize: 13, color: "#777", lineHeight: 19, marginBottom: 16 },
  fieldGroup: { marginBottom: 14 },
  input: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 4,
  },
  error: { color: "#9b2c2c", fontSize: 13, marginBottom: 8 },
  button: {
    backgroundColor: "#111",
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 4,
  },
  buttonText: { color: "#fff", fontWeight: "600" },
  saved: { fontSize: 13, color: "#777", marginTop: 12 },
});
