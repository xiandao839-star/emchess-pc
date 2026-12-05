/**
 * Main Window Preload — exposes a typed, safe IPC bridge to the renderer UI.
 */

import { contextBridge, ipcRenderer } from 'electron';

export interface RendererSettingsPayload {
  searchModeKey: string;
  attackStyleEnabled: boolean;
  openingBookEnabled: boolean;
  cloudBookEnabled: boolean;
  ponderEnabled: boolean;
  autoAnalyzeOnTurn: boolean;
  threads: number;
  hashMb: number;
}

contextBridge.exposeInMainWorld('emchess', {
  getInitialState: () => ipcRenderer.invoke('app:get-state'),
  getWebviewPreloadPath: () => ipcRenderer.invoke('app:get-webview-preload'),
  analyzeNow: () => ipcRenderer.invoke('engine:analyze-now'),
  applyManualMove: (uciMove: string) => ipcRenderer.invoke('board:manual-move', uciMove),
  setBoardFen: (fen: string) => ipcRenderer.invoke('board:set-fen', fen),
  newGame: () => ipcRenderer.invoke('board:new-game'),
  toggleSide: (redBottom: boolean) => ipcRenderer.invoke('board:toggle-side', redBottom),
  updateSettings: (partial: Partial<RendererSettingsPayload>) =>
    ipcRenderer.invoke('settings:update', partial),
  selectEngineBinary: () => ipcRenderer.invoke('engine:select-binary'),
  selectNnueFile: () => ipcRenderer.invoke('engine:select-nnue'),
  selectBookFile: () => ipcRenderer.invoke('book:select-file'),
  connectSocketIoUrl: (url: string) => ipcRenderer.invoke('socketio:connect', url),
  disconnectSocketIo: () => ipcRenderer.invoke('socketio:disconnect'),

  onStateUpdate: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('app:state-update', handler);
    return () => ipcRenderer.removeListener('app:state-update', handler);
  },
  onPvUpdate: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('engine:pv-update', handler);
    return () => ipcRenderer.removeListener('engine:pv-update', handler);
  },
  onDecision: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('engine:decision', handler);
    return () => ipcRenderer.removeListener('engine:decision', handler);
  },
  onFrameLog: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('socketio:frame', handler);
    return () => ipcRenderer.removeListener('socketio:frame', handler);
  },
  onAppLog: (cb: (line: string) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, line: string) => cb(line);
    ipcRenderer.on('app:log', handler);
    return () => ipcRenderer.removeListener('app:log', handler);
  },
});
