import React from "react";
import { StatusBar } from "expo-status-bar";
import AppNavigator from "./src/navigation/AppNavigator";
import PoseBridge from "./src/services/pose/PoseBridge";

export default function App() {
  return (
    <>
      <StatusBar style="auto" />
      {/* Hidden WebView that provides on-device pose detection. Mounted once,
          at the root, so the model stays loaded across screen navigation. */}
      <PoseBridge />
      <AppNavigator />
    </>
  );
}
