const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, fn) => {
  const h = (_e, data) => fn(data);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('pet', {
  platform: process.platform,
  config: () => ipcRenderer.invoke('pet:config'),
  onConfig: fn => on('pet:config', fn),
  theme: () => ipcRenderer.invoke('theme:get'),
  onTheme: fn => on('theme:update', fn),
  layout: () => ipcRenderer.invoke('pet:layout'),
  onLayout: fn => on('pet:layout', fn),
  mouse: capture => ipcRenderer.send('pet:mouse', !!capture),
  drag: (dx, dy) => ipcRenderer.send('pet:drag', { dx, dy }),
  dragEnd: () => ipcRenderer.send('pet:dragEnd'),
  click: () => ipcRenderer.send('pet:click'),
  menu: () => ipcRenderer.send('pet:menu'),
  focusSelf: () => ipcRenderer.send('pet:focus'),
  onCompose: fn => on('pet:compose', fn),
  tasks: () => ipcRenderer.invoke('tasks:get'),
  onTasks: fn => on('tasks:update', fn),
  openThread: key => ipcRenderer.send('t3:openThread', String(key)),
  threadAction: (key, action) => ipcRenderer.invoke('thread:action', { key, action }),
  launchProjects: () => ipcRenderer.invoke('thread:projects'),
  launchThread: req => ipcRenderer.invoke('thread:launch', req),
  enableActions: () => ipcRenderer.invoke('actions:enable'),
});
