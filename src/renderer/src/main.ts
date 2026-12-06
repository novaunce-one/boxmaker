import './assets/main.css'
import { Viewer } from '@ui/viewer'
import { Controls } from '@ui/controls'
import { PlacementEditor, createCenteredPlacement } from '@ui/placement-editor'
import { createTextPlacement } from '@ui/text-image'
import { FontRegistry } from '@ui/fonts'
import { initManifold } from '@core/manifold'
import { parseBinaryStl } from '@core/stl'
import { weldVertices, connectedComponents } from '@core/components'
import { sameFace } from '@core/faces'
import { trimToContent } from '@core/image-trace'
import { History } from '@core/history'
import { applyProject, cleanForSlicer } from '@core/engrave'
import { prepareForExport } from '@core/export'
import { applyExportScale, measureExactGap, scaleMeshes } from '@core/scale-export'
import {
  DEFAULT_CUT,
  DEFAULT_TEXT,
  EMPTY_PROJECT,
  MIN_CLEARANCE_MM,
  MIN_WALL_MM,
  cloneProjectState,
  type FacePlane,
  type ImageSource,
  type IndexedMesh,
  type MeshPiece,
  type ProjectState,
  type Rect2
} from '@core/types'
import {
  checkProjectFits,
  deserializeProject,
  serializeProject,
  PROJECT_EXTENSION
} from '@core/project-file'
import {
  pickFile,
  downloadZip,
  downloadImage,
  saveLastTemplate,
  loadLastTemplate,
  openProjectFile,
  saveProjectFile,
  addRecentProject,
  listRecentProjects,
  openRecentProject,
  type WebFileHandle
} from './web-io'
import { encodeImagePng, decodeImagePng } from './image-codec'
import type { StlFile } from '@shared/api'

/** Where the open project lives, so Save can overwrite it (Save As picks anew). */
interface ProjectRef {
  name: string
  /** Desktop: absolute path granted by a native dialog. */
  filePath?: string
  /** Browser (Chromium): File System Access handle. */
  handle?: WebFileHandle
}

const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p

