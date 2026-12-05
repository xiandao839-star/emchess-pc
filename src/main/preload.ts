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
  customChatPresetsText: string;
  chatCooldownSec: number;
  autoFlowEnabled: boolean;
  autoResetSessionEnabled: boolean;
  headlessSessionCount: number;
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
  newGame: () => ipcRenderer.invoke('board:new-game'),
  toggleSide: (redBottom: boolean) => ipcRenderer.invoke('board:toggle-side', redBottom),
  updateSettings: (partial: Partial<RendererSettingsPayload>) =>
    ipcRenderer.invoke('settings:update', partial),
  resetGuestSession: () => ipcRenderer.invoke('session:reset'),

  // Headless Multi-Session Runner IPC
  getHeadlessStats: () => ipcRenderer.invoke('headless:get-stats'),
  startHeadless: (count: number) => ipcRenderer.invoke('headless:start', count),
  stopHeadless: () => ipcRenderer.invoke('headless:stop'),

  // Hidden Black-Box Diagnostics channel
  setDebugMode: (enabled: boolean) => ipcRenderer.invoke('debug:set-mode', enabled),
  copyDebugLog: () => ipcRenderer.invoke('debug:copy-log'),
  saveDebugLog: () => ipcRenderer.invoke('debug:save-log'),
  clearDebugBuffer: () => ipcRenderer.invoke('debug:clear-buffer'),
  openInspector: () => ipcRenderer.invoke('debug:open-inspector'),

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
  onHeadlessStats: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('headless:stats', handler);
    return () => ipcRenderer.removeListener('headless:stats', handler);
  },
  onDebugLine: (cb: (line: string) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, line: string) => cb(line);
    ipcRenderer.on('debug:line', handler);
    return () => ipcRenderer.removeListener('debug:line', handler);
  },
  onDebugStatus: (cb: (payload: unknown) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on('debug:status', handler);
    return () => ipcRenderer.removeListener('debug:status', handler);
  },
});
