import React from "react";
import { View, Text, StyleSheet, Pressable } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { mockCustomer } from "../data/mockData";

type Props = NativeStackScreenProps<RootStackParamList, "Home">;

export default function HomeScreen({ navigation }: Props) {
  return (
    <View style={styles.container}>
      <Text style={styles.greeting}>Welcome back, {mockCustomer.name.split(" ")[0]}</Text>
      <Text style={styles.subtitle}>Keep your measurements ready for your next tailor visit.</Text>

      <Pressable style={styles.card} onPress={() => navigation.navigate("MeasurementHistory")}>
        <Text style={styles.cardTitle}>Measurement History</Text>
        <Text style={styles.cardSubtitle}>See how your measurements changed over time</Text>
      </Pressable>

      <Pressable style={styles.card} onPress={() => navigation.navigate("NewMeasurement")}>
        <Text style={styles.cardTitle}>Add Measurement</Text>
        <Text style={styles.cardSubtitle}>Enter measurements manually</Text>
      </Pressable>

      <Pressable style={styles.card} onPress={() => navigation.navigate("CameraMeasurement")}>
        <Text style={styles.cardTitle}>Camera Measurement (Beta)</Text>
        <Text style={styles.cardSubtitle}>AI-assisted measurement from a photo</Text>
      </Pressable>

      <Pressable style={styles.card} onPress={() => navigation.navigate("CustomerProfile")}>
        <Text style={styles.cardTitle}>My Profile</Text>
        <Text style={styles.cardSubtitle}>Name, contact, preferred garment type</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, paddingTop: 60, backgroundColor: "#fff" },
  greeting: { fontSize: 24, fontWeight: "700", marginBottom: 4 },
  subtitle: { fontSize: 14, color: "#666", marginBottom: 24 },
  card: {
    backgroundColor: "#f5f5f5",
    borderRadius: 12,
    padding: 16,
    marginBottom: 12,
  },
  cardTitle: { fontSize: 16, fontWeight: "600" },
  cardSubtitle: { fontSize: 13, color: "#777", marginTop: 4 },
});
