// Background service worker for Form Buddy

let apiKeyCache = null;

chrome.runtime.onInstalled.addListener(() => {
  // Set default state
  chrome.storage.local.set({ isEnabled: false });
});

// Load API key on startup
loadApiKey();

async function loadApiKey() {
  try {
    const response = await fetch(chrome.runtime.getURL('gpt-key.txt'));
    const key = await response.text();
    apiKeyCache = key.trim();
    console.log('[Form Buddy] API key loaded');
  } catch (error) {
    console.error('[Form Buddy] Error loading API key:', error);
  }
}

// Listen for messages from popup and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'toggle') {
    // Broadcast to all tabs
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach(tab => {
        if (tab.url && tab.url.includes('docs.google.com/forms')) {
          chrome.tabs.sendMessage(tab.id, {
            action: message.enabled ? 'startLogging' : 'stopLogging'
          }).catch(() => {
            // Tab might not have content script loaded yet, ignore
          });
        }
      });
    });
    sendResponse({ success: true });
  } else if (message.action === 'getApiKey') {
    // Return cached API key or load it
    if (apiKeyCache) {
      sendResponse({ apiKey: apiKeyCache });
    } else {
      loadApiKey().then(() => {
        sendResponse({ apiKey: apiKeyCache });
      }).catch(() => {
        sendResponse({ apiKey: null });
      });
      return true; // Keep channel open for async
    }
  }
  return true; // Keep message channel open for async response
});

// Handle tab updates to inject script on Google Forms pages
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url && tab.url.includes('docs.google.com/forms')) {
    // Wait a bit for content script to be ready, then notify it
    setTimeout(() => {
      chrome.storage.local.get(['isEnabled'], (result) => {
        if (result.isEnabled) {
          // Try to send message, if it fails, the content script will check state on its own
          chrome.tabs.sendMessage(tabId, { action: 'refreshState' }).catch(() => {
            // Content script will check state automatically via storage listener
          });
        }
      });
    }, 500);
  }
});

