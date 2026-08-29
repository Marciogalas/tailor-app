import React from "react";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";

import HomeScreen from "../screens/HomeScreen";
import MeasurementHistoryScreen from "../screens/MeasurementHistoryScreen";
import NewMeasurementScreen from "../screens/NewMeasurementScreen";
import CameraMeasurementScreen from "../screens/CameraMeasurementScreen";
import CustomerProfileScreen from "../screens/CustomerProfileScreen";

export type RootStackParamList = {
  Home: undefined;
  MeasurementHistory: undefined;
  NewMeasurement: undefined;
  CameraMeasurement: undefined;
  /** `focusHeight` opens the screen with the height field focused, so the
   *  camera's height precondition is one tap from being satisfied. */
  CustomerProfile: { focusHeight?: boolean } | undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function AppNavigator() {
  return (
    <NavigationContainer>
      <Stack.Navigator screenOptions={{ headerShown: false }}>
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen
          name="MeasurementHistory"
          component={MeasurementHistoryScreen}
          options={{ headerShown: true, title: "Measurement History" }}
        />
        <Stack.Screen
          name="NewMeasurement"
          component={NewMeasurementScreen}
          options={{ headerShown: true, title: "Add Measurement" }}
        />
        <Stack.Screen
          name="CameraMeasurement"
          component={CameraMeasurementScreen}
          options={{ headerShown: true, title: "Camera Measurement" }}
        />
        <Stack.Screen
          name="CustomerProfile"
          component={CustomerProfileScreen}
          options={{ headerShown: true, title: "My Profile" }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