async function bootstrap(): Promise<void> {
  await initManifold() // WASM kernel must be ready before any cut/export

  const viewport = document.querySelector<HTMLElement>('#viewport')!
  const controlsRoot = document.querySelector<HTMLElement>('#controls')!
  const editorRoot = document.querySelector<HTMLElement>('#editor')!

  const viewer = new Viewer(viewport)
  const history = new History<ProjectState>(EMPTY_PROJECT)
  const fontRegistry = new FontRegistry()

  let pieces: MeshPiece[] = []
  let currentFace: FacePlane | null = null
  let templateFile: StlFile | null = null // embedded in saved projects
  let projectRef: ProjectRef | null = null
  let savedState: ProjectState = EMPTY_PROJECT // state at last open/save/load
  let templateSize: [number, number, number] | null = null // outer size (mm) at 100%
  /** Exact gap between the template's pieces: undefined = not measured yet, null = none. */
  let templateGap: number | null | undefined

  const editor = new PlacementEditor(editorRoot, {
    onChange: (placements) => {
      if (!currentFace) return
      const next = cloneProjectState(history.state)
      faceWorkFor(next, currentFace).placements = placements
      history.push(next)
      applyState(next)
    },
    listFonts: () => fontRegistry.list(),
    uploadFont: () => fontRegistry.upload()
  })

  const isDirty = (): boolean => templateFile !== null && history.state !== savedState

  /** Window title: `• name — boxmaker` (bullet = unsaved changes). */
  const updateTitle = (): void => {
    const name = projectRef?.name ?? (templateFile ? 'Untitled' : '')
    document.title = name ? `${isDirty() ? '• ' : ''}${name} — boxmaker` : 'boxmaker'
  }

  /** Ask before an action that would throw away unsaved edits. */
  const confirmDiscard = (): boolean =>
    !isDirty() || window.confirm('You have unsaved changes. Discard them and continue?')

  const applyState = (state: ProjectState): void => {
    viewer.renderPreview(state)
    controls.setHistoryState(history.canUndo, history.canRedo)
    controls.setExportSettings(state.exportScale, state.hingeGapMm)
    controls.setSizeInfo(templateSize, state.exportScale)
    updateTitle()
    // Keep an open editor in sync with undo/redo and external additions.
    const active = editor.activeFace
    if (active) {
      // The wall limit must be measured on the mesh the cut runs on (with de-etch fills).
      const base = viewer.baseMesh(active.pieceId)
      if (base) editor.setWallMesh(base)
      editor.setNeighbours(otherMeshes(active.pieceId))
      const fw = state.faces.find((f) => sameFace(f.face, active))
      editor.setPlacements(fw ? fw.placements : [])
    }
  }

  /** Meshes of every piece except `pieceId` (obstacles for a raised image). */
  const otherMeshes = (pieceId: number): IndexedMesh[] => pieces.filter((p) => p.id !== pieceId).map((p) => p.mesh)

  /** Exact smallest gap between the template's pieces (null if it is a single piece / far apart). */
  const measureTemplateGap = (): number | null => {
    if (pieces.length < 2) return null
    const { minGap } = measureExactGap(pieces, 2)
    return Number.isFinite(minGap) ? minGap : null
  }

  /** Weld + split an STL file into pieces, show it, and reset the project. */
  const loadModel = (file: StlFile): void => {
    const welded = weldVertices(parseBinaryStl(file.data.buffer))
    pieces = connectedComponents(welded)
    viewer.setModel(pieces)
    currentFace = null
    editor.close()
    templateFile = file
    templateSize = boundsSize(pieces)
    // The template's real hinge gap is measured lazily at export (building a
    // manifold per piece + pairwise minGap is heavy and would freeze the UI right
    // after load). Until then a blank hinge-gap field simply means "match template".
    templateGap = undefined
    controls.setTemplateGap(undefined)
    projectRef = null // a fresh model is an untitled project
    controls.setFacePicked(false)
    controls.setModelLoaded(true)
    history.reset(EMPTY_PROJECT)
    savedState = history.state
    applyState(history.state)
  }

  /** Reset edits to a blank untitled project. Keeps the loaded box if `file` is
   *  omitted; otherwise loads `file` as the new template. */
  const startNewProject = (file?: StlFile): void => {
    if (file) {
      loadModel(file) // already resets to EMPTY_PROJECT + clears projectRef
      return
    }
    // Blank project on the current template: drop all overlays and de-etch.
    currentFace = null
    editor.close()
    projectRef = null
    history.reset(EMPTY_PROJECT)
    savedState = history.state
    controls.setFacePicked(false)
    applyState(history.state)
  }

  /** File → New Project: discard unsaved work and begin a fresh, untitled project. */
  async function newProject(): Promise<void> {
    if (!confirmDiscard()) return
    // No box yet: a project needs a template, so prompt for one.
    if (!templateFile) {
      try {
        const file = await loadTemplate()
        if (!file) return
        startNewProject(file)
        if (!window.boxmaker) void saveLastTemplate(file)
      } catch (err) {
        console.error(err)
        window.alert(`Could not load the template STL:\n\n${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }
    startNewProject() // blank project on the currently loaded box
  }

  /** Serialize the project and write it (desktop dialog / browser file or download). */
  async function saveProject(saveAs: boolean): Promise<void> {
    if (!templateFile) return
    try {
      const snapshot = history.state // what we save is what we mark clean
      const text = await serializeProject(
        {
          templateName: templateFile.name,
          template: templateFile.data,
          state: snapshot,
          fonts: fontRegistry.serialize()
        },
        encodeImagePng
      )
      const data = new TextEncoder().encode(text)
      const suggested =
        projectRef?.name ?? `${templateFile.name.replace(/\.stl$/i, '') || 'boxmaker'}.${PROJECT_EXTENSION}`

      if (window.boxmaker) {
        const res = await window.boxmaker.saveProject(suggested, data, saveAs ? undefined : projectRef?.filePath)
        if (res.canceled || !res.filePath) return
        projectRef = { name: baseName(res.filePath), filePath: res.filePath }
      } else {
        const res = await saveProjectFile(suggested, data, projectRef?.handle, saveAs)
        if (!res) return
        projectRef = { name: res.name, handle: res.handle }
      }
      savedState = snapshot
      updateTitle()
      void recordRecent(projectRef)
    } catch (err) {
      console.error(err)
      window.alert(`Could not save the project:\n\n${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Apply a project from its bytes + a reference to where it lives (so Save can
   * overwrite it). Shared by the Open dialog and the Open Recent paths. Returns
   * true when the project was restored.
   */
  async function openProjectFrom(bytes: Uint8Array, ref: ProjectRef): Promise<boolean> {
    const doc = await deserializeProject(new TextDecoder().decode(bytes), decodeImagePng)
    // Register embedded fonts so text placements can be re-edited with them.
    await fontRegistry.register(doc.fonts)
    const template: StlFile = { name: doc.templateName, data: doc.template }
    loadModel(template)
    if (!window.boxmaker) void saveLastTemplate(template)
    const problem = checkProjectFits(pieces, doc.state)
    if (problem) {
      window.alert(`The project could not be restored:\n\n${problem}`)
      return false // template stays loaded, project stays empty
    }
    history.reset(doc.state)
    savedState = history.state
    projectRef = ref
    applyState(history.state)
    return true
  }

  /** Record the project in the browser recents (desktop tracks its own, in main). */
  async function recordRecent(ref: ProjectRef | null): Promise<void> {
    if (window.boxmaker || !ref?.handle) return
    try {
      await addRecentProject({ name: ref.name, handle: ref.handle })
    } catch (err) {
      console.warn('could not record recent project:', err)
    }
  }

  /** Pick a project, rebuild the model from its embedded template, restore its state. */
  async function openProject(): Promise<void> {
    if (!confirmDiscard()) return
    try {
      let bytes: Uint8Array
      let ref: ProjectRef
      if (window.boxmaker) {
        const file = await window.boxmaker.openProject()
        if (!file) return
        bytes = file.data
        ref = { name: file.name, filePath: file.filePath }
      } else {
        const file = await openProjectFile()
        if (!file) return
        bytes = file.data
        ref = { name: file.name, handle: file.handle }
      }
      if (await openProjectFrom(bytes, ref)) await recordRecent(ref)
    } catch (err) {
      console.error(err)
      window.alert(`Could not open the project:\n\n${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Reopen a browser recent (by menu index); re-requests file permission. */
  async function openRecent(index: number): Promise<void> {
    if (!confirmDiscard()) return
    try {
      const opened = await openRecentProject(index)
      if (!opened) {
        window.alert('That project could not be reopened (the file may have moved, or access was denied).')
        return
      }
      const ref: ProjectRef = { name: opened.name, handle: opened.handle }
      if (await openProjectFrom(opened.data, ref)) await recordRecent(ref)
    } catch (err) {
      console.error(err)
      window.alert(`Could not open the project:\n\n${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const controls = new Controls(controlsRoot, {
    onOpenProject: () => openProject(),
    onSaveProject: () => saveProject(false),
    onSaveProjectAs: () => saveProject(true),
    listRecentProjects: () => listRecentProjects(),
    onOpenRecentProject: (index) => openRecent(index),
    onLoadTemplate: async () => {
      try {
        if (!confirmDiscard()) return
        const file = await loadTemplate()
        if (!file) return // user cancelled the picker
        loadModel(file)
        if (!window.boxmaker) void saveLastTemplate(file) // FR-LOAD-2 persistence
      } catch (err) {
        console.error(err)
        window.alert(`Could not load the template STL:\n\n${err instanceof Error ? err.message : String(err)}`)
      }
    },
    onAddImage: async (file) => {
      if (!currentFace) return
      const image = await decodeImage(file)
      const next = cloneProjectState(history.state)
      faceWorkFor(next, currentFace).placements.push(createCenteredPlacement(image))
      history.push(next)
      applyState(next)
      editor.selectLast()
    },
    onAddText: () => {
      if (!currentFace) return
      const next = cloneProjectState(history.state)
      faceWorkFor(next, currentFace).placements.push(createTextPlacement(DEFAULT_TEXT))
      history.push(next)
      applyState(next)
      editor.selectLast() // open the new text's fields for immediate editing
    },
    onPreviewModeChange: (mode) => {
      viewer.setPreviewMode(mode)
      applyState(history.state)
    },
    onDeEtchModeChange: (on) => viewer.setDeEtchMode(on),
    onUndo: () => applyState(history.undo()),
    onRedo: () => applyState(history.redo()),
    onExport: () => exportModel(),
    onExportImage: async ({ format, scale }) => {
      if (pieces.length === 0) return
      const dataUrl = viewer.captureImage(format, scale)
      const base = (projectRef?.name ?? templateFile?.name ?? 'boxmaker').replace(/\.(boxmaker|stl)$/i, '')
      const ext = format === 'png' ? 'png' : 'jpg'
      const name = `${base || 'boxmaker'}.${ext}`
      try {
        if (window.boxmaker) await window.boxmaker.saveImage(name, dataUrlToBytes(dataUrl))
        else downloadImage(name, dataUrl)
      } catch (err) {
        console.error(err)
        window.alert(`Could not export the image:\n\n${err instanceof Error ? err.message : String(err)}`)
      }
    },
    onExportSettingsChange: (scale, hingeGapMm) => {
      const cur = history.state
      if (cur.exportScale === scale && cur.hingeGapMm === hingeGapMm) return
      const next = cloneProjectState(cur)
      next.exportScale = scale
      next.hingeGapMm = hingeGapMm
      history.push(next)
      applyState(next)
    },
    onNewProject: () => newProject()
  }, { fileMenu: !window.boxmaker })

  // Desktop: the native File menu (src/main/index.ts) drives these.
  window.boxmaker?.onMenuCommand((command) => {
    if (command === 'new-project') {
      void newProject()
      return
    }
    if (command === 'open-project') {
      void openProject()
      return
    }
    // Commit a half-typed number field first (its `change` fires on blur).
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
    void saveProject(command === 'save-project-as')
  })

  // Desktop: File → Open Recent; the main process reads the file and pushes it.
  window.boxmaker?.onOpenRecentProject((file) => {
    void (async () => {
      if (!confirmDiscard()) return
      try {
        await openProjectFrom(file.data, { name: file.name, filePath: file.filePath })
      } catch (err) {
        console.error(err)
        window.alert(`Could not open the project:\n\n${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  })

  /** Assemble → scale + restore hinge gap → repair → validate → save (desktop .stl / browser .zip). */
  async function exportModel(): Promise<void> {
    if (pieces.length === 0) return
    const state = history.state
    const scale = state.exportScale
    controls.setExportBusy(true)
    // Let the busy label paint: the geometry work below blocks the main thread.
    await new Promise((resolve) => setTimeout(resolve, 30))
    let data: Uint8Array
    try {
      // Wall guard in template units so walls are still ≥ MIN_WALL_MM once scaled.
      const { pieces: engraved, warnings: cutWarnings } = applyProject(pieces, state, MIN_WALL_MM / scale)

      // Re-open joint gaps the scaling shrank: to the user's gap, else the
      // template's own. Only measure the template gap when it's actually needed
      // (scaling, or a blank gap field) — the measurement is expensive.
      const enforce = scale !== 1 || state.hingeGapMm !== null
      let target: number | null = null
      if (enforce) {
        if (state.hingeGapMm !== null) target = state.hingeGapMm
        else {
          if (templateGap === undefined) templateGap = measureTemplateGap()
          target = templateGap ?? null
        }
      }
      const scaled = applyExportScale(engraved, scale, target)

      // Make every piece watertight-manifold in the topology a slicer sees, so
      // the STL carries no non-manifold edge / reversed face (Bambu, Cura…).
      const slicerReady = cleanForSlicer(scaled.pieces)

      const result = prepareForExport(slicerReady, {
        minClearanceMm: MIN_CLEARANCE_MM,
        reference: scale === 1 ? pieces : scaleMeshes(pieces, scale)
      })
      const notes = [...scaled.notes, ...cutWarnings, ...scaled.warnings, ...result.warnings]
      if (scale < 0.7) {
        notes.push('Below ~70%, hinge pins and thin walls shrink with the box and may print poorly.')
      }
      if (result.repaired.length) notes.unshift(`Repaired: ${result.repaired.join(', ')}.`)
      if (notes.length) {
        const proceed = window.confirm(`Export notes:\n\n${notes.join('\n')}\n\nSave anyway?`)
        if (!proceed) return
      }
      data = new Uint8Array(result.stl)
    } catch (err) {
      console.error(err)
      window.alert(`Export failed:\n\n${err instanceof Error ? err.message : String(err)}`)
      return
    } finally {
      controls.setExportBusy(false)
    }
    if (window.boxmaker) await window.boxmaker.saveStl('boxmaker.stl', data)
    else downloadZip('boxmaker.stl', data)
  }

  viewer.onPickFace = (picked) => {
    const piece = pieces.find((p) => p.id === picked.pieceId)
    const fw = history.state.faces.find((f) => sameFace(f.face, picked))
    // A face's origin is the centroid of the clicked (seed) triangle, so picking
    // the same face at a different spot yields a shifted frame. Editing saved
    // placements in that shifted frame would move them to the click point. When
    // the face already has work, reuse its stored frame so positions are kept.
    const face = fw ? fw.face : picked
    currentFace = face
    if (piece) {
      editor.setNeighbours(otherMeshes(face.pieceId))
      editor.open(
        face,
        piece.mesh,
        fw ? fw.placements : [],
        history.state.marginMm,
        viewer.baseMesh(face.pieceId) ?? piece.mesh
      )
    }
    controls.setFacePicked(true)
  }

  // Deselect (click the picked face again, or Escape): close the editor and
  // disable the face-dependent controls (also turns de-etch mode off).
  viewer.onDeselectFace = () => {
    currentFace = null
    editor.close()
    controls.setFacePicked(false)
  }

  // Rubber-band de-etch: fill the selected etched area flush → smooth.
  viewer.onSelectRegion = (face, rect: Rect2) => {
    const next = cloneProjectState(history.state)
    smoothWorkFor(next, face).rects.push(rect)
    history.push(next)
    applyState(next)
  }

  controls.render()
  viewer.start()

  // Browser build: restore the last-loaded template from IndexedDB (FR-LOAD-2).
  // Guard against clobbering: if the user already loaded a template or opened a
  // project before this async read resolves, do NOT overwrite their state.
  if (!window.boxmaker) {
    loadLastTemplate()
      .then((file) => {
        if (file && templateFile === null) loadModel(file)
      })
      .catch((err) => console.warn('template restore failed:', err))
  }

  // Undo/redo accelerators: Cmd/Ctrl+Z, Shift+Cmd/Ctrl+Z (or Ctrl+Y).
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentFace) {
      const t = e.target as HTMLElement | null
      if (!t || !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) viewer.clearSelection()
      return
    }
    const mod = e.metaKey || e.ctrlKey
    if (!mod) return
    const key = e.key.toLowerCase()
    // Cmd/Ctrl+N/S/O: on desktop the native menu owns these accelerators.
    if (!window.boxmaker && (key === 's' || key === 'o' || key === 'n')) {
      e.preventDefault() // also suppresses the browser's own new-window / save / open
      if (key === 'n') {
        void newProject()
      } else if (key === 'o') {
        void openProject()
      } else {
        // Commit a half-typed number field first (its `change` fires on blur).
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
        void saveProject(e.shiftKey)
      }
    } else if (key === 'z') {
      e.preventDefault()
      applyState(e.shiftKey ? history.redo() : history.undo())
    } else if (key === 'y') {
      e.preventDefault()
      applyState(history.redo())
    }
  })
}

/** Find the FaceWork for `face` in `state`, creating it if absent. */
/** Width × depth × height (mm) of all pieces' combined bounding box. */
function boundsSize(pieces: MeshPiece[]): [number, number, number] | null {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of pieces) {
    const v = p.mesh.vertices
    for (let i = 0; i < v.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (v[i + k] < min[k]) min[k] = v[i + k]
        if (v[i + k] > max[k]) max[k] = v[i + k]
      }
    }
  }
  if (!Number.isFinite(min[0])) return null
  return [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
}

function faceWorkFor(state: ProjectState, face: FacePlane): ProjectState['faces'][number] {
  const existing = state.faces.find((fw) => sameFace(fw.face, face))
  if (existing) return existing
  const fw = { face, placements: [] }
  state.faces.push(fw)
  return fw
}

/** Find the SmoothWork for `face` in `state`, creating it if absent. */
function smoothWorkFor(state: ProjectState, face: FacePlane): ProjectState['smoothed'][number] {
  const existing = state.smoothed.find((sw) => sameFace(sw.face, face))
  if (existing) return existing
  const sw = { face, rects: [] }
  state.smoothed.push(sw)
  return sw
}

/** Use the Electron bridge when present; otherwise a browser file picker. */
async function loadTemplate(): Promise<StlFile | null> {
  if (window.boxmaker) return window.boxmaker.loadTemplate()
  const { name, buffer } = await pickFile('.stl,model/stl')
  return { name, data: new Uint8Array(buffer) }
}

/** Decode an image file to raw RGBA pixels, trimmed to its artwork bounds. */
async function decodeImage(file: File): Promise<ImageSource> {
  const bmp = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  canvas.width = bmp.width
  canvas.height = bmp.height
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(bmp, 0, 0)
  const { data } = ctx.getImageData(0, 0, bmp.width, bmp.height)
  // Crop the empty margin so the placement box matches the visible image.
  return trimToContent({ width: bmp.width, height: bmp.height, rgba: data }, DEFAULT_CUT)
}

/** Decode a `data:` URL's base64 payload to raw bytes (for the desktop save bridge). */
function dataUrlToBytes(dataUrl: string): Uint8Array {
  const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

bootstrap().catch((err) => {
  console.error(err)
  document.body.innerHTML = `<pre style="padding:1rem;color:#c00">${String(err)}</pre>`
})
