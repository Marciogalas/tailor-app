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

/**
 * Per-request ceiling. Lowered from 45s: detectWithRetry makes up to 3 attempts
 * per photo across 2 photos, so a 45s ceiling compounded into minutes of
 * "Saving..." that looked exactly like a freeze.
 */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * How long to wait for the page to report a usable model.
 *
 * Generous because a cold start downloads roughly 17MB from a CDN (the WASM
 * runtime plus the model). 15s was too tight on a normal connection and the
 * analysis timed out before the model had ever finished loading.
 */
const READY_TIMEOUT_MS = 45_000;

/** Consecutive WebView reloads before declaring pose detection unavailable. */
const MAX_RECOVERIES = 2;

/**
 * Gate that callers wait on before issuing a request. `failed` is set when the
 * runtime is unusable, so the gate can be resolved-with-failure — callers then
 * throw immediately instead of waiting on a promise that will never settle.
 */
type ReadyGate = {
  promise: Promise<void>;
  resolve: () => void;
  failed?: string;
};

type Pending = {
  resolve: (value: PoseDetectionResult | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type WebMessage =
  | { type: "ready" }
  | { type: "log"; message: string }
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
  const readyRef = useRef<ReadyGate | null>(null);
  const makeGate = (): ReadyGate => {
    let resolveReady: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    return { promise, resolve: resolveReady };
  };
  if (readyRef.current === null) readyRef.current = makeGate();

  /** True once the model has reported ready at least once this session. */
  const isReadyRef = useRef(false);
  /** Consecutive reload attempts, reset whenever the page reports ready. */
  const recoveryCount = useRef(0);
  /** True while a reload is in flight, so restarts don't stack and interrupt each other. */
  const recovering = useRef(false);

  /**
   * An Emscripten abort kills the WASM module permanently — nothing in the page
   * can revive it. PoseBridge is mounted at the app root and never unmounts, so
   * without this the model would stay dead for the entire app session and every
   * later capture would fail. Reloading the WebView builds a fresh module.
   *
   * Guarded twice, because both guards were missing and together they hung the app:
   *  - `recovering` stops a page-reported fatal and a retry-triggered restart
   *    from both firing a reload, where the second interrupts the first and the
   *    page never reaches "ready".
   *  - `recoveryCount` stops an endless reload loop when the page fails during
   *    init (e.g. the model can't be fetched), which otherwise re-fires fatal
   *    forever while every caller waits on a gate that never resolves.
   */
  const recoverFromFatal = useCallback(() => {
    if (recovering.current) {
      console.log("[pose] recovery already in progress, ignoring duplicate restart");
      return;
    }

    // Fail anything still waiting; their module is gone.
    for (const [id, entry] of pending.current) {
      clearTimeout(entry.timer);
      entry.reject(new PoseRuntimeError("The pose model restarted."));
      pending.current.delete(id);
    }

    if (recoveryCount.current >= MAX_RECOVERIES) {
      console.log(`[pose] giving up after ${recoveryCount.current} reloads`);
      const gate = makeGate();
      gate.failed =
        "Pose detection could not be restarted on this device. Enter measurements manually.";
      gate.resolve(); // Resolve-with-failure so callers throw instead of waiting forever.
      readyRef.current = gate;
      return;
    }

    recoveryCount.current += 1;
    recovering.current = true;
    console.log(`[pose] restarting WebView (attempt ${recoveryCount.current}/${MAX_RECOVERIES})`);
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

      if (message.type === "log") {
        console.log(`[pose] ${message.message}`);
        return;
      }

      if (message.type === "ready") {
        console.log("[pose] model ready");
        isReadyRef.current = true;
        recovering.current = false;
        recoveryCount.current = 0;
        readyRef.current?.resolve();
        return;
      }

      if (message.type === "error") {
        // Previously swallowed: a load failure produced no log at all, so the
        // real reason for a stuck model was invisible.
        console.log(`[pose] ERROR${message.fatal ? " (fatal)" : ""}: ${message.message}`);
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
    // THE HANG: this wait used to be untimed, and the request timeout below only
    // starts after it. If the page never reported ready — a reload that was
    // interrupted, or an init failure — every caller waited here forever and the
    // UI sat on "Saving..." with no error to show.
    const gate = readyRef.current;
    if (gate) {
      await Promise.race([
        gate.promise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new PoseRuntimeError("The pose model did not start in time.")),
            READY_TIMEOUT_MS
          )
        ),
      ]);
    }
    if (readyRef.current?.failed) throw new PoseRuntimeError(readyRef.current.failed);
    if (!webRef.current) throw new PoseRuntimeError("Pose WebView is not mounted.");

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
      isReady: () => isReadyRef.current,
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
        onError={(event) =>
          console.log(`[pose] WebView load error: ${JSON.stringify(event.nativeEvent)}`)
        }
        onHttpError={(event) =>
          console.log(`[pose] WebView HTTP error: ${JSON.stringify(event.nativeEvent)}`)
        }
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
