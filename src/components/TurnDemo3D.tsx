import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { GLView, type ExpoWebGLRenderingContext } from "expo-gl";
import { Renderer, loadAsync } from "expo-three";
import * as THREE from "three";
import { PERSON_MODEL } from "./personModel";

/**
 * A small 3D figure that turns 90° to show what "turn to your side" means.
 *
 * Entirely self-contained: it knows nothing about the camera or pose pipeline,
 * and is purely decorative. If anything about GL initialisation fails it
 * renders a static instruction instead — this must never be able to block
 * someone from finishing a measurement.
 */

const TURN_MS = 1800;
const HOLD_MS = 900;
const CYCLE_MS = TURN_MS + HOLD_MS + TURN_MS + HOLD_MS;

/** If GL hasn't produced a context by now, assume it isn't going to. */
const INIT_TIMEOUT_MS = 4000;

/** Standard ease-in-out cubic. */
function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Y rotation in degrees at a given point in the loop: 0 -> 90 -> hold -> back. */
function angleAt(elapsed: number): number {
  const t = elapsed % CYCLE_MS;
  if (t < TURN_MS) return easeInOut(t / TURN_MS) * 90;
  if (t < TURN_MS + HOLD_MS) return 90;
  if (t < TURN_MS + HOLD_MS + TURN_MS) {
    return 90 - easeInOut((t - TURN_MS - HOLD_MS) / TURN_MS) * 90;
  }
  return 0;
}

/**
 * Blocky stand-in figure, used when no .glb is bundled.
 *
 * The torso is deliberately much wider than it is deep — that difference is the
 * entire point of the side photo, so the shape itself communicates why the turn
 * matters.
 */
function buildProceduralPerson(): THREE.Group {
  const group = new THREE.Group();
  const skin = new THREE.MeshLambertMaterial({ color: 0x8d95a3 });
  const cloth = new THREE.MeshLambertMaterial({ color: 0x4a5261 });

  const add = (geometry: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z = 0) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    group.add(mesh);
    return mesh;
  };

  add(new THREE.SphereGeometry(0.13, 20, 16), skin, 0, 1.62);
  // Wide but shallow: width 0.42, depth 0.22.
  add(new THREE.BoxGeometry(0.42, 0.62, 0.22), cloth, 0, 1.18);
  add(new THREE.BoxGeometry(0.1, 0.52, 0.12), skin, -0.28, 1.16);
  add(new THREE.BoxGeometry(0.1, 0.52, 0.12), skin, 0.28, 1.16);
  add(new THREE.BoxGeometry(0.15, 0.68, 0.16), cloth, -0.11, 0.52);
  add(new THREE.BoxGeometry(0.15, 0.68, 0.16), cloth, 0.11, 0.52);

  return group;
}

/** Scales and centres an arbitrary loaded model to roughly the same framing. */
function normaliseModel(object: THREE.Object3D): THREE.Group {
  const group = new THREE.Group();
  const box = new THREE.Box3().setFromObject(object);
  const size = new THREE.Vector3();
  const centre = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(centre);

  const height = size.y || 1;
  const scale = 1.75 / height; // target roughly human height in scene units
  object.scale.setScalar(scale);
  // Recentre horizontally and sit the feet on y = 0.
  object.position.set(-centre.x * scale, -box.min.y * scale, -centre.z * scale);
  group.add(object);
  return group;
}

export default function TurnDemo3D({ height = 240 }: { height?: number }) {
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const frameRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, []);

  // Underpowered or GL-less devices may simply never call onContextCreate.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (mountedRef.current && !ready) setFailed(true);
    }, INIT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [ready]);

  const onContextCreate = useCallback(async (gl: ExpoWebGLRenderingContext) => {
    try {
      const width = gl.drawingBufferWidth;
      const bufferHeight = gl.drawingBufferHeight;

      const renderer = new Renderer({ gl });
      renderer.setSize(width, bufferHeight);
      renderer.setClearColor(0xf5f5f5, 1);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(42, width / bufferHeight, 0.1, 100);
      camera.position.set(0, 1.05, 3.4);
      camera.lookAt(0, 0.95, 0);

      scene.add(new THREE.AmbientLight(0xffffff, 1.6));
      const key = new THREE.DirectionalLight(0xffffff, 2.2);
      key.position.set(2, 4, 3);
      scene.add(key);

      let figure: THREE.Group;
      if (PERSON_MODEL !== null) {
        try {
          const loaded = await loadAsync(PERSON_MODEL);
          // GLTF/GLB comes back wrapped; other formats return the object itself.
          const object = (loaded as { scene?: THREE.Object3D }).scene ?? (loaded as THREE.Object3D);
          figure = normaliseModel(object);
        } catch {
          // A bad or missing model is not a reason to show nothing.
          figure = buildProceduralPerson();
        }
      } else {
        figure = buildProceduralPerson();
      }
      scene.add(figure);

      if (mountedRef.current) setReady(true);

      const started = Date.now();
      const render = () => {
        if (!mountedRef.current) return;
        frameRef.current = requestAnimationFrame(render);
        figure.rotation.y = THREE.MathUtils.degToRad(angleAt(Date.now() - started));
        renderer.render(scene, camera);
        gl.endFrameEXP();
      };
      render();
    } catch {
      if (mountedRef.current) setFailed(true);
    }
  }, []);

  if (failed) {
    // Static fallback: no GL, no asset, nothing that can fail.
    return (
      <View style={[styles.fallback, { height }]}>
        <View style={styles.fallbackFigures}>
          <View style={styles.fallbackFront} />
          <Text style={styles.fallbackArrow}>›</Text>
          <View style={styles.fallbackSide} />
        </View>
        <Text style={styles.fallbackText}>Turn 90° so your side is facing the camera</Text>
      </View>
    );
  }

  return (
    <View style={[styles.canvasWrap, { height }]}>
      <GLView style={StyleSheet.absoluteFill} onContextCreate={onContextCreate} />
    </View>
  );
}

const styles = StyleSheet.create({
  canvasWrap: { width: "100%", borderRadius: 12, overflow: "hidden", backgroundColor: "#f5f5f5" },

  fallback: {
    width: "100%",
    borderRadius: 12,
    backgroundColor: "#f5f5f5",
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  fallbackFigures: { flexDirection: "row", alignItems: "center" },
  // Wide vs narrow rectangles stand in for front vs side profile.
  fallbackFront: { width: 46, height: 96, borderRadius: 10, backgroundColor: "#4a5261" },
  fallbackArrow: { fontSize: 34, color: "#888", marginHorizontal: 18 },
  fallbackSide: { width: 22, height: 96, borderRadius: 8, backgroundColor: "#4a5261" },
  fallbackText: { marginTop: 14, fontSize: 13, color: "#555", textAlign: "center" },
});
