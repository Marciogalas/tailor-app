import React from "react";
import { View, Text, StyleSheet } from "react-native";
import { mockCustomer } from "../data/mockData";

export default function CustomerProfileScreen() {
  return (
    <View style={styles.container}>
      <Text style={styles.title}>My Profile</Text>
      <View style={styles.row}>
        <Text style={styles.label}>Name</Text>
        <Text style={styles.value}>{mockCustomer.name}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Phone</Text>
        <Text style={styles.value}>{mockCustomer.phone}</Text>
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Preferred garment</Text>
        <Text style={styles.value}>{mockCustomer.preferredGarment}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 20, paddingTop: 60, backgroundColor: "#fff" },
  title: { fontSize: 22, fontWeight: "700", marginBottom: 20 },
  row: { marginBottom: 16 },
  label: { fontSize: 12, color: "#888" },
  value: { fontSize: 16, marginTop: 2 },
});
