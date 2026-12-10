import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { BlueprintBoundsView, BlueprintCellCoordView, BlueprintPhaseView, VoxelCellView } from "@ludensagent/control-plane/api-types";
import { tr } from "@ludensagent/web/i18n";
import { isDarkTheme, observeTheme } from "../voxel-atlas/theme";
import { materialColor, type ColorMode, type VisibleBlueprintCell } from "./scene";

export function mountBlueprintViewport(host: HTMLElement, framing: HTMLElement, bounds: BlueprintBoundsView, onPick: (key: string | null) => void) {
  if (typeof WebGL2RenderingContext === "undefined") return null;
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const canvas = renderer.domElement;
  canvas.setAttribute("aria-label", tr("蓝图三维视图", "Blueprint 3D viewport"));
  const label = document.createElement("span");
  label.className = "bp-vantage-label";
  label.hidden = true;
  host.append(canvas, label);

  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 1000);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.minZoom = 0.05;
  controls.maxZoom = 100;
  const { min, max } = bounds;
  const size = new THREE.Vector3(max.x - min.x + 1, max.y - min.y + 1, max.z - min.z + 1);
  const center = size.clone().multiplyScalar(0.5);
  const diameter = Math.max(4, size.length() * 1.18);
  camera.far = Math.max(1000, diameter * 30);
  const light = new THREE.DirectionalLight(0xffffff, 1.8);
  light.position.set(5, 11, 7);
  const ambient = new THREE.HemisphereLight(0xf2f8ff, 0x8794ab, 1.65);
  scene.add(light, ambient);

  const gridSize = Math.max(12, Math.ceil(Math.max(size.x, size.z) / 2) * 2 + 8);
  const grid = new THREE.GridHelper(gridSize, Math.min(gridSize, 128), 0x99aabc, 0x99aabc);
  grid.position.set(Math.floor(center.x), -0.05, Math.floor(center.z));
  grid.material.transparent = true;
  grid.material.depthWrite = false;
  scene.add(grid);

  const box = new THREE.BoxGeometry(1, 1, 1);
  const edges = new THREE.EdgesGeometry(box);
  const solidMaterial = new THREE.MeshLambertMaterial();
  const terrainMaterial = new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.28, depthWrite: false });
  const wireMaterial = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.5, depthWrite: false });
  const highlightMaterial = new THREE.LineBasicMaterial({ color: 0xffbc40, depthTest: false });
  const highlight = new THREE.LineSegments(edges, highlightMaterial);
  highlight.scale.setScalar(1.04);
  highlight.renderOrder = 5;
  highlight.visible = false;

  const markerMaterial = new THREE.MeshBasicMaterial({ color: 0xf0aa32, side: THREE.DoubleSide, depthTest: false });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.49, 0.65, 40), markerMaterial);
  ring.rotation.x = -Math.PI / 2;
  const pin = new THREE.Mesh(new THREE.OctahedronGeometry(0.25), markerMaterial);
  pin.scale.y = 1.6;
  pin.position.y = 0.62;
  const marker = new THREE.Group();
  marker.add(ring, pin);
  marker.visible = false;
  ring.renderOrder = pin.renderOrder = 4;
  scene.add(highlight, marker);

  const position = new THREE.Vector3();
  let frame = 0;
  function draw() {
    frame = 0;
    controls.update();
    renderer.render(scene, camera);
    if (marker.visible) {
      position.copy(marker.position);
      position.y += 1.12;
      position.project(camera);
      label.hidden = Math.abs(position.x) > 1 || Math.abs(position.y) > 1 || Math.abs(position.z) > 1;
      label.style.left = `${(position.x + 1) * 50}%`;
      label.style.top = `${(1 - position.y) * 50}%`;
    }
  }
  function redraw() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function resize() {
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    const frameWidth = Math.max(1, framing.clientWidth);
    const frameHeight = Math.max(1, framing.clientHeight);
    const unit = diameter / Math.min(frameWidth, frameHeight);
    camera.top = frameHeight * unit / 2;
    camera.bottom = -camera.top;
    camera.right = frameWidth * unit / 2;
    camera.left = -camera.right;
    // Fit in the space between the HUDs while drawing the surrounding terrain underneath them.
    const available = framing.getBoundingClientRect();
    const entire = host.getBoundingClientRect();
    camera.setViewOffset(frameWidth, frameHeight, entire.left - available.left, entire.top - available.top, w, h);
    renderer.setSize(w, h, false);
    redraw();
  }
  function fit(top = false) {
    controls.target.copy(center);
    if (top) camera.position.set(0, 1, 0.0001);
    else camera.position.set(1, 0.9, 1.24);
    camera.position.normalize().multiplyScalar(diameter * 2).add(center);
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    controls.update();
    redraw();
  }
  const setTheme = (dark: boolean) => {
    grid.material.opacity = dark ? 0.3 : 0.45;
    ambient.intensity = dark ? 1.55 : 1.8;
    redraw();
  };
  setTheme(isDarkTheme());
  const stopTheme = observeTheme(setTheme);
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  observer.observe(framing);
  controls.addEventListener("change", redraw);
  fit();
  resize();

  const picks = new Map<THREE.Object3D, readonly VisibleBlueprintCell[]>();
  let outlines: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> | undefined;
  let terrain: THREE.InstancedMesh | undefined;
  const transform = new THREE.Object3D();
  const color = new THREE.Color();
  function instance(mesh: THREE.InstancedMesh, i: number, cell: BlueprintCellCoordView,
    scale: readonly [number, number, number], offset: readonly [number, number, number], tint: number) {
    transform.position.set(cell.x - min.x + offset[0], cell.y - min.y + offset[1], cell.z - min.z + offset[2]);
    transform.scale.set(...scale);
    transform.updateMatrix();
    mesh.setMatrixAt(i, transform.matrix);
    mesh.setColorAt(i, color.setHex(tint));
  }
  function clearCells() {
    for (const mesh of picks.keys()) {
      scene.remove(mesh);
      if (mesh instanceof THREE.InstancedMesh) mesh.dispose();
    }
    picks.clear();
    if (outlines) {
      scene.remove(outlines);
      outlines.geometry.dispose();
      outlines = undefined;
    }
  }

  const ray = new THREE.Raycaster();
  const start = new THREE.Vector2();
  let pointerId: number | null = null;
  function down(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return;
    start.set(event.clientX, event.clientY);
    pointerId = event.pointerId;
  }
  function up(event: PointerEvent) {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(
      (event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2,
    ), camera);
    const hit = ray.intersectObjects([...picks.keys()], false)[0];
    onPick(hit?.instanceId === undefined ? null : picks.get(hit.object)?.[hit.instanceId]?.key ?? null);
  }
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointerup", up);

  return {
    fit,
    focus(cell: BlueprintCellCoordView) {
      position.set(cell.x - min.x + 0.5, cell.y - min.y + 0.5, cell.z - min.z + 0.5);
      camera.position.add(position).sub(controls.target);
      controls.target.copy(position);
      controls.update();
      redraw();
    },
    select(cell?: BlueprintCellCoordView) {
      highlight.visible = !!cell;
      if (cell) highlight.position.set(cell.x - min.x + 0.5, cell.y - min.y + 0.5, cell.z - min.z + 0.5);
      redraw();
    },
    vantage(phase?: BlueprintPhaseView) {
      const coord = phase?.suggestedVantage;
      marker.visible = !!coord;
      label.hidden = !coord;
      if (coord) {
        marker.position.set(coord.x - min.x + 0.5, coord.y - min.y + 0.05, coord.z - min.z + 0.5);
        label.textContent = tr(`${phase.title} · 建议观察点`, `${phase.title} · Suggested Vantage`);
      }
      redraw();
    },
    setCells(solids: readonly VisibleBlueprintCell[], empty: readonly VisibleBlueprintCell[], mode: ColorMode) {
      clearCells();
      if (solids.length) {
        const mesh = new THREE.InstancedMesh(box, solidMaterial, solids.reduce((n, c) => n + c.parts.length, 0));
        const owners: VisibleBlueprintCell[] = [];
        for (const cell of solids) for (const part of cell.parts) {
          instance(mesh, owners.length, cell, part.size, part.center, cell.colors[mode]);
          owners.push(cell);
        }
        scene.add(mesh);
        picks.set(mesh, owners);
      }
      if (empty.length) {
        const pickBoxes = new THREE.InstancedMesh(box, solidMaterial, empty.length);
        const vertices = edges.getAttribute("position");
        const positions = new Float32Array(vertices.count * 3 * empty.length);
        const colors = new Float32Array(positions.length);
        empty.forEach((cell, i) => {
          instance(pickBoxes, i, cell, [1, 1, 1], [0.5, 0.5, 0.5], cell.colors[mode]);
          for (let v = 0; v < vertices.count; v += 1) {
            const offset = (i * vertices.count + v) * 3;
            positions[offset] = cell.x - min.x + 0.5 + vertices.getX(v) * 0.96;
            positions[offset + 1] = cell.y - min.y + 0.5 + vertices.getY(v) * 0.96;
            positions[offset + 2] = cell.z - min.z + 0.5 + vertices.getZ(v) * 0.96;
            color.toArray(colors, offset);
          }
        });
        picks.set(pickBoxes, empty);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        outlines = new THREE.LineSegments(geometry, wireMaterial);
        scene.add(outlines);
      }
      redraw();
    },
    setTerrain(cells: readonly VoxelCellView[]) {
      if (terrain) { scene.remove(terrain); terrain.dispose(); terrain = undefined; }
      if (cells.length) {
        const mesh = new THREE.InstancedMesh(box, terrainMaterial, cells.length);
        cells.forEach((cell, i) => instance(mesh, i, cell, [0.98, 0.98, 0.98], [0.5, 0.5, 0.5], materialColor(cell.state)));
        terrain = mesh;
        scene.add(mesh);
      }
      redraw();
    },
    dispose() {
      observer.disconnect();
      stopTheme();
      controls.removeEventListener("change", redraw);
      controls.dispose();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointerup", up);
      cancelAnimationFrame(frame);
      clearCells();
      terrain?.dispose();
      grid.dispose();
      for (const resource of [box, edges, solidMaterial, terrainMaterial, wireMaterial, highlightMaterial, markerMaterial, ring.geometry, pin.geometry]) resource.dispose();
      renderer.dispose();
      canvas.remove();
      label.remove();
    },
  };
}
