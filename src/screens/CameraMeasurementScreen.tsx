import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions, useMicrophonePermissions } from "expo-camera";
import type { CameraType } from "expo-camera";
import { Directory, File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { getPoseProvider } from "../services/poseDetection";
import { ALIGNMENT_MAX_WIDTH, toAnalysisDataUri } from "../services/pose/prepareImage";
import {
  evaluateAlignment,
  ALIGNMENT_COLORS,
  type AlignmentResult,
  type CaptureFacing,
} from "../services/poseAlignment";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { RootStackParamList } from "../navigation/AppNavigator";
import { addMeasurement, updateMeasurement } from "../data/measurementStore";
import { analyzeMeasurement } from "../services/measurementAnalysis";
import { getCustomer, useCustomer } from "../data/customerStore";
import TurnDemo3D from "../components/TurnDemo3D";
import type { MeasurementSet, MeasurementSource } from "../types/measurement";

type Props = NativeStackScreenProps<RootStackParamList, "CameraMeasurement">;

/** "photo" = single still. "video" = short turning clip for multi-angle analysis. */
type CaptureMode = "photo" | "video";

type Captured = { uri: string; mode: CaptureMode };

const VIDEO_MAX_SECONDS = 5;

/**
 * Seconds on the self-capture countdown — enough to prop the phone, walk to
 * position, and settle before it fires.
 */
const COUNTDOWN_SECONDS = 15;

/**
 * Alignment sampling stops this many seconds before capture, so no sample is in
 * flight when takePictureAsync fires. Must stay comfortably longer than one
 * sample (a capture plus a WASM inference, roughly 1-1.5s).
 */
const SAMPLING_QUIET_SECONDS = 3;

/**
 * Gap between alignment samples. Each sample is a real (low-resolution) capture
 * pushed through the WASM pose model, so this is a deliberate tradeoff between
 * responsiveness and heat/battery. Not a live frame processor — see the note in
 * useAlignmentPolling below.
 */
const ALIGNMENT_POLL_MS = 1500;

/**
 * Body outline drawn over the live preview so the customer knows where to
 * stand. Plain Views rather than SVG to avoid pulling in another dependency.
 * The outline colour is the alignment signal: red / yellow / green.
 */
function SilhouetteOverlay({
  mode,
  alignment,
  facing,
}: {
  mode: CaptureMode;
  alignment: AlignmentResult;
  facing: CaptureFacing;
}) {
  const color = ALIGNMENT_COLORS[alignment.state];
  const tint = { borderColor: color };

  return (
    <View style={styles.overlay} pointerEvents="none">
      <View style={styles.guide}>
        <View style={[styles.guideHead, tint]} />
        <View style={[styles.guideTorso, tint]} />
        <View style={styles.guideLegs}>
          <View style={[styles.guideLeg, tint]} />
          <View style={[styles.guideLeg, tint]} />
        </View>
      </View>

      <Text style={[styles.overlayHint, { color }]}>
        {alignment.state === "unknown"
          ? mode === "video"
            ? "Stand inside the outline, then turn slowly through a full circle."
            : facing === "side"
              ? "Turn 90° so your side faces the camera, arms hanging naturally."
              : "Stand inside the outline, arms slightly away from your body."
          : alignment.hint}
      </Text>
    </View>
  );
}

export default function CameraMeasurementScreen({ navigation }: Props) {
  const cameraRef = useRef<CameraView | null>(null);
  const customer = useCustomer();

  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [micPermission, requestMicPermission] = useMicrophonePermissions();

  const [mode, setMode] = useState<CaptureMode>("photo");
  const [facing, setFacing] = useState<CameraType>("back");
  const [isRecording, setIsRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [isBusy, setIsBusy] = useState(false);
  const [captured, setCaptured] = useState<Captured | null>(null);
  const [alignment, setAlignment] = useState<AlignmentResult>({ state: "unknown", hint: "" });
  const [countdown, setCountdown] = useState<number | null>(null);
  // Front photo of the current two-step session, already persisted. Its presence
  // is what puts the flow on step 2.
  const [frontUri, setFrontUri] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState(() => `m-${Date.now()}`);
  // Shown between step 1 and step 2 to demonstrate the 90-degree turn.
  const [showTurnDemo, setShowTurnDemo] = useState(false);
  const isSampling = useRef(false);

  /** Photo mode is a two-shot sequence; live scan is a single recording. */
  const step: 1 | 2 = mode === "photo" && frontUri ? 2 : 1;
  // NB: distinct from `facing` above, which is the lens (front/back camera).
  const captureFacing: CaptureFacing = step === 2 ? "side" : "front";

  // Ask for camera access as soon as the screen opens.
  useEffect(() => {
    if (cameraPermission && !cameraPermission.granted && cameraPermission.canAskAgain) {
      void requestCameraPermission();
    }
  }, [cameraPermission, requestCameraPermission]);

  // Elapsed-seconds counter shown while recording.
  useEffect(() => {
    if (!isRecording) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 250);
    return () => clearInterval(timer);
  }, [isRecording]);

  /**
   * Waits out an in-flight alignment sample so its takePictureAsync can't
   * overlap a real capture. The quiet window before capture should already
   * guarantee this; this is the backstop for a slow sample.
   */
  const waitForSampleToFinish = useCallback(async () => {
    for (let attempt = 0; attempt < 20 && isSampling.current; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, []);

  const handleTakePhoto = useCallback(async () => {
    if (isBusy) return;

    await waitForSampleToFinish();

    // The camera can genuinely be gone by the time a countdown fires — the app
    // was backgrounded, or permission was revoked mid-countdown. Say so and let
    // them retry rather than failing silently or throwing.
    if (!cameraRef.current) {
      Alert.alert(
        "Camera not ready",
        "The camera became unavailable before the photo was taken. Return to this screen and try again."
      );
      return;
    }

    setIsBusy(true);
    try {
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.8 });
      if (photo?.uri) setCaptured({ uri: photo.uri, mode: "photo" });
    } catch (error) {
      Alert.alert(
        "Could not take photo",
        `${String(error)}\n\nTry again — keep the app open and the screen on while the timer runs.`
      );
    } finally {
      setIsBusy(false);
    }
  }, [isBusy, waitForSampleToFinish]);

  const handleStartRecording = useCallback(async () => {
    if (isBusy) return;

    await waitForSampleToFinish();
    if (!cameraRef.current) {
      Alert.alert(
        "Camera not ready",
        "The camera became unavailable before recording started. Return to this screen and try again."
      );
      return;
    }

    // Video needs the microphone as well as the camera.
    if (!micPermission?.granted) {
      const result = await requestMicPermission();
      if (!result.granted) {
        Alert.alert(
          "Microphone needed",
          "Live scan records a short video, which requires microphone access. " +
            "You can still use Photo mode without it."
        );
        return;
      }
    }

    setIsRecording(true);
    try {
      // Resolves when stopRecording() is called or maxDuration is reached.
      const recording = await cameraRef.current.recordAsync({ maxDuration: VIDEO_MAX_SECONDS });
      if (recording?.uri) setCaptured({ uri: recording.uri, mode: "video" });
    } catch (error) {
      Alert.alert("Recording failed", String(error));
    } finally {
      setIsRecording(false);
    }
  }, [isBusy, micPermission, requestMicPermission, waitForSampleToFinish]);

  const handleStopRecording = useCallback(() => {
    cameraRef.current?.stopRecording();
  }, []);

  /**
   * Live alignment feedback.
   *
   * expo-camera has no frame processor, so this is NOT per-frame analysis: it
   * grabs a small, low-quality still every ALIGNMENT_POLL_MS and runs it through
   * the same pose model used for the real measurement. Feedback therefore lags
   * by a second or so. Pushing this to video frame rates would mean base64-ing
   * every frame across the bridge into WASM, which the device cannot sustain.
   */
  useEffect(() => {
    // Sampling calls takePictureAsync, and so does the capture at the end of the
    // countdown. Two overlapping captures tear down the capture session and
    // surface as "Camera unmounted during taking photo process" — a longer
    // countdown means more samples, which is why this reproduced at the end of a
    // countdown and not right after starting one.
    //
    // So sampling stops SAMPLING_QUIET_SECONDS before capture, leaving a quiet
    // window with no camera contention. Sampling continues for the rest of the
    // countdown, which is what still allows an out-of-position abort.
    const inQuietWindow = countdown !== null && countdown <= SAMPLING_QUIET_SECONDS;
    if (captured || isRecording || isBusy || inQuietWindow || showTurnDemo) return;
    const provider = getPoseProvider();
    if (!provider) return;

    let cancelled = false;

    const sample = async () => {
      if (isSampling.current || !cameraRef.current) return;
      isSampling.current = true;
      let scratchUri: string | undefined;
      try {
        // NB: no base64 and no `scale` here. `scale` is web-only and silently
        // ignored on iOS/Android, so asking the camera for base64 would hand us
        // a full-resolution image — which is what aborted the WASM module.
        // Downscale explicitly instead.
        const shot = await cameraRef.current.takePictureAsync({
          quality: 0.5,
          shutterSound: false,
          skipProcessing: true,
          fastMode: true,
        });
        scratchUri = shot?.uri;
        if (cancelled || !shot?.uri) return;
        const dataUri = await toAnalysisDataUri(shot.uri, ALIGNMENT_MAX_WIDTH);
        if (cancelled) return;
        const detection = await provider.detectFromDataUri(dataUri);
        if (!cancelled) setAlignment(evaluateAlignment(detection, captureFacing));
      } catch {
        // Best-effort only: a failed sample must never block actual capture.
      } finally {
        // takePictureAsync still writes a file even when we only wanted base64.
        if (scratchUri) {
          try {
            const file = new File(scratchUri);
            if (file.exists) file.delete();
          } catch {
            // Cache dir; the OS reclaims it.
          }
        }
        isSampling.current = false;
      }
    };

    void sample();
    const timer = setInterval(() => void sample(), ALIGNMENT_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [captured, isRecording, isBusy, countdown, captureFacing, showTurnDemo]);

  // Countdown ticks, with haptics on the last three seconds and at capture,
  // because the person is metres away and not looking at the screen.
  useEffect(() => {
    if (countdown === null) return;

    if (countdown === 0) {
      setCountdown(null);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (mode === "photo") void handleTakePhoto();
      else void handleStartRecording();
      return;
    }

    if (countdown <= 3) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const timer = setTimeout(() => setCountdown((value) => (value === null ? null : value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [countdown, mode, handleTakePhoto, handleStartRecording]);

  // Moving out of position mid-countdown aborts it and says why, rather than
  // capturing a photo that analysis would reject anyway.
  useEffect(() => {
    if (countdown === null) return;
    if (alignment.state === "red" || alignment.state === "yellow") {
      setCountdown(null);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      Alert.alert("Timer cancelled", alignment.hint);
    }
  }, [alignment, countdown]);

  const canStartTimer = alignment.state === "green" || alignment.state === "unknown";

  const handleStartTimer = useCallback(() => {
    if (!canStartTimer) {
      Alert.alert("Not in position yet", alignment.hint);
      return;
    }
    setCountdown(COUNTDOWN_SECONDS);
  }, [canStartTimer, alignment.hint]);

  /**
   * Camera output lands in the cache directory, which the OS may clear at any
   * time. Move it somewhere durable before recording a MeasurementSet that
   * points at it.
   */
  const persistMedia = useCallback(async (uri: string, id: string, capturedMode: CaptureMode) => {
    try {
      const directory = new Directory(Paths.document, "measurements");
      if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
      const destination = new File(directory, `${id}.${capturedMode === "photo" ? "jpg" : "mp4"}`);
      new File(uri).move(destination);
      return destination.uri;
    } catch {
      return uri; // Keep the cache path rather than losing the capture entirely.
    }
  }, []);

  const handleUseCapture = useCallback(async () => {
    if (!captured || isBusy) return;

    // Step 1 of a photo capture: bank the front shot and move on to the side
    // profile. Nothing is written to history until both are in hand.
    if (captured.mode === "photo" && !frontUri) {
      setIsBusy(true);
      const persisted = await persistMedia(captured.uri, `${sessionId}-front`, "photo");
      setFrontUri(persisted);
      setCaptured(null);
      setAlignment({ state: "unknown", hint: "" });
      setShowTurnDemo(true);
      setIsBusy(false);
      return;
    }

    setIsBusy(true);

    const id = sessionId;
    const source: MeasurementSource = captured.mode === "photo" ? "camera-photo" : "camera-video";
    const profile = getCustomer();

    // For a photo pair the front shot is already persisted; this capture is the
    // side one. For a video there is only ever the single file.
    const isPair = captured.mode === "photo" && Boolean(frontUri);
    const sideMediaUri = isPair
      ? await persistMedia(captured.uri, `${sessionId}-side`, "photo")
      : undefined;
    const frontMediaUri = isPair
      ? (frontUri as string)
      : await persistMedia(captured.uri, `${sessionId}-front`, captured.mode);

    // Saved with empty values on purpose: nothing has measured this person yet.
    const record: MeasurementSet = {
      id,
      customerId: profile.id,
      garmentType: profile.preferredGarment,
      takenAt: new Date().toISOString(),
      source,
      status: "pending-analysis",
      values: {},
      frontMediaUri,
      sideMediaUri,
      notes: captured.mode === "video" ? `${VIDEO_MAX_SECONDS}s turning scan` : undefined,
    };
    addMeasurement(record);

    // Photos -> pose landmarks + silhouettes -> cm, calibrated against height.
    const outcome = await analyzeMeasurement({
      frontMediaUri,
      sideMediaUri,
      source,
      customerHeightCm: profile.heightCm,
    });

    if (outcome.kind === "success") {
      updateMeasurement(id, {
        status: "complete",
        values: outcome.values,
        // Camera numbers are estimates; say so on the record itself.
        notes: `Estimated from photo — verify before tailoring. ${outcome.warnings.join(" ")}`,
      });
    } else if (outcome.kind === "failed") {
      updateMeasurement(id, { status: "analysis-failed", notes: outcome.reason });
    }

    setIsBusy(false);
    setCaptured(null);
    // Start a fresh session so the next capture doesn't overwrite these files.
    setFrontUri(null);
    setShowTurnDemo(false);
    setSessionId(`m-${Date.now()}`);

    if (outcome.kind === "failed") {
      Alert.alert("Couldn't measure this photo", outcome.reason, [
        { text: "Retake photo", style: "cancel" },
        { text: "View history", onPress: () => navigation.navigate("MeasurementHistory") },
      ]);
      return;
    }

    Alert.alert(
      outcome.kind === "success" ? "Measurements estimated" : "Capture saved",
      outcome.kind === "not-implemented"
        ? outcome.message
        : "These are estimates from a single photo and can be off by a few " +
          "centimetres. Check them against a tape measure before sending them " +
          "to your tailor.",
      [
        { text: "Capture another", style: "cancel" },
        { text: "View history", onPress: () => navigation.navigate("MeasurementHistory") },
      ]
    );
  }, [captured, isBusy, navigation, persistMedia]);

  // --- Permission states -------------------------------------------------

  if (!cameraPermission) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator />
      </View>
    );
  }

  if (!cameraPermission.granted) {
    return (
      <View style={styles.permissionContainer}>
        <Text style={styles.title}>Camera access needed</Text>
        <Text style={styles.body}>
          Camera Measurement uses your camera to photograph or scan your body
          outline. Nothing is uploaded — captures stay on this device.
        </Text>
        {cameraPermission.canAskAgain ? (
          <Pressable style={styles.button} onPress={() => void requestCameraPermission()}>
            <Text style={styles.buttonText}>Allow camera access</Text>
          </Pressable>
        ) : (
          <Text style={styles.body}>
            Camera access was denied. Enable it for this app in your device
            Settings, then come back to this screen.
          </Text>
        )}
        <Pressable
          style={styles.secondaryButton}
          onPress={() => navigation.navigate("NewMeasurement")}
        >
          <Text style={styles.secondaryButtonText}>Enter measurements manually instead</Text>
        </Pressable>
      </View>
    );
  }

  // --- Live camera -------------------------------------------------------
  //
  // CameraView is rendered UNCONDITIONALLY from here down. Review, countdown and
  // capture are overlays on top of it, never replacements for it. An earlier
  // version early-returned a review screen when `captured` was set, which
  // unmounted CameraView while a capture could still be in flight — the direct
  // cause of "Camera unmounted during taking photo process". Do not reintroduce
  // a conditional return around CameraView.

  return (
    <View style={styles.cameraContainer}>
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing={facing}
        mode={mode === "photo" ? "picture" : "video"}
      />

      {showTurnDemo ? (
        <View style={styles.reviewOverlay}>
          <Text style={styles.title}>Step 2 of 2: Turn to your side</Text>
          <TurnDemo3D height={260} />
          <Text style={styles.turnCaption}>Now turn to your side</Text>
          <Text style={styles.reviewHint}>
            Stand side-on to the camera with your arms hanging naturally. This
            second photo measures how deep your body is, which is what turns a
            width into a real chest and waist measurement.
          </Text>
          <Pressable style={styles.button} onPress={() => setShowTurnDemo(false)}>
            <Text style={styles.buttonText}>Continue</Text>
          </Pressable>
        </View>
      ) : null}

      {captured ? (
        <View style={styles.reviewOverlay}>
          <Text style={styles.title}>
            {captured.mode === "video"
              ? "Review capture"
              : frontUri
                ? "Review side photo (2 of 2)"
                : "Review front photo (1 of 2)"}
          </Text>

          {captured.mode === "photo" ? (
            <Image source={{ uri: captured.uri }} style={styles.reviewImage} resizeMode="cover" />
          ) : (
            <View style={styles.reviewVideoCard}>
              <Text style={styles.reviewVideoTitle}>Live scan recorded</Text>
              <Text style={styles.body}>
                A {VIDEO_MAX_SECONDS}-second clip was captured for multi-angle
                analysis. Playback is not available on this screen yet.
              </Text>
            </View>
          )}

          <Text style={styles.reviewHint}>
            {captured.mode === "photo" && !frontUri
              ? "Next you'll take a side-profile photo. Measurements are only calculated once both photos are captured."
              : "Measurements will be estimated from your photos and saved to your history as an estimate to verify."}
          </Text>

          <Pressable
            style={[styles.button, isBusy && styles.buttonDisabled]}
            onPress={() => void handleUseCapture()}
            disabled={isBusy}
          >
            <Text style={styles.buttonText}>
              {isBusy
                ? "Saving..."
                : captured.mode === "video"
                  ? "Use scan"
                  : frontUri
                    ? "Use photo and finish"
                    : "Use photo and continue"}
            </Text>
          </Pressable>
          <Pressable
            style={styles.secondaryButton}
            onPress={() => setCaptured(null)}
            disabled={isBusy}
          >
            <Text style={styles.secondaryButtonText}>Retake</Text>
          </Pressable>
        </View>
      ) : null}

      {mode === "photo" ? (
        <View style={styles.stepBanner}>
          <Text style={styles.stepText}>
            {step === 1 ? "Step 1 of 2: Face the camera" : "Step 2 of 2: Turn to your side"}
          </Text>
          <Text style={styles.stepSubText}>
            {step === 1
              ? "Both photos are needed before anything is saved"
              : "This second photo measures your body depth"}
          </Text>
        </View>
      ) : null}

      <SilhouetteOverlay mode={mode} alignment={alignment} facing={captureFacing} />

      {countdown !== null ? (
        <Pressable style={styles.countdownOverlay} onPress={() => setCountdown(null)}>
          <Text style={styles.countdownNumber}>{countdown}</Text>
          <Text style={styles.countdownHint}>Tap anywhere to cancel</Text>
        </Pressable>
      ) : null}

      {/* Without a height on file there is no way to scale pixels to cm. */}
      {!customer.heightCm && mode === "photo" ? (
        <Pressable
          style={styles.calibrationBanner}
          onPress={() => navigation.navigate("CustomerProfile")}
        >
          <Text style={styles.calibrationText}>
            Add your height in My Profile so photos can be converted to
            centimetres. Tap to set it.
          </Text>
        </Pressable>
      ) : null}

      {/* Mode switch: the two capture options. */}
      <View style={styles.modeSwitch}>
        <Pressable
          style={[styles.modeOption, mode === "photo" && styles.modeOptionActive]}
          onPress={() => setMode("photo")}
          disabled={isRecording}
        >
          <Text style={[styles.modeText, mode === "photo" && styles.modeTextActive]}>Photo</Text>
        </Pressable>
        <Pressable
          style={[styles.modeOption, mode === "video" && styles.modeOptionActive]}
          onPress={() => setMode("video")}
          disabled={isRecording}
        >
          <Text style={[styles.modeText, mode === "video" && styles.modeTextActive]}>Live scan</Text>
        </Pressable>
      </View>

      {isRecording ? (
        <View style={styles.recordingBadge}>
          <View style={styles.recordingDot} />
          <Text style={styles.recordingText}>
            {elapsed}s / {VIDEO_MAX_SECONDS}s
          </Text>
        </View>
      ) : null}

      <View style={styles.controls}>
        <Pressable
          style={styles.flipButton}
          onPress={() => setFacing((current) => (current === "back" ? "front" : "back"))}
          disabled={isRecording}
        >
          <Text style={styles.flipText}>Flip</Text>
        </Pressable>

        {mode === "photo" ? (
          <Pressable style={styles.shutter} onPress={() => void handleTakePhoto()} disabled={isBusy}>
            <View style={styles.shutterInner} />
          </Pressable>
        ) : (
          <Pressable
            style={styles.shutter}
            onPress={() => (isRecording ? handleStopRecording() : void handleStartRecording())}
          >
            <View style={isRecording ? styles.shutterStop : styles.shutterRecord} />
          </Pressable>
        )}

        <Pressable
          style={[styles.flipButton, !canStartTimer && styles.timerButtonBlocked]}
          onPress={handleStartTimer}
          disabled={isRecording || countdown !== null}
        >
          <Text style={styles.flipText}>{countdown !== null ? "..." : "Timer"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#fff" },

  permissionContainer: { flex: 1, padding: 20, backgroundColor: "#fff" },
  reviewContainer: { flex: 1, padding: 20, backgroundColor: "#fff" },
  // Sits on top of the still-mounted CameraView rather than replacing it.
  // zIndex (not sibling order) keeps it above the live controls beneath.
  reviewOverlay: {
    ...StyleSheet.absoluteFillObject,
    padding: 20,
    backgroundColor: "#fff",
    zIndex: 10,
  },

  title: { fontSize: 22, fontWeight: "700", marginBottom: 16 },
  body: { fontSize: 14, color: "#444", marginBottom: 12, lineHeight: 20 },

  button: {
    backgroundColor: "#111",
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: "center",
    marginTop: 10,
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { color: "#fff", fontWeight: "600" },
  secondaryButton: { paddingVertical: 14, alignItems: "center", marginTop: 4 },
  secondaryButtonText: { color: "#666", fontWeight: "600" },

  reviewImage: { width: "100%", height: 380, borderRadius: 12, backgroundColor: "#eee" },
  reviewVideoCard: { backgroundColor: "#f5f5f5", borderRadius: 12, padding: 16 },
  reviewVideoTitle: { fontSize: 16, fontWeight: "600", marginBottom: 8 },
  reviewHint: { fontSize: 13, color: "#777", marginTop: 16, lineHeight: 19 },

  cameraContainer: { flex: 1, backgroundColor: "#000" },

  overlay: { ...StyleSheet.absoluteFillObject, alignItems: "center", justifyContent: "center" },
  guide: { alignItems: "center", opacity: 0.85 },
  guideHead: {
    width: 46,
    height: 46,
    borderRadius: 23,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.9)",
    borderStyle: "dashed",
  },
  guideTorso: {
    width: 128,
    height: 150,
    borderRadius: 20,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.9)",
    borderStyle: "dashed",
    marginTop: 6,
  },
  guideLegs: { flexDirection: "row", marginTop: 6 },
  guideLeg: {
    width: 48,
    height: 170,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.9)",
    borderStyle: "dashed",
    marginHorizontal: 6,
  },
  overlayHint: {
    color: "#fff",
    fontSize: 13,
    textAlign: "center",
    marginTop: 22,
    paddingHorizontal: 40,
    lineHeight: 19,
  },

  modeSwitch: {
    position: "absolute",
    top: 20,
    alignSelf: "center",
    flexDirection: "row",
    backgroundColor: "rgba(0,0,0,0.45)",
    borderRadius: 10,
    padding: 4,
  },
  modeOption: { paddingVertical: 8, paddingHorizontal: 20, borderRadius: 8 },
  modeOptionActive: { backgroundColor: "#fff" },
  modeText: { color: "#fff", fontWeight: "600", fontSize: 13 },
  modeTextActive: { color: "#111" },

  recordingBadge: {
    position: "absolute",
    top: 74,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.55)",
    borderRadius: 20,
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  calibrationBanner: {
    position: "absolute",
    bottom: 130,
    left: 20,
    right: 20,
    backgroundColor: "rgba(0,0,0,0.6)",
    borderRadius: 10,
    padding: 12,
  },
  calibrationText: { color: "#fff", fontSize: 12, lineHeight: 17, textAlign: "center" },

  recordingDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#e33", marginRight: 8 },
  recordingText: { color: "#fff", fontSize: 12, fontWeight: "600" },

  controls: {
    position: "absolute",
    bottom: 40,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
    paddingHorizontal: 20,
  },
  flipButton: {
    width: 64,
    paddingVertical: 10,
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.45)",
    borderRadius: 8,
  },
  flipButtonSpacer: { width: 64 },
  timerButtonBlocked: { opacity: 0.45 },

  stepBanner: {
    position: "absolute",
    top: 74,
    alignSelf: "center",
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.5)",
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
  turnCaption: { fontSize: 17, fontWeight: "600", textAlign: "center", marginTop: 16 },
  stepText: { color: "#fff", fontSize: 14, fontWeight: "700" },
  stepSubText: { color: "#ddd", fontSize: 11, marginTop: 2 },

  countdownOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  countdownNumber: { color: "#fff", fontSize: 120, fontWeight: "700" },
  countdownHint: { color: "#fff", fontSize: 14, marginTop: 8 },
  flipText: { color: "#fff", fontWeight: "600", fontSize: 13 },

  shutter: {
    width: 74,
    height: 74,
    borderRadius: 37,
    borderWidth: 4,
    borderColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  shutterInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#fff" },
  shutterRecord: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#e33" },
  shutterStop: { width: 30, height: 30, borderRadius: 5, backgroundColor: "#e33" },
});
