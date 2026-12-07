// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
// MV3 background service worker: opens the Side Panel when the extension icon is clicked.

async function enableActionSidePanel() {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn("[lc-debug] setPanelBehavior failed:", err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  enableActionSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  enableActionSidePanel();
});

// Fallback if setPanelBehavior is unavailable or overridden.
chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.id != null && chrome.sidePanel?.open) {
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
    } catch (err) {
      console.warn("[lc-debug] sidePanel.open failed:", err);
    }
  }
});
