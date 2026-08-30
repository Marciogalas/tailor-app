import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import { CameraView, useCameraPermissions, useMicrophonePermissions } from "expo-camera";
import type { CameraType } from "expo-camera";
import { Directory, File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";
import { getPoseProvider } from "../services/poseDetection";
import { ALIGNMENT_MAX_WIDTH, toAnalysisDataUri } from "../services/pose/prepareImage";
import {
  evaluateAlignment,
  ALIGNMENT_COLORS,
  UNKNOWN_ALIGNMENT,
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
 * Absolute ceiling on the save step, covering both photos plus overhead.
 *
 * analyzeMeasurement has its own internal timeouts, but a try/finally cannot
 * rescue a promise that never settles at all — only a race can. This is the
 * guarantee that "Saving..." always ends, whatever happens underneath.
 *
 * Must stay LARGER than the sum of the inner budgets (a 60s cold-start front
 * photo plus a 20s side photo), or this fires first and masks the more specific
 * error the inner layers would have produced.
 */
const SAVE_DEADLINE_MS = 120_000;

/**
 * Blocked capture attempts before the "continue anyway" escape hatch appears.
 *
 * The gate is strict on purpose, but it cannot be absolute: a small room, a
 * phone that cannot be propped far enough back, or a ceiling too low to fit a
 * standing adult are all real situations where no amount of shuffling produces a
 * green state. Without a way out the feature would simply be unusable for those
 * people. Three attempts is enough to be sure they are stuck rather than mid-
 * adjustment, and the way out stays a deliberate, labelled choice.
 */
const MAX_BLOCKED_ATTEMPTS = 3;

/**
 * How long the pose must hold green before the countdown starts on its own.
 *
 * DERIVED from the poll interval, deliberately — it must outlast it. A single
 * green sample can land while someone is still moving, passing through the right
 * position rather than settling into it, and the point of the hold is to make a
 * second sample agree before committing.
 *
 * A flat 1s (the first value tried) could not do that: alignment only updates
 * every ALIGNMENT_POLL_MS, so a 1s hold expires in the gap between two samples
 * and confirms nothing — it just delays acting on the same single reading. The
 * hold has to span a sample to mean anything, hence poll interval plus a margin.
 *
 * If ALIGNMENT_POLL_MS ever changes, this follows it rather than silently
 * becoming decorative again.
 */
const AUTO_START_HOLD_MS = ALIGNMENT_POLL_MS + 300;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Analysis did not finish within ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * Figure geometry. Declared as constants because the landmark markers are
 * positioned from these offsets — hard-coding both would let them drift apart.
 */
const HEAD_SIZE = 46;
const TORSO_W = 128;
const TORSO_H = 150;
const LEG_H = 170;
const GAP = 6;

/** Vertical offset of each labelled landmark from the top of the figure. */
const MARK_HEAD = 0;
const MARK_SHOULDERS = HEAD_SIZE + GAP;
const MARK_HIPS = MARK_SHOULDERS + TORSO_H;
const MARK_FEET = MARK_HIPS + GAP + LEG_H;
const FIGURE_HEIGHT = MARK_FEET;

/** Outline thickness. Heavy enough to read over a noisy camera feed. */
const STROKE = 5;
/** Dark backing drawn behind every stroke so it survives a light background. */
const HALO_COLOR = "rgba(0,0,0,0.55)";

/**
 * One outline shape, drawn twice: a slightly larger dark copy behind, then the
 * coloured stroke on top.
 *
 * The halo is what makes this legible in a real room — a bare bright stroke
 * disappears against a white wall or a pale shirt, and a bare dark stroke
 * disappears against shadow. The pair always has one visible edge.
 */
function GuideShape({
  shape,
  color,
}: {
  shape: StyleProp<ViewStyle>;
  color: string;
}) {
  return (
    <View>
      <View
        style={[
          shape,
          styles.halo,
          { borderWidth: STROKE + 2, borderColor: HALO_COLOR },
        ]}
      />
      <View style={[shape, { borderWidth: STROKE, borderColor: color }]} />
    </View>
  );
}

/** A tick and label naming which body landmark a part of the outline is. */
function GuideMarker({ top, label, color }: { top: number; label: string; color: string }) {
  return (
    <View style={[styles.marker, { top: top - 8 }]} pointerEvents="none">
      <View style={[styles.markerTick, { backgroundColor: color }]} />
      <Text style={styles.markerLabel}>{label}</Text>
    </View>
  );
}

/**
 * Body outline drawn over the live preview so the customer knows where to
 * stand. Plain Views rather than SVG to avoid pulling in another dependency.
 * The outline colour is the alignment signal: red / yellow / green.
 *
 * Purely presentational — it renders what evaluateAlignment() decided and has
 * no say in what counts as correctly positioned.
 */
function SilhouetteOverlay({
  mode,
  alignment,
  facing,
  autoStartPending,
}: {
  mode: CaptureMode;
  alignment: AlignmentResult;
  facing: CaptureFacing;
  /** Green is being held and the timer is about to auto-start. */
  autoStartPending: boolean;
}) {
  const color = ALIGNMENT_COLORS[alignment.state];
  const pulse = useRef(new Animated.Value(1)).current;

  // Gentle breathing to draw the eye to the outline — but held steady once the
  // pose is good, so movement always means "something still needs adjusting".
  useEffect(() => {
    if (alignment.state === "green") {
      pulse.stopAnimation();
      pulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.72, duration: 1100, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 1100, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [alignment.state, pulse]);

  return (
    <View style={styles.overlay} pointerEvents="none">
      <Animated.View style={[styles.figure, { opacity: pulse }]}>
        <GuideShape shape={styles.guideHead} color={color} />
        <GuideShape shape={styles.guideTorso} color={color} />
        <View style={styles.guideLegs}>
          <GuideShape shape={styles.guideLeg} color={color} />
          <GuideShape shape={styles.guideLeg} color={color} />
        </View>

        {/* Named landmarks, so the shape reads as a body rather than a blob. */}
        <GuideMarker top={MARK_HEAD} label="Head" color={color} />
        <GuideMarker top={MARK_SHOULDERS} label="Shoulders" color={color} />
        <GuideMarker top={MARK_HIPS} label="Hips" color={color} />
        <GuideMarker top={MARK_FEET} label="Feet" color={color} />
      </Animated.View>

      <View style={[styles.hintPill, autoStartPending && { borderWidth: 2, borderColor: color }]}>
        {/* The title names the KIND of problem, so "Lighting is too low" can't
            be mistaken for one more variation on "move about a bit". Lighting
            gets its own tint because it is the one problem the customer cannot
            solve by repositioning.

            While green is being held it is replaced by the auto-start notice, so
            the countdown never appears to begin out of nowhere — the person is
            metres from the screen and did not tap anything. */}
        {autoStartPending ? (
          <Text style={[styles.overlayTitle, { color }]}>Hold still — starting…</Text>
        ) : alignment.title ? (
          <Text
            style={[
              styles.overlayTitle,
              { color: alignment.reason === "lighting" ? "#ffd129" : color },
            ]}
          >
            {alignment.title}
          </Text>
        ) : null}
        <Text style={styles.overlayHint}>
          {alignment.state === "unknown"
            ? mode === "video"
              ? "Stand inside the outline, then turn slowly through a full circle.\n" +
                "Position checking isn't available in Live scan — line yourself up carefully."
              : facing === "side"
                ? "Turn 90° so your side faces the camera, arms hanging naturally."
                : "Stand inside the outline, arms slightly away from your body."
            : alignment.hint}
        </Text>
      </View>
    </View>
  );
}

export default function CameraMeasurementScreen({ navigation }: Props) {
  // --- TEMPORARY DIAGNOSTICS (remove once the silent-sampling issue is closed) --
  // Fires on the first render, before any effect, permission check or early
  // return — so if this line is absent from Metro, the problem is that the
  // terminal is not receiving this session's logs at all, not anything below.
  // Ref-gated so it prints once rather than on every alignment update.
  const loggedMount = useRef(false);
  if (!loggedMount.current) {
    loggedMount.current = true;
    console.log("### LIVE SCAN SCREEN MOUNTED ###");
  }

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
  const [alignment, setAlignment] = useState<AlignmentResult>(UNKNOWN_ALIGNMENT);
  const [countdown, setCountdown] = useState<number | null>(null);
  // Capture attempts refused by the alignment gate for the CURRENT step. Drives
  // the escape hatch; reset whenever the step changes.
  const [blockedAttempts, setBlockedAttempts] = useState(0);
  // Set only by the customer, via the escape hatch. Persists across both photos
  // of one session: a room too small to frame a whole body is too small for the
  // front shot and the side shot alike, so making them fail three more times
  // between steps would be pure friction. Cleared when a new session starts.
  const [gateOverridden, setGateOverridden] = useState(false);
  // Whether anything in this session was actually captured out of position, as
  // opposed to merely being permitted to be. Recorded on the saved measurement.
  const overrodeAtCapture = useRef(false);
  // Whether the pose was green when recordAsync started. See handleStartRecording
  // for why this is the strongest claim a recording can make.
  const recordingStartedAligned = useRef(false);
  // Whether an automatic countdown start is allowed right now. Cleared the
  // moment any countdown begins, so one capture attempt can only auto-start
  // once; see the re-arming effects below for what brings it back.
  const [autoStartArmed, setAutoStartArmed] = useState(true);
  // Green is currently being held and the countdown is about to fire.
  const [autoStartPending, setAutoStartPending] = useState(false);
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
  // Both steps run the same gate; only the facing they demand differs.
  const captureFacing: CaptureFacing = step === 2 ? "side" : "front";

  // --- Capture gate ------------------------------------------------------
  //
  // Without a pose provider there is no alignment signal at all, so there is
  // nothing to gate on and blocking would strand the camera on a judgement it
  // can never make. That is the one case where capture stays open.
  const poseAvailable = getPoseProvider() !== null;
  // Live scan cannot be gated at all: alignment sampling needs takePictureAsync,
  // which does not work while the camera is configured for video (see the
  // sampling effect). With no pose signal there is nothing to judge, so gating
  // would refuse every recording forever — which is exactly what it did.
  const alignmentAvailable = poseAvailable && mode !== "video";
  const gateActive = alignmentAvailable && !gateOverridden;
  const isAligned = alignment.state === "green";
  /** True when the gate is refusing capture right now. */
  const captureBlocked = gateActive && !isAligned;
  const escapeHatchOffered = gateActive && blockedAttempts >= MAX_BLOCKED_ATTEMPTS;

  // Each photo is framed separately, so a clean slate of attempts per step. The
  // override itself deliberately survives — see where it is declared.
  useEffect(() => {
    setBlockedAttempts(0);
  }, [step, mode]);

  /**
   * Refuses a capture and explains why.
   *
   * Also counts towards the escape hatch, which is why the shutter stays
   * tappable while greyed out rather than being `disabled`: a truly disabled
   * button swallows the tap, so it could neither explain itself nor ever let
   * someone genuinely stuck reach the way out.
   */
  const refuseCapture = useCallback(() => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    setBlockedAttempts((count) => count + 1);
    Alert.alert(
      alignment.title || "Not in position yet",
      alignment.state === "unknown"
        ? "Still checking your position — hold still for a moment and try again."
        : `${alignment.hint}\n\nPhotos taken out of position produce measurements based on ` +
          "assumptions rather than on your body.",
      [{ text: "OK" }]
    );
  }, [alignment]);

  /**
   * The gate, reachable from the capture handlers without becoming a dependency
   * of them.
   *
   * This has to be a ref. The countdown effect depends on handleTakePhoto, so if
   * the gate entered that callback's dependency list its identity would change
   * on every alignment sample (~1.5s) — tearing down and recreating the one-
   * second countdown timer each time, which stalls the countdown outright.
   */
  const gateRef = useRef({ active: false, blocked: false, aligned: false, refuse: () => {} });
  useEffect(() => {
    gateRef.current = {
      active: gateActive,
      blocked: captureBlocked,
      aligned: isAligned,
      refuse: refuseCapture,
    };
  }, [gateActive, captureBlocked, isAligned, refuseCapture]);

  const handleUseAnyway = useCallback(() => {
    Alert.alert(
      "Continue with reduced accuracy?",
      "Your whole body isn't clearly in frame, so parts of the measurement will " +
        "be assumed rather than measured — chest, waist and hip especially. The " +
        "record will be marked accordingly.\n\nOnly do this if your room genuinely " +
        "can't fit you in shot.",
      [
        { text: "Keep trying", style: "cancel" },
        { text: "Continue anyway", onPress: () => setGateOverridden(true) },
      ]
    );
  }, []);

  // Ask for camera access as soon as the screen opens — but never before height
  // is on file, or we would prompt for a permission the user cannot yet use.
  useEffect(() => {
    // --- TEMPORARY DIAGNOSTICS ---
    console.log(
      `### PERMISSION STATE: camera=${cameraPermission ? (cameraPermission.granted ? "GRANTED" : "denied") : "loading"}` +
        `, heightCm=${customer.heightCm ?? "MISSING"}, poseProvider=${getPoseProvider() ? "registered" : "NONE"} ###`
    );
    if (!customer.heightCm) return;
    if (cameraPermission && !cameraPermission.granted && cameraPermission.canAskAgain) {
      void requestCameraPermission();
    }
  }, [customer.heightCm, cameraPermission, requestCameraPermission]);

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

    // The single enforcement point for the alignment gate on stills. Both the
    // shutter and the self-timer land here, and it applies identically to the
    // front photo and the side photo — `captureFacing` is what differs, not the
    // strictness. A photo taken out of position does not fail loudly; it quietly
    // produces measurements built on assumed body depth.
    if (gateRef.current.blocked) {
      gateRef.current.refuse();
      return;
    }
    // Permitted while out of position: only possible via the escape hatch, and
    // the record must say so.
    if (!gateRef.current.aligned) overrodeAtCapture.current = true;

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

    // Live scan is gated on the same terms as a still.
    //
    // Note what this can and cannot promise. Alignment sampling calls
    // takePictureAsync, which cannot run while recordAsync holds the capture
    // session — so there is no pose signal DURING a recording, and "was the pose
    // ever green mid-clip" is not a question this camera stack can answer. What
    // is enforced is the pose at the moment recording starts, which is recorded
    // on the clip so a scan begun out of position can never be treated as clean.
    if (gateRef.current.blocked) {
      gateRef.current.refuse();
      return;
    }
    if (!gateRef.current.aligned) overrodeAtCapture.current = true;
    recordingStartedAligned.current = gateRef.current.aligned;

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

    // Alignment sampling is IMPOSSIBLE while CameraView is in video mode.
    //
    // Sampling calls takePictureAsync, and in video mode expo-camera adds an
    // AVCaptureMovieFileOutput to the session and switches it to a video preset
    // (CameraSessionManager.setCameraMode). Still capture then fails inside
    // AVFoundation on every single attempt, surfacing as "Image could not be
    // captured" — the delegate error path in CameraPhotoCapture.swift, which is
    // a DIFFERENT exception from both the concurrent-capture guard and the
    // not-ready guard. So this is not a race and not a readiness problem: still
    // capture simply does not work in this mode, and retrying it faster or
    // slower cannot help.
    //
    // Left unguarded it produced a failing capture every 1.5s forever, each one
    // swallowed silently, which is what left the gate stuck on "unknown" and the
    // record button permanently refusing.
    if (mode === "video") {
      console.log("### SAMPLING NOT STARTED: video mode — takePictureAsync cannot run here ###");
      return;
    }

    // --- TEMPORARY DIAGNOSTICS ---
    // Every guard below can stop sampling SILENTLY, which is indistinguishable
    // from "the effect never ran" in the terminal. Name whichever one fires.
    if (!customer.heightCm) {
      console.log("### SAMPLING NOT STARTED: no customer height on file ###");
      return;
    }
    if (captured || isRecording || isBusy || inQuietWindow || showTurnDemo) {
      console.log(
        `### SAMPLING NOT STARTED: captured=${Boolean(captured)} recording=${isRecording} ` +
          `busy=${isBusy} quietWindow=${inQuietWindow} turnDemo=${showTurnDemo} ###`
      );
      return;
    }
    const provider = getPoseProvider();
    if (!provider) {
      console.log("### SAMPLING NOT STARTED: no pose provider registered ###");
      return;
    }
    console.log(`### SAMPLING LOOP STARTED (provider=${provider.name}, every ${ALIGNMENT_POLL_MS}ms) ###`);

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
        if (!cancelled) {
          const verdict = evaluateAlignment(detection, captureFacing);
          // --- TEMPORARY DIAGNOSTICS ---
          // Distinguishes "detection returned no person" (a real red verdict)
          // from "detection threw", which the catch below now also reports.
          const marks = detection?.landmarks;
          const conf = marks
            ? ["nose", "leftShoulder", "leftHip", "leftAnkle"]
                .map((n) => (marks[n as keyof typeof marks]?.visibility ?? 0).toFixed(2))
                .join("/")
            : "-";
          console.log(
            `### SAMPLE OK: pose=${detection ? "found" : "NONE"} -> ${verdict.state}/${verdict.reason}` +
              ` conf(nose/sh/hip/ank)=${conf} hint="${verdict.hint}" ###`
          );
          setAlignment(verdict);
        }
      } catch (error) {
        // --- TEMPORARY DIAGNOSTICS ---
        // This catch was previously EMPTY. Every failing sample — a WebView that
        // never became ready, a detect timeout, an image-manipulation error —
        // was swallowed with no output at all, which is why standing in frame
        // produced total silence while the gate stayed stuck on "unknown".
        console.log(`### SAMPLE FAILED: ${String(error)} ###`);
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
    // `mode` is a dependency now: switching between Photo and Live scan has to
    // start or stop sampling, since it decides whether stills can be taken.
  }, [customer.heightCm, mode, captured, isRecording, isBusy, countdown, captureFacing, showTurnDemo]);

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
  // capturing a photo that analysis would quietly measure against assumptions.
  // Skipped once the gate is overridden — the customer has already said the
  // green state is out of reach in their room, so cancelling on them repeatedly
  // would just be the block they explicitly opted out of.
  useEffect(() => {
    if (countdown === null || !gateActive) return;
    if (alignment.state !== "green") {
      setCountdown(null);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      Alert.alert(
        alignment.title ? `Timer cancelled — ${alignment.title.toLowerCase()}` : "Timer cancelled",
        alignment.hint || "Your position changed before the photo was taken."
      );
    }
  }, [alignment, countdown, gateActive]);

  /**
   * The timer refuses to start out of position, on both steps.
   *
   * Previously this also accepted "unknown", so a timer could be started before
   * any sample had landed and fire 15 seconds later against a pose nobody had
   * ever checked. With the escape hatch in place, blocking on unknown no longer
   * risks a permanently dead button.
   */
  const canStartTimer = !captureBlocked;

  const handleStartTimer = useCallback(() => {
    if (captureBlocked) {
      refuseCapture();
      return;
    }
    // Disarm here rather than in the auto-start effect, so that a MANUAL start
    // also consumes the attempt. Otherwise cancelling a manually started
    // countdown while still stood in position would be immediately overridden by
    // an automatic one, and the cancel would look broken.
    setAutoStartArmed(false);
    setCountdown(COUNTDOWN_SECONDS);
  }, [captureBlocked, refuseCapture]);

  /**
   * Lets the auto-start effect below call the timer without taking it as a
   * dependency.
   *
   * handleStartTimer's identity changes on every alignment sample (~1.5s),
   * because refuseCapture closes over `alignment`. Depending on it directly
   * would tear down and restart the hold on each sample — and since the hold is
   * deliberately LONGER than the sampling interval, it would never once elapse.
   * Same reasoning as gateRef above.
   */
  const startTimerRef = useRef(handleStartTimer);
  useEffect(() => {
    startTimerRef.current = handleStartTimer;
  }, [handleStartTimer]);

  /**
   * Auto-start: a countdown begins on its own once the pose holds green.
   *
   * Deliberately EDGE-triggered, not level-triggered. Arming is cleared when a
   * countdown starts and only restored by the effects below, so a person stood
   * correctly in frame gets exactly one automatic countdown per capture attempt
   * rather than a fresh one the instant they cancel.
   *
   * Note this keys off `isAligned`, a boolean, not the `alignment` object. The
   * object is replaced on every sample even when the verdict is unchanged, which
   * would reset the hold each time; the boolean only changes when the verdict
   * does, so the hold measures genuinely continuous green.
   */
  const autoStartEligible =
    isAligned &&
    autoStartArmed &&
    countdown === null &&
    !captured &&
    !isBusy &&
    !isRecording &&
    !showTurnDemo;

  useEffect(() => {
    if (!autoStartEligible) {
      setAutoStartPending(false);
      return;
    }
    setAutoStartPending(true);
    const timer = setTimeout(() => {
      setAutoStartPending(false);
      startTimerRef.current();
    }, AUTO_START_HOLD_MS);
    return () => {
      clearTimeout(timer);
      setAutoStartPending(false);
    };
  }, [autoStartEligible]);

  // Re-arm when the pose leaves green. This is what makes the trigger an edge:
  // a fresh countdown needs a fresh arrival at green, so cancelling one while
  // still in position does not immediately start another.
  useEffect(() => {
    if (!isAligned) setAutoStartArmed(true);
  }, [isAligned]);

  // Re-arm when a new capture attempt begins — a retake, or moving from the
  // front photo to the side photo. Without this, someone who is still green
  // from the previous shot would have to step out of frame and back to get
  // another automatic countdown.
  useEffect(() => {
    if (!captured) setAutoStartArmed(true);
  }, [captured, step, mode]);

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

    // A live scan begun out of position is not usable evidence of anything. It
    // cannot be salvaged after the fact either — there is no pose signal during
    // a recording to fall back on — so it is refused here rather than saved as a
    // clip that looks as good as any other in history.
    // Only when the gate could actually judge. In practice this is now always
    // false for video: alignment cannot be sampled in video mode at all, so
    // `active` is false there and no recording is ever refused on pose grounds.
    // Kept as a backstop in case sampling becomes possible during recording —
    // refusing on a judgement we never made would just block every scan.
    if (captured.mode === "video" && gateRef.current.active && !recordingStartedAligned.current) {
      Alert.alert(
        "Scan not usable",
        "You weren't fully in frame when this recording started, so it can't be " +
          "used for measurements. Record it again once the outline turns green.",
        [{ text: "Record again", onPress: () => setCaptured(null) }]
      );
      return;
    }

    // Step 1 of a photo capture: bank the front shot and move on to the side
    // profile. Nothing is written to history until both are in hand.
    if (captured.mode === "photo" && !frontUri) {
      setIsBusy(true);
      try {
        console.log("[capture] front photo confirmed, persisting");
        const persisted = await persistMedia(captured.uri, `${sessionId}-front`, "photo");
        setFrontUri(persisted);
        setCaptured(null);
        setAlignment(UNKNOWN_ALIGNMENT);
        setShowTurnDemo(true);
      } finally {
        // Released unconditionally: a throw here would otherwise strand the
        // button on "Saving..." with no way out.
        setIsBusy(false);
      }
      return;
    }

    setIsBusy(true);

    const id = sessionId;
    const source: MeasurementSource = captured.mode === "photo" ? "camera-photo" : "camera-video";
    const profile = getCustomer();

    // Everything from here to the finally is wrapped: this whole stretch used to
    // be a straight line of awaits with setIsBusy(false) only at the end, so any
    // throw left the button reading "Saving..." forever and the record stuck at
    // pending-analysis. The UI state must be released no matter what happens.
    let outcome: Awaited<ReturnType<typeof analyzeMeasurement>>;
    try {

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
    console.log(`[capture] side photo confirmed; record ${id} created (pending)`);
    addMeasurement(record);

      // Photos -> pose landmarks + silhouettes -> cm, calibrated against height.
      console.log("[capture] analysis started");
      outcome = await withDeadline(
        analyzeMeasurement({
          frontMediaUri,
          sideMediaUri,
          source,
          customerHeightCm: profile.heightCm,
        }),
        SAVE_DEADLINE_MS
      );
      console.log(`[capture] analysis result: ${outcome.kind}`);
    } catch (error) {
      // analyzeMeasurement is meant to be total, but a bug in it must not strand
      // the record at "pending" with no explanation.
      console.log(`[capture] analysis threw: ${String(error)}`);
      outcome = {
        kind: "failed",
        reason: `Analysis stopped unexpectedly: ${String(error)}`,
      };
    } finally {
      setIsBusy(false);
    }

    // Captured past the alignment gate on purpose. Prepended rather than folded
    // into the existing disclaimer, so it survives whatever that text becomes.
    const overrideNote = overrodeAtCapture.current
      ? "Captured without full-body alignment (continued anyway) — accuracy is reduced. "
      : "";

    if (outcome.kind === "success") {
      updateMeasurement(id, {
        status: "complete",
        values: outcome.values,
        // Camera numbers are estimates; say so on the record itself.
        notes: `${overrideNote}Estimated from photo — verify before tailoring. ${outcome.warnings.join(" ")}`,
      });
    } else if (outcome.kind === "failed") {
      updateMeasurement(id, { status: "analysis-failed", notes: `${overrideNote}${outcome.reason}` });
    }

    console.log(`[capture] measurement ${id} saved`);
    setCaptured(null);
    // Start a fresh session so the next capture doesn't overwrite these files.
    setFrontUri(null);
    setShowTurnDemo(false);
    setSessionId(`m-${Date.now()}`);
    // The gate goes back up for the next measurement. An override is a decision
    // about one capture session, not a setting the customer has switched off.
    setGateOverridden(false);
    setBlockedAttempts(0);
    overrodeAtCapture.current = false;
    recordingStartedAligned.current = false;
    setAlignment(UNKNOWN_ALIGNMENT);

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
    // frontUri and sessionId were missing here: both are read above, and the
    // callback only saw fresh values because `captured` happens to change in the
    // same batch that sets them. Listed explicitly rather than left to that.
  }, [captured, isBusy, navigation, persistMedia, frontUri, sessionId]);

  // --- Height precondition -----------------------------------------------
  //
  // Deliberately ahead of the permission gates: pose landmarks are pixel
  // positions, so without a known real-world length there is nothing to scale
  // them by and the capture would be wasted. Reaching this screen without a
  // height should be rare (HomeScreen blocks it), but back-navigation and deep
  // links can still land here.

  if (!customer.heightCm) {
    return (
      <View style={styles.permissionContainer}>
        <Text style={styles.title}>Add your height first</Text>
        <Text style={styles.body}>
          We need your height to convert photos into accurate measurements. A
          photo only gives positions in pixels — your height is the known length
          that turns those into centimetres.
        </Text>
        <Pressable
          style={styles.button}
          onPress={() => navigation.navigate("CustomerProfile", { focusHeight: true })}
        >
          <Text style={styles.buttonText}>Add my height</Text>
        </Pressable>
        <Pressable
          style={styles.secondaryButton}
          onPress={() => navigation.navigate("NewMeasurement")}
        >
          <Text style={styles.secondaryButtonText}>Enter measurements manually instead</Text>
        </Pressable>
      </View>
    );
  }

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

          {/* Last point before this is written to history, so the reduced-accuracy
              path says so here too rather than only in the saved record. */}
          {gateOverridden ? (
            <View style={styles.reviewWarning}>
              <Text style={styles.reviewWarningText}>
                Taken without full-body alignment. Chest, waist and hip will be
                partly assumed rather than measured — treat them as rough.
              </Text>
            </View>
          ) : null}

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

      <SilhouetteOverlay
        mode={mode}
        alignment={alignment}
        facing={captureFacing}
        autoStartPending={autoStartPending}
      />

      {countdown !== null ? (
        <Pressable style={styles.countdownOverlay} onPress={() => setCountdown(null)}>
          <Text style={styles.countdownNumber}>{countdown}</Text>
          <Text style={styles.countdownHint}>Tap anywhere to cancel</Text>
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

      {/* Escape hatch. Appears only after MAX_BLOCKED_ATTEMPTS refusals, so it
          is never the path of least resistance — but once someone is genuinely
          stuck in a room that can't fit them, it is always reachable. */}
      {escapeHatchOffered && !captured && countdown === null ? (
        <Pressable style={styles.overrideButton} onPress={handleUseAnyway}>
          <Text style={styles.overrideText}>Continue anyway with reduced accuracy</Text>
          <Text style={styles.overrideSubText}>
            Use this only if your room can't fit your whole body in shot
          </Text>
        </Pressable>
      ) : null}

      {/* Confirmation that the gate is down, so "it let me through" is never a
          silent state the customer has to infer. */}
      {gateOverridden && !captured ? (
        <View style={styles.overrideBanner}>
          <Text style={styles.overrideBannerText}>
            Alignment check off — results will be marked as reduced accuracy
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

        {/* Greyed out when the gate is refusing, but deliberately still
            pressable: `disabled` would swallow the tap, so the button could
            neither say why it refused nor count towards the escape hatch. */}
        {mode === "photo" ? (
          <Pressable
            style={[styles.shutter, captureBlocked && styles.shutterBlocked]}
            onPress={() => void handleTakePhoto()}
            disabled={isBusy}
          >
            <View style={[styles.shutterInner, captureBlocked && styles.shutterInnerBlocked]} />
          </Pressable>
        ) : (
          <Pressable
            style={[styles.shutter, captureBlocked && !isRecording && styles.shutterBlocked]}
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
  reviewWarning: {
    marginTop: 16,
    backgroundColor: "#fff6d9",
    borderRadius: 10,
    borderLeftWidth: 4,
    borderLeftColor: "#e0a800",
    padding: 12,
  },
  reviewWarningText: { fontSize: 13, color: "#5c4600", lineHeight: 19, fontWeight: "600" },

  cameraContainer: { flex: 1, backgroundColor: "#000" },

  overlay: { ...StyleSheet.absoluteFillObject, alignItems: "center", justifyContent: "center" },

  figure: { alignItems: "center", height: FIGURE_HEIGHT, width: TORSO_W },

  // The dark backing copy: same shape, scaled marginally larger, sitting behind.
  halo: { position: "absolute", transform: [{ scale: 1.05 }] },

  guideHead: {
    width: HEAD_SIZE,
    height: HEAD_SIZE,
    borderRadius: HEAD_SIZE / 2,
    borderStyle: "dashed",
  },
  guideTorso: {
    width: TORSO_W,
    height: TORSO_H,
    borderRadius: 20,
    borderStyle: "dashed",
    marginTop: GAP,
  },
  guideLegs: { flexDirection: "row", marginTop: GAP },
  guideLeg: {
    width: 48,
    height: LEG_H,
    borderRadius: 16,
    borderStyle: "dashed",
    marginHorizontal: GAP,
  },

  // Landmark labels sit to the right of the figure, clear of the body outline.
  marker: { position: "absolute", left: TORSO_W - 10, flexDirection: "row", alignItems: "center" },
  markerTick: { width: 16, height: 2, borderRadius: 1 },
  markerLabel: {
    color: "#fff",
    fontSize: 11,
    fontWeight: "700",
    marginLeft: 6,
    // Dark pill keeps the label readable over a bright wall or patterned room.
    backgroundColor: "rgba(0,0,0,0.6)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: "hidden",
  },

  // Hint moved onto its own dark pill: white-on-camera was unreadable against
  // pale backgrounds, and tinting it with the alignment colour clashed with the
  // now much brighter outline.
  hintPill: {
    marginTop: 26,
    marginHorizontal: 28,
    backgroundColor: "rgba(0,0,0,0.62)",
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  overlayTitle: {
    fontSize: 15,
    fontWeight: "800",
    textAlign: "center",
    marginBottom: 3,
  },
  overlayHint: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "600",
    textAlign: "center",
    lineHeight: 20,
  },

  // Escape hatch, sat above the controls where it is reachable but not in the
  // way. Muted rather than styled as a primary action — it is the lesser path.
  overrideButton: {
    position: "absolute",
    bottom: 130,
    alignSelf: "center",
    marginHorizontal: 20,
    backgroundColor: "rgba(0,0,0,0.65)",
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.35)",
    paddingVertical: 10,
    paddingHorizontal: 16,
    alignItems: "center",
  },
  overrideText: { color: "#fff", fontWeight: "700", fontSize: 13 },
  overrideSubText: { color: "#ccc", fontSize: 11, marginTop: 3, textAlign: "center" },

  overrideBanner: {
    position: "absolute",
    bottom: 130,
    alignSelf: "center",
    marginHorizontal: 20,
    backgroundColor: "rgba(255,209,41,0.9)",
    borderRadius: 8,
    paddingVertical: 7,
    paddingHorizontal: 14,
  },
  overrideBannerText: { color: "#221a00", fontWeight: "700", fontSize: 12, textAlign: "center" },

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
  // Unmistakably inert: dimmed and drained of colour while the gate refuses.
  shutterBlocked: { borderColor: "rgba(255,255,255,0.35)" },
  shutterInnerBlocked: { backgroundColor: "rgba(255,255,255,0.3)" },
  shutterInner: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#fff" },
  shutterRecord: { width: 58, height: 58, borderRadius: 29, backgroundColor: "#e33" },
  shutterStop: { width: 30, height: 30, borderRadius: 5, backgroundColor: "#e33" },
});
