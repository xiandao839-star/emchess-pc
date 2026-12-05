/**
 * Main Window Preload — exposes a minimal, neutral IPC bridge to the renderer UI.
 */

import { contextBridge, ipcRenderer } from 'electron';

export interface RendererSettingsPayload {
  strengthProfile: 'natural' | 'master' | 'max';
  searchModeKey: string;
  autoMoveEnabled: boolean;
  autoChatEnabled: boolean;
  chatIntensity: 'low' | 'medium' | 'high';
  attackStyleEnabled: boolean;
  openingBookEnabled: boolean;
  cloudBookEnabled: boolean;
  ponderEnabled: boolean;
  autoAnalyzeOnTurn: boolean;
}

contextBridge.exposeInMainWorld('emchess', {
  getInitialState: () => ipcRenderer.invoke('app:get-state'),
  getWebviewPreloadPath: () => ipcRenderer.invoke('app:get-webview-preload'),
  analyzeNow: () => ipcRenderer.invoke('engine:analyze-now'),
  applyManualMove: (uciMove: string) => ipcRenderer.invoke('board:manual-move', uciMove),
  newGame: () => ipcRenderer.invoke('board:new-game'),
  toggleSide: (redBottom: boolean) => ipcRenderer.invoke('board:toggle-side', redBottom),
  updateSettings: (partial: Partial<RendererSettingsPayload>) =>
    ipcRenderer.invoke('settings:update', partial),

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
});
