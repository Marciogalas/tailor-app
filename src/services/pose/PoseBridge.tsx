import React, { useCallback, useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { ANALYSIS_MAX_WIDTH, toAnalysisDataUri } from "./prepareImage";
import {
  registerPoseProvider,
  PoseRuntimeError,
  type DetectOptions,
  type PoseDetectionResult,
  type PoseLandmarks,
  type SilhouetteRow,
} from "../poseDetection";
import { POSE_HTML } from "./poseWebViewHtml";

/**
 * Hosts the hidden pose-detection WebView and registers it as the app's
 * PoseProvider.
 *
 * Mount this exactly once, near the root (App.tsx). It renders nothing visible
 * but must stay mounted: unmounting tears down the loaded model, and reloading
 * it costs a fresh model download.
 */

/** Model load can be slow on a cold cache; inference itself is ~1s. */
const REQUEST_TIMEOUT_MS = 45_000;

type Pending = {
  resolve: (value: PoseDetectionResult | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type WebMessage =
  | { type: "ready" }
  | { type: "error"; requestId?: string; message: string; fatal?: boolean }
  | {
      type: "result";
      requestId: string;
      landmarks: PoseLandmarks | null;
      silhouette: SilhouetteRow[] | null;
      imageWidth: number;
      imageHeight: number;
    };

export default function PoseBridge() {
  const webRef = useRef<WebView | null>(null);
  const pending = useRef(new Map<string, Pending>());
  const nextId = useRef(0);

  // Resolved once the model reports ready, so requests can wait rather than fail.
  // Replaced wholesale when the module dies and the WebView is reloaded.
  const readyRef = useRef<{ promise: Promise<void>; resolve: () => void; failed?: string } | null>(null);
  const makeGate = () => {
    let resolveReady: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    return { promise, resolve: resolveReady };
  };
  if (readyRef.current === null) readyRef.current = makeGate();

  /**
   * An Emscripten abort kills the WASM module permanently — nothing in the page
   * can revive it. PoseBridge is mounted at the app root and never unmounts, so
   * without this the model would stay dead for the entire app session and every
   * later capture would fail. Reloading the WebView builds a fresh module.
   */
  const recoverFromFatal = useCallback(() => {
    // Fail anything still waiting; their module is gone.
    for (const [id, entry] of pending.current) {
      clearTimeout(entry.timer);
      entry.reject(new PoseRuntimeError("The pose model restarted."));
      pending.current.delete(id);
    }
    readyRef.current = makeGate();
    webRef.current?.reload();
  }, []);

  const settle = useCallback((requestId: string, action: (p: Pending) => void) => {
    const entry = pending.current.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.current.delete(requestId);
    action(entry);
  }, []);

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      let message: WebMessage;
      try {
        message = JSON.parse(event.nativeEvent.data) as WebMessage;
      } catch {
        return;
      }

      if (message.type === "ready") {
        readyRef.current?.resolve();
        return;
      }

      if (message.type === "error") {
        if (message.requestId) {
          const failure = message.fatal
            ? new PoseRuntimeError(message.message)
            : new Error(message.message);
          settle(message.requestId, (p) => p.reject(failure));
        } else if (!message.fatal) {
          // A load-time failure: unblock any waiters instead of hanging.
          if (readyRef.current) readyRef.current.failed = message.message;
          readyRef.current?.resolve();
        }
        // A dead module is recoverable only by rebuilding it.
        if (message.fatal) recoverFromFatal();
        return;
      }

      if (message.type === "result") {
        settle(message.requestId, (p) =>
          p.resolve(
            message.landmarks
              ? {
                  landmarks: message.landmarks,
                  silhouette: message.silhouette ?? undefined,
                  imageWidth: message.imageWidth,
                  imageHeight: message.imageHeight,
                }
              : null
          )
        );
      }
    },
    [settle, recoverFromFatal]
  );

  const detectFromDataUri = useCallback(async (
    dataUri: string,
    options?: DetectOptions
  ): Promise<PoseDetectionResult | null> => {
    await readyRef.current?.promise;
    if (readyRef.current?.failed) throw new Error(readyRef.current.failed);
    if (!webRef.current) throw new Error("Pose WebView is not mounted.");

    const requestId = String(++nextId.current);

    return new Promise<PoseDetectionResult | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.current.delete(requestId);
        reject(new PoseRuntimeError("Pose detection timed out."));
      }, REQUEST_TIMEOUT_MS);

      pending.current.set(requestId, { resolve, reject, timer });
      webRef.current?.injectJavaScript(
        `window.__detectPose(${JSON.stringify(requestId)}, ${JSON.stringify(dataUri)}, ${options?.silhouette ? "true" : "false"}); true;`
      );
    });
  }, []);

  const detectFromImage = useCallback(
    async (imageUri: string, options?: DetectOptions): Promise<PoseDetectionResult | null> => {
      // The WebView can't read app-sandbox files, so a saved photo crosses the
      // bridge as a data URI — downscaled first, or the full-resolution image
      // aborts the WASM module. See prepareImage.ts.
      const dataUri = await toAnalysisDataUri(imageUri, ANALYSIS_MAX_WIDTH);
      return detectFromDataUri(dataUri, options);
    },
    [detectFromDataUri]
  );

  useEffect(() => {
    registerPoseProvider({
      name: "mediapipe-tasks-vision (WebView)",
      detectFromImage,
      detectFromDataUri,
      restart: recoverFromFatal,
    });
  }, [detectFromImage, detectFromDataUri, recoverFromFatal]);

  const pendingRequests = pending.current;
  useEffect(() => {
    return () => {
      for (const entry of pendingRequests.values()) clearTimeout(entry.timer);
      pendingRequests.clear();
    };
  }, [pendingRequests]);

  return (
    <View style={styles.hidden} pointerEvents="none">
      <WebView
        ref={webRef}
        source={{ html: POSE_HTML, baseUrl: "https://cdn.jsdelivr.net" }}
        onMessage={handleMessage}
        originWhitelist={["*"]}
        javaScriptEnabled
        domStorageEnabled
        // The model is fetched once and served from the WebView cache after that.
        cacheEnabled
        androidLayerType="software"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // Off-screen rather than display:none — a zero-sized WebView is throttled or
  // never executes its scripts on some Android builds.
  hidden: { position: "absolute", width: 1, height: 1, opacity: 0, left: -9999, top: -9999 },
});
