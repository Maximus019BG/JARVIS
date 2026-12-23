"use client";

import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";
import { bounds, triangles, type BuiltModel } from "~/lib/model3d";

function meshOf(positions: Float32Array, material: THREE.Material): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

/** The solid, as a binary STL the browser downloads. */
export function downloadStl(built: BuiltModel, name: string) {
  if (!built.solid) return;
  const mesh = meshOf(triangles(built.solid), new THREE.MeshBasicMaterial());
  const data = new STLExporter().parse(mesh, { binary: true }) as DataView;
  const url = URL.createObjectURL(new Blob([data.buffer as ArrayBuffer], { type: "model/stl" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: `${name || "model"}.stl` });
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Orbit view of the solid (Z up). Guessed steps are outlined over it in amber, so a guess never
 * reads as a measurement.
 */
export function Model3dViewer({ built }: { built: BuiltModel }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = host.current;
    if (!element || !built.solid) return;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100_000);
    camera.up.set(0, 0, 1);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    // CSS sizes the canvas; setSize(…, false) below only sets its pixel buffer. Letting three set
    // the style width too feeds back through the ResizeObserver and stretches the grid column.
    renderer.domElement.className = "block h-full w-full";
    element.appendChild(renderer.domElement);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x404040, 2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.position.set(1, -2, 3);
    scene.add(sun);

    const solid = meshOf(
      triangles(built.solid),
      new THREE.MeshStandardMaterial({ color: 0x4fb3a0, metalness: 0.1, roughness: 0.6, side: THREE.DoubleSide }),
    );
    scene.add(solid);
    // Guesses as amber outlines, not filled shapes: a guessed main body would otherwise hide
    // everything inside it.
    const guessMaterial = new THREE.LineBasicMaterial({ color: 0xf5b041 });
    for (const guess of built.guessed) {
      const shape = meshOf(triangles(guess), guessMaterial);
      scene.add(new THREE.LineSegments(new THREE.EdgesGeometry(shape.geometry, 20), guessMaterial));
      shape.geometry.dispose();
    }

    // Frame the whole object, and lay a grid on the ground under it.
    const [min, max] = bounds(built.solid);
    const centre = new THREE.Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1);
    const grid = new THREE.GridHelper(size * 3, 30, 0x555555, 0x333333);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(centre.x, centre.y, min[2]);
    scene.add(grid);
    camera.position.set(centre.x + size * 1.4, centre.y - size * 1.8, centre.z + size * 1.2);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(centre);
    controls.update();

    const resize = () => {
      const { clientWidth: width, clientHeight: height } = element;
      renderer.setSize(width, height, false);
      camera.aspect = width / Math.max(height, 1);
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    renderer.setAnimationLoop(() => renderer.render(scene, camera));

    return () => {
      renderer.setAnimationLoop(null);
      observer.disconnect();
      controls.dispose();
      scene.traverse((object) => {
        if ("geometry" in object && object.geometry instanceof THREE.BufferGeometry) object.geometry.dispose();
      });
      renderer.dispose();
      element.removeChild(renderer.domElement);
    };
  }, [built]);

  return <div ref={host} className="h-[420px] w-full min-w-0 touch-none overflow-hidden" aria-label="3D model view, drag to orbit" />;
}
