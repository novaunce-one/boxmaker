import * as THREE from 'three'
import { detectFace, findSeedTriangle, rebindFace, faceUvBounds } from '@core/faces'
import { engraveFace, smoothRegion } from '@core/engrave'
import type { FacePlane, IndexedMesh, MeshPiece, PreviewMode, ProjectState, Rect2 } from '@core/types'
import { buildOverlayGroup } from './preview-overlay'

/**
 * The orbitable 3D view (docs/PLAN.md §3). Renders the box pieces, raycast-picks
 * a coplanar face, shows the live engraving preview in 'overlay' or 'cut' mode,
 * and supports a rubber-band region selection used to de-etch (smooth) an area
 * of an imported box. Z-up throughout. See SPEC §2 FR-VIEW / FR-DEETCH.
 */
export class Viewer {
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera: THREE.PerspectiveCamera
  private readonly raycaster = new THREE.Raycaster()

  // --- turntable camera -----------------------------------------------------
  // A yaw-about-vertical + pitch orbit: full 360° on BOTH axes with the horizon
  // always level (the camera's right axis stays horizontal, so the view never
  // rolls — the "always upright" feel) and no pole singularity (it's quaternion
  // composition, not a camera `up`/`lookAt`).
  private camTarget = new THREE.Vector3()
  private camRadius = 300
  private camRadiusMin = 1
  private camRadiusMax = 1e6
  private camYaw = -0.6 // radians, about world +Z
  private camPitch = 0.5 // radians, tilt toward the viewer
  private camDirty = true
  private orbit: { mode: 'rotate' | 'pan'; x: number; y: number; moved: boolean } | null = null
  private readonly tmpQ = new THREE.Quaternion()
  private readonly tmpQ2 = new THREE.Quaternion()
  private readonly tmpV = new THREE.Vector3()
  private readonly tmpRight = new THREE.Vector3()
  private readonly tmpUp = new THREE.Vector3()

  private readonly modelGroup = new THREE.Group()
  private readonly highlightGroup = new THREE.Group()
  private overlayGroup: THREE.Group | null = null

  /** Per piece: THREE mesh, the original core mesh, and its smoothed base. */
  private pieces = new Map<number, { object: THREE.Mesh; original: IndexedMesh; base: IndexedMesh }>()
  private previewMode: PreviewMode = 'overlay'
  private cutTimer: ReturnType<typeof setTimeout> | null = null

  private pickedFace: FacePlane | null = null
  private deEtch = false
  private dragStart: { x: number; y: number } | null = null
  /** Set when a de-etch drag finishes so the trailing `click` doesn't re-pick a face. */
  private suppressClick = false
  private readonly selectionDiv: HTMLDivElement

  /** Fired when the user clicks a face. */
  onPickFace: ((face: FacePlane) => void) | null = null
  /** Fired when the picked face is deselected (click it again, or Escape). */
  onDeselectFace: (() => void) | null = null
  /** Fired when the user rubber-band-selects a region on the picked face. */
  onSelectRegion: ((face: FacePlane, rect: Rect2) => void) | null = null

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.localClippingEnabled = true // overlay decals clip to the face
    this.container.appendChild(this.renderer.domElement)

