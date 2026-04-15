document.addEventListener('DOMContentLoaded', async () => {
  const toggleSwitch = document.getElementById('toggleSwitch');
  const statusText = document.getElementById('statusText');

  // Load saved state
  const result = await chrome.storage.local.get(['isEnabled']);
  const isEnabled = result.isEnabled || false;
  toggleSwitch.checked = isEnabled;
  statusText.textContent = isEnabled ? 'On' : 'Off';

  // Handle switch toggle
  toggleSwitch.addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    await chrome.storage.local.set({ isEnabled: enabled });
    statusText.textContent = enabled ? 'On' : 'Off';

    // Notify background script and content scripts
    chrome.runtime.sendMessage({ action: 'toggle', enabled: enabled });

    // If enabled and user is on a Google Form page, inject script
    if (enabled) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab.url && tab.url.includes('docs.google.com/forms')) {
        chrome.tabs.sendMessage(tab.id, { action: 'startLogging' });
      }
    }
  });
});

