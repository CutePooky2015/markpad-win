'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 模拟 WKWebView 的 messageHandlers，让现有前端 app.js 无需改动即可复用
contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    native: {
      postMessage: function (body) {
        ipcRenderer.send('native', body);
      }
    }
  }
});

// 主进程事件 → 前端 window.MarkPad.<event>(payload)
contextBridge.exposeInMainWorld('markpadHost', {
  subscribe: function (fn) {
    ipcRenderer.on('native-event', function (_event, name, payload) {
      fn(name, payload);
    });
  }
});