    this.selectionDiv = document.createElement('div')
    this.selectionDiv.className = 'selection-box'
    this.selectionDiv.style.display = 'none'
    this.container.appendChild(this.selectionDiv)

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 10000)
    this.camera.up.set(0, 0, 1) // Z-up — matches core/faces.ts basis math

    this.scene.background = new THREE.Color(0x1e1f22)
    // Lighting: a key light that follows the camera (so relief is always
    // shaded from the viewer's side), plus soft sky/ground fill. A single fixed
    // light left engraved recesses flat and unreadable from most angles.
    const headlight = new THREE.DirectionalLight(0xffffff, 2.2)
    headlight.position.set(0.6, 0.4, 1) // camera space: up-right of the view axis
    this.camera.add(headlight, headlight.target)
    headlight.target.position.set(0, 0, -1)
    this.scene.add(
      this.camera,
      new THREE.HemisphereLight(0xffffff, 0x555560, 0.9),
      this.modelGroup,
      this.highlightGroup
    )

    const el = this.renderer.domElement
    el.addEventListener('click', (e) => this.handleClick(e))
    el.addEventListener('pointerdown', (e) => this.onPointerDown(e))
    el.addEventListener('pointermove', (e) => this.onPointerMove(e))
    window.addEventListener('pointerup', (e) => this.onPointerUp(e))
    el.addEventListener('wheel', (e) => this.onWheel(e), { passive: false })
    el.addEventListener('contextmenu', (e) => e.preventDefault()) // right-drag pans
    this.resize()
    // Track the container itself (not just the window) so the drawing buffer
    // always matches its on-screen size; a stale buffer is stretched and blurry.
    new ResizeObserver(() => this.resize()).observe(this.container)
  }

  /** Load the box pieces (replaces any current model). */
  setModel(pieces: MeshPiece[]): void {
    this.clearModel()
    for (const p of pieces) {
      const object = new THREE.Mesh(toGeometry(p.mesh), surfaceMaterial())
      object.userData.pieceId = p.id
      this.pieces.set(p.id, { object, original: p.mesh, base: p.mesh })
      this.modelGroup.add(object)
    }
    this.fitCamera()
  }

  /** The piece's mesh with de-etch fills applied (what cuts run on), or undefined. */
  baseMesh(pieceId: number): IndexedMesh | undefined {
    return this.pieces.get(pieceId)?.base
  }

  setPreviewMode(mode: PreviewMode): void {
    this.previewMode = mode
  }

  /** Toggle rubber-band de-etch selection (it takes over left-drag from orbit). */
  setDeEtchMode(on: boolean): void {
    this.deEtch = on
    this.renderer.domElement.style.cursor = on ? 'crosshair' : ''
  }

  /**
   * Four world-space clipping planes bounding the face's margin-inset rectangle,
   * so overlay decals are cropped to the face (edge tiles "cut to fit"). Returns
   * null if the piece/face can't be measured. Approximates non-rectangular faces
   * by their (u,v) bounding box; the Cut preview clips to the exact polygon.
   */
  private faceClipPlanes(face: FacePlane, marginMm: number): THREE.Plane[] | null {
    const entry = this.pieces.get(face.pieceId)
    if (!entry) return null
    const bb = faceUvBounds(entry.original, face)
    const minU = bb.min[0] + marginMm,
      maxU = bb.max[0] - marginMm,
      minV = bb.min[1] + marginMm,
      maxV = bb.max[1] - marginMm
    if (maxU <= minU || maxV <= minV) return null
    const o = new THREE.Vector3(face.origin[0], face.origin[1], face.origin[2])
    const U = new THREE.Vector3(face.u[0], face.u[1], face.u[2])
    const V = new THREE.Vector3(face.v[0], face.v[1], face.v[2])
    // A fragment is kept only inside ALL planes (intersection); each plane's
    // normal points toward the kept side.
    const plane = (normal: THREE.Vector3, atU: number, atV: number): THREE.Plane =>
      new THREE.Plane().setFromNormalAndCoplanarPoint(
        normal,
        o.clone().addScaledVector(U, atU).addScaledVector(V, atV)
      )
    return [
      plane(U.clone(), minU, 0), // u ≥ minU
      plane(U.clone().negate(), maxU, 0), // u ≤ maxU
      plane(V.clone(), 0, minV), // v ≥ minV
      plane(V.clone().negate(), 0, maxV) // v ≤ maxV
    ]
  }

  /** Re-render the active preview from project state (every edit/undo/redo). */
  renderPreview(state: ProjectState): void {
    this.clearOverlay()
    this.applySmoothedBase(state) // fold de-etch into each piece's base geometry
    if (this.previewMode === 'overlay') {
      this.overlayGroup = buildOverlayGroup(state, (face) => this.faceClipPlanes(face, state.marginMm))
      this.scene.add(this.overlayGroup)
    } else {
      this.scheduleCut(state)
    }
  }

  start(): void {
    const loop = (): void => {
      this.updateCamera()
      this.renderer.render(this.scene, this.camera)
      requestAnimationFrame(loop)
    }
    loop()
  }

  /**
   * A snapshot (data URL) of the view exactly as shown — current angle, zoom,
   * overlays, and cut geometry — minus the transient blue face-highlight.
   *
   * `format` is `'jpeg'` (solid background, smaller) or `'png'` (lossless; the
   * scene background is opaque so there's no transparency either way). `scale`
   * multiplies the drawing-buffer resolution (e.g. 2 for a crisper, print-sized
   * image) just for the capture, then the on-screen size is restored. The render
   * and `toDataURL` run in one synchronous tick, so real pixels come back without
   * the renderer needing `preserveDrawingBuffer`.
   */
  captureImage(format: 'jpeg' | 'png' = 'jpeg', scale = 1, quality = 0.92): string {
    const hadHighlight = this.highlightGroup.visible
    this.highlightGroup.visible = false
    const w = this.container.clientWidth
    const h = this.container.clientHeight
    try {
      if (scale !== 1) this.renderer.setSize(w * scale, h * scale, false) // bigger buffer, same CSS size
      this.updateCamera()
      this.renderer.render(this.scene, this.camera)
      return this.renderer.domElement.toDataURL(`image/${format}`, quality)
    } finally {
      this.highlightGroup.visible = hadHighlight
      if (scale !== 1) this.resize() // restore the on-screen drawing buffer
    }
  }

  // --- picking ------------------------------------------------------------

  private handleClick(e: MouseEvent): void {
    // A click that ends a rubber-band drag is not a pick.
    if (this.suppressClick) {
      this.suppressClick = false
      return
    }
    if (!this.onPickFace || this.pieces.size === 0) return
    const hit = this.raycast(e)
    if (!hit || !hit.face) return
    const pieceId = (hit.object as THREE.Mesh).userData.pieceId as number
    const entry = this.pieces.get(pieceId)
    if (!entry) return
    // The mesh on screen may be a de-etched or cut version of the piece, whose
    // triangle numbering differs from `entry.original` (which FacePlanes index).
    // Map the hit back onto the original. Fast path: in overlay mode with no
    // de-etch the displayed geometry *is* the original (toGeometry preserves
    // triangle order), so the raycast faceIndex is already the core index — this
    // skips an O(n) scan of every triangle on each click.
    let seed: number
    if (this.previewMode === 'overlay' && entry.base === entry.original && hit.faceIndex != null) {
      seed = hit.faceIndex
    } else {
      seed = findSeedTriangle(
        entry.original,
        [hit.face.normal.x, hit.face.normal.y, hit.face.normal.z],
        [hit.point.x, hit.point.y, hit.point.z]
      )
      if (seed < 0) return
    }
    // Clicking the already-selected face toggles it off.
    if (this.pickedFace && this.pickedFace.pieceId === pieceId && this.pickedFace.triangles.includes(seed)) {
      this.clearSelection()
      return
    }
    const face = detectFace(entry.original, seed, pieceId)
    this.pickedFace = face
    this.refreshHighlight()
    this.onPickFace(face)
  }

  /**
   * Draw the picked face's highlight on the mesh as currently shown. A face is
   * detected on the original piece, where an etching is a hole in the coplanar
   * region — so highlighting that directly would keep outlining the etching
   * even after it was de-etched. Re-derive the face on the de-etched base mesh
   * (the fill makes the region contiguous again) and highlight that instead.
   */
  private refreshHighlight(): void {
    const face = this.pickedFace
    if (!face) return
    const entry = this.pieces.get(face.pieceId)
    if (!entry) return
    const shown = entry.base === entry.original ? face : rebindFace(entry.base, face)
    this.highlightFace(entry.base, shown)
  }

  /** Deselect the picked face: drop the highlight and notify the app. */
  clearSelection(): void {
    if (!this.pickedFace) return
    this.pickedFace = null
    this.highlightGroup.clear()
    this.onDeselectFace?.()
  }

  private raycast(e: MouseEvent): THREE.Intersection | undefined {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    )
    this.raycaster.setFromCamera(ndc, this.camera)
    return this.raycaster.intersectObjects(this.modelGroup.children, false)[0]
  }

  private highlightFace(mesh: IndexedMesh, face: FacePlane): void {
    this.highlightGroup.clear()
    const pos = new Float32Array(face.triangles.length * 9)
    const off = 0.08
    face.triangles.forEach((t, i) => {
      for (let k = 0; k < 3; k++) {
        const vi = mesh.indices[t * 3 + k]
        pos[i * 9 + k * 3] = mesh.vertices[vi * 3] + face.normal[0] * off
        pos[i * 9 + k * 3 + 1] = mesh.vertices[vi * 3 + 1] + face.normal[1] * off
        pos[i * 9 + k * 3 + 2] = mesh.vertices[vi * 3 + 2] + face.normal[2] * off
      }
    })
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    this.highlightGroup.add(
      new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x4f8cff, transparent: true, opacity: 0.35, side: THREE.DoubleSide }))
    )
  }

  // --- camera orbit/pan + rubber-band de-etch selection -------------------

  private onPointerDown(e: PointerEvent): void {
    this.suppressClick = false // drop a stale flag (e.g. drag released off-canvas)
    // De-etch takes over left-drag on the picked face; otherwise drag the camera.
    if (this.deEtch && this.pickedFace) {
      const rect = this.renderer.domElement.getBoundingClientRect()
      this.dragStart = { x: e.clientX - rect.left, y: e.clientY - rect.top }
      Object.assign(this.selectionDiv.style, { display: 'block', left: `${this.dragStart.x}px`, top: `${this.dragStart.y}px`, width: '0px', height: '0px' })
      return
    }
    this.orbit = { mode: e.button === 2 || e.shiftKey ? 'pan' : 'rotate', x: e.clientX, y: e.clientY, moved: false }
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.dragStart) {
      const rect = this.renderer.domElement.getBoundingClientRect()
      const x = e.clientX - rect.left,
        y = e.clientY - rect.top
      Object.assign(this.selectionDiv.style, {
        left: `${Math.min(x, this.dragStart.x)}px`,
        top: `${Math.min(y, this.dragStart.y)}px`,
        width: `${Math.abs(x - this.dragStart.x)}px`,
        height: `${Math.abs(y - this.dragStart.y)}px`
      })
      return
    }
    const o = this.orbit
    if (!o) return
    const dx = e.clientX - o.x
    const dy = e.clientY - o.y
    o.x = e.clientX
    o.y = e.clientY
    if (dx || dy) o.moved = true
    if (o.mode === 'rotate') {
      this.camYaw -= dx * ROTATE_SPEED // horizontal → spin about world +Z
      this.camPitch -= dy * ROTATE_SPEED // vertical → tip; no clamp ⇒ full 360°
    } else {
      // Pan in the screen plane using the camera's (horizontal) right and up.
      const panScale = this.camRadius / Math.max(1, this.container.clientHeight)
      this.tmpRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion)
      this.tmpUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion)
      this.camTarget.addScaledVector(this.tmpRight, -dx * panScale).addScaledVector(this.tmpUp, dy * panScale)
    }
    this.camDirty = true
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.orbit) {
      if (this.orbit.moved) this.suppressClick = true // a camera drag isn't a face pick
      this.orbit = null
    }
    if (!this.dragStart || !this.pickedFace) {
      this.dragStart = null
      return
    }
    this.selectionDiv.style.display = 'none'
    const start = this.dragStart
    this.dragStart = null
    const rectEl = this.renderer.domElement.getBoundingClientRect()
    // A press-and-release without real movement is a click: let it pick a new
    // face (handled by the `click` event) instead of selecting a region.
    const moved = Math.hypot(e.clientX - rectEl.left - start.x, e.clientY - rectEl.top - start.y)
    if (moved < DRAG_THRESHOLD_PX) return
    this.suppressClick = true
    const a = this.projectToFace(start.x, start.y, rectEl, this.pickedFace)
    const b = this.projectToFace(e.clientX - rectEl.left, e.clientY - rectEl.top, rectEl, this.pickedFace)
    if (!a || !b) return
    const rect: Rect2 = {
      min: [Math.min(a[0], b[0]), Math.min(a[1], b[1])],
      max: [Math.max(a[0], b[0]), Math.max(a[1], b[1])]
    }
    if (rect.max[0] - rect.min[0] < 1e-3 || rect.max[1] - rect.min[1] < 1e-3) return
    this.onSelectRegion?.(this.pickedFace, rect)
  }

  /** Screen pixel → (u,v) mm on the face plane, relative to face.origin. */
  private projectToFace(px: number, py: number, rect: DOMRect, face: FacePlane): [number, number] | null {
    const ndc = new THREE.Vector2((px / rect.width) * 2 - 1, -(py / rect.height) * 2 + 1)
    this.raycaster.setFromCamera(ndc, this.camera)
    const n = new THREE.Vector3(face.normal[0], face.normal[1], face.normal[2])
    const o = new THREE.Vector3(face.origin[0], face.origin[1], face.origin[2])
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, o)
    const hit = this.raycaster.ray.intersectPlane(plane, new THREE.Vector3())
    if (!hit) return null
    const d = hit.sub(o)
    return [
      d.x * face.u[0] + d.y * face.u[1] + d.z * face.u[2],
      d.x * face.v[0] + d.y * face.v[1] + d.z * face.v[2]
    ]
  }

  // --- preview helpers ----------------------------------------------------

  /** Recompute each piece's base mesh = original with all de-etch fills applied. */
  private applySmoothedBase(state: ProjectState): void {
    for (const [pieceId, entry] of this.pieces) {
      let piece: MeshPiece = { id: pieceId, mesh: entry.original }
      for (const sw of state.smoothed) {
        if (sw.face.pieceId !== pieceId) continue
        try {
          piece = smoothRegion(piece, sw.face, sw.rects, Math.max(2, state.marginMm)).piece
        } catch (err) {
          console.error('de-etch failed:', err)
        }
      }
      entry.base = piece.mesh
      entry.object.geometry.dispose()
      entry.object.geometry = toGeometry(piece.mesh)
    }
    this.refreshHighlight() // follow de-etch fills / undo / redo
  }

  private scheduleCut(state: ProjectState): void {
    if (this.cutTimer) clearTimeout(this.cutTimer)
    this.cutTimer = setTimeout(() => this.renderCut(state), 150)
  }

  private renderCut(state: ProjectState): void {
    // Group engraved faces by piece so several faces on one piece COMPOUND on a
    // single evolving mesh. Engraving each from `entry.base` independently made
    // the last face overwrite the others (a second face hid the first).
    const byPiece = new Map<number, ProjectState['faces']>()
    for (const fw of state.faces) {
      if (fw.placements.length === 0) continue
      const list = byPiece.get(fw.face.pieceId)
      if (list) list.push(fw)
      else byPiece.set(fw.face.pieceId, [fw])
    }
    for (const [pieceId, entry] of this.pieces) {
      const faces = byPiece.get(pieceId)
      if (!faces) continue // no engraving: the base (de-etched) geometry stands
      const others = [...this.pieces].filter(([id]) => id !== pieceId).map(([, e]) => e.original)
      let mesh = entry.base
      for (const fw of faces) {
        try {
          mesh = engraveFace({ id: pieceId, mesh }, fw.face, fw.placements, state.marginMm, undefined, others).piece.mesh
        } catch (err) {
          console.error('cut preview failed:', err)
        }
      }
      entry.object.geometry.dispose()
      entry.object.geometry = toGeometry(mesh)
    }
  }

  private clearOverlay(): void {
    if (this.overlayGroup) {
      this.scene.remove(this.overlayGroup)
      this.overlayGroup = null
    }
  }

  private clearModel(): void {
    this.pieces.clear()
    this.modelGroup.clear()
    this.highlightGroup.clear()
    this.pickedFace = null
    this.clearOverlay()
  }

  /** Position the camera from the turntable state (yaw/pitch/radius/target). */
  private updateCamera(): void {
    if (!this.camDirty) return
    this.camDirty = false
    // q = yaw(+Z) · pitch(+X). The right axis q·X = (cos yaw, sin yaw, 0) stays
    // horizontal, so the horizon never rolls (upright feel); both angles are
    // unbounded and there's no pole singularity (no camera `up`/`lookAt`).
    this.tmpQ.setFromAxisAngle(Z_AXIS, this.camYaw)
    this.tmpQ2.setFromAxisAngle(X_AXIS, this.camPitch)
    this.tmpQ.multiply(this.tmpQ2)
    this.camera.quaternion.copy(this.tmpQ)
    this.tmpV.set(0, 0, -1).applyQuaternion(this.tmpQ) // camera forward (−Z)
    this.camera.position.copy(this.camTarget).addScaledVector(this.tmpV, -this.camRadius)
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault()
    this.camRadius = THREE.MathUtils.clamp(
      this.camRadius * Math.exp(e.deltaY * 0.0012),
      this.camRadiusMin,
      this.camRadiusMax
    )
    this.camDirty = true
  }

  private fitCamera(): void {
    const box = new THREE.Box3().setFromObject(this.modelGroup)
    if (box.isEmpty()) return
    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3()).length() || 1
    this.camTarget.copy(center)
    this.camRadius = size * 1.3
    this.camRadiusMin = size * 0.1
    this.camRadiusMax = size * 12
    this.camYaw = -0.6
    this.camPitch = 0.5
    this.camera.near = size / 100
    this.camera.far = size * 100
    this.camera.updateProjectionMatrix()
    this.camDirty = true
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.container
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / Math.max(1, h)
    this.camera.updateProjectionMatrix()
  }
}

