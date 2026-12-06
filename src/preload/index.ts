import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import { Channels, type BoxmakerApi, type MenuCommand, type ProjectFile } from '../shared/api'

// The only surface the renderer gets. Each method is a thin pass-through to an
// IPC handler registered in the main process (src/main/index.ts).
const api: BoxmakerApi = {
  openStl: () => ipcRenderer.invoke(Channels.openStl),
  saveStl: (fileName, data) => ipcRenderer.invoke(Channels.saveStl, fileName, data),
  saveImage: (fileName, data) => ipcRenderer.invoke(Channels.saveImage, fileName, data),
  loadTemplate: () => ipcRenderer.invoke(Channels.loadTemplate),
  openProject: () => ipcRenderer.invoke(Channels.openProject),
  saveProject: (suggestedName, data, filePath) =>
    ipcRenderer.invoke(Channels.saveProject, suggestedName, data, filePath),
  onMenuCommand: (handler) => {
    const listener = (_evt: IpcRendererEvent, command: MenuCommand): void => handler(command)
    ipcRenderer.on(Channels.menuCommand, listener)
    return () => ipcRenderer.removeListener(Channels.menuCommand, listener)
  },
  onOpenRecentProject: (handler) => {
    const listener = (_evt: IpcRendererEvent, file: ProjectFile): void => handler(file)
    ipcRenderer.on(Channels.openRecent, listener)
    return () => ipcRenderer.removeListener(Channels.openRecent, listener)
  }
}

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('electron', electronAPI)
  contextBridge.exposeInMainWorld('boxmaker', api)
} else {
  // @ts-expect-error — only reached if contextIsolation is disabled (it isn't).
  window.electron = electronAPI
  // @ts-expect-error — see above.
  window.boxmaker = api
}