/** Pointer travel (px) below which a de-etch press is treated as a click-to-pick. */
const DRAG_THRESHOLD_PX = 4

/** Camera rotation per pixel dragged (radians). */
const ROTATE_SPEED = 0.01
const Z_AXIS = new THREE.Vector3(0, 0, 1)
const X_AXIS = new THREE.Vector3(1, 0, 0)

/** Edges sharper than this stay crisp; shallower ones are smoothed (curves, hinge barrels). */
const CREASE_ANGLE_DEG = 35

/**
 * Non-indexed geometry with crease-aware normals. Plain `computeVertexNormals()`
 * on the welded mesh averages normals across every sharp edge, which blurs
 * engraved edges and flat faces into a mushy gradient and hides fine detail.
 * Triangle order is preserved, so raycast `faceIndex` still equals the core
 * mesh triangle index (face picking relies on this).
 */
function toGeometry(mesh: IndexedMesh): THREE.BufferGeometry {
  const { vertices, indices } = mesh
  const triCount = indices.length / 3
  const vtxCount = vertices.length / 3

  // Area-weighted face normals (unnormalized cross product) + unit copies.
  const faceN = new Float32Array(triCount * 3)
  const faceU = new Float32Array(triCount * 3)
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3] * 3,
      b = indices[t * 3 + 1] * 3,
      c = indices[t * 3 + 2] * 3
    const ux = vertices[b] - vertices[a],
      uy = vertices[b + 1] - vertices[a + 1],
      uz = vertices[b + 2] - vertices[a + 2]
    const vx = vertices[c] - vertices[a],
      vy = vertices[c + 1] - vertices[a + 1],
      vz = vertices[c + 2] - vertices[a + 2]
    const nx = uy * vz - uz * vy,
      ny = uz * vx - ux * vz,
      nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    faceN[t * 3] = nx
    faceN[t * 3 + 1] = ny
    faceN[t * 3 + 2] = nz
    faceU[t * 3] = nx / len
    faceU[t * 3 + 1] = ny / len
    faceU[t * 3 + 2] = nz / len
  }

  // vertex -> incident triangles (CSR layout).
  const start = new Uint32Array(vtxCount + 1)
  for (let i = 0; i < indices.length; i++) start[indices[i] + 1]++
  for (let v = 0; v < vtxCount; v++) start[v + 1] += start[v]
  const fill = start.slice(0, vtxCount)
  const incident = new Uint32Array(indices.length)
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) incident[fill[indices[t * 3 + k]]++] = t
  }

  const cosCrease = Math.cos((CREASE_ANGLE_DEG * Math.PI) / 180)
  const positions = new Float32Array(triCount * 9)
  const normals = new Float32Array(triCount * 9)
  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = indices[t * 3 + k]
      const o = t * 9 + k * 3
      positions[o] = vertices[vi * 3]
      positions[o + 1] = vertices[vi * 3 + 1]
      positions[o + 2] = vertices[vi * 3 + 2]
      let sx = 0,
        sy = 0,
        sz = 0
      for (let j = start[vi]; j < start[vi + 1]; j++) {
        const n = incident[j]
        const dot =
          faceU[t * 3] * faceU[n * 3] + faceU[t * 3 + 1] * faceU[n * 3 + 1] + faceU[t * 3 + 2] * faceU[n * 3 + 2]
        if (dot >= cosCrease) {
          sx += faceN[n * 3]
          sy += faceN[n * 3 + 1]
          sz += faceN[n * 3 + 2]
        }
      }
      const len = Math.hypot(sx, sy, sz)
      if (len > 0) {
        normals[o] = sx / len
        normals[o + 1] = sy / len
        normals[o + 2] = sz / len
      } else {
        normals[o] = faceU[t * 3]
        normals[o + 1] = faceU[t * 3 + 1]
        normals[o + 2] = faceU[t * 3 + 2]
      }
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  return geo
}

function surfaceMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: 0xb9c0c7, metalness: 0.1, roughness: 0.8 })
}
