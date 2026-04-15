let isLoggingEnabled = false;
let observer = null;
let extractFormDataDebounceTimer = null;
const GPT_ANSWER_CACHE = new Map(); // Cache: formSignature -> { answers: Map<questionKey, correctAnswer> }

// Helper function to check if extension context is still valid
function isExtensionContextValid() {
  try {
    // Try to access chrome.runtime.id - this will throw if context is invalidated
    return chrome.runtime && chrome.runtime.id !== undefined;
  } catch (error) {
    return false;
  }
}

// Function to check and update logging state
async function checkAndUpdateState() {
  // Check if extension context is still valid
  if (!isExtensionContextValid()) {
    console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
    isLoggingEnabled = false;
    stopLogging();
    return;
  }

  try {
    const result = await chrome.storage.local.get(['isEnabled']);
    const shouldBeEnabled = result.isEnabled || false;
    
    if (shouldBeEnabled && !isLoggingEnabled) {
      console.log('%c[Form Buddy] Tool turned ON', 'color: #4CAF50; font-weight: bold; font-size: 14px;');
      isLoggingEnabled = true;
      startLogging();
    } else if (!shouldBeEnabled && isLoggingEnabled) {
      console.log('%c[Form Buddy] Tool turned OFF', 'color: #f44336; font-weight: bold; font-size: 14px;');
      isLoggingEnabled = false;
      stopLogging();
    }
  } catch (error) {
    // Extension context invalidated - extension was reloaded
    if (error.message && error.message.includes('Extension context invalidated')) {
      console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
      isLoggingEnabled = false;
      stopLogging();
    } else {
      console.error('%c[Form Buddy] Error checking state:', 'color: #f44336; font-weight: bold;', error);
    }
  }
}

// Listen for storage changes (when user toggles switch)
try {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    try {
      if (areaName === 'local' && changes.isEnabled) {
        checkAndUpdateState();
      }
    } catch (error) {
      if (error.message && error.message.includes('Extension context invalidated')) {
        console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
      }
    }
  });
} catch (error) {
  console.warn('%c[Form Buddy] Could not set up storage listener:', 'color: #FF9800; font-weight: bold;', error);
}

// Listen for messages from popup/background
try {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Check if extension context is still valid
    if (!isExtensionContextValid()) {
      console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
      sendResponse({ success: false, error: 'Extension context invalidated' });
      return true;
    }

    try {
      if (message.action === 'startLogging') {
        if (!isLoggingEnabled) {
          console.log('%c[Form Buddy] Tool turned ON', 'color: #4CAF50; font-weight: bold; font-size: 14px;');
        }
        isLoggingEnabled = true;
        startLogging();
        sendResponse({ success: true });
      } else if (message.action === 'stopLogging') {
        if (isLoggingEnabled) {
          console.log('%c[Form Buddy] Tool turned OFF', 'color: #f44336; font-weight: bold; font-size: 14px;');
        }
        isLoggingEnabled = false;
        stopLogging();
        sendResponse({ success: true });
      } else if (message.action === 'checkStatus') {
        sendResponse({ enabled: isLoggingEnabled });
      } else if (message.action === 'refreshState') {
        checkAndUpdateState().then(() => {
          sendResponse({ success: true });
        }).catch((error) => {
          sendResponse({ success: false, error: error.message });
        });
        return true; // Keep channel open for async
      }
    } catch (error) {
      if (error.message && error.message.includes('Extension context invalidated')) {
        console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
        sendResponse({ success: false, error: 'Extension context invalidated' });
      } else {
        console.error('%c[Form Buddy] Error handling message:', 'color: #f44336; font-weight: bold;', error);
        sendResponse({ success: false, error: error.message });
      }
    }
    return true; // Keep channel open for async response
  });
} catch (error) {
  console.warn('%c[Form Buddy] Could not set up message listener:', 'color: #FF9800; font-weight: bold;', error);
}

// Check initial state when page loads
checkAndUpdateState();

// Also check when page becomes visible (handles tab switching)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    checkAndUpdateState();
  }
});

// Check state periodically as a fallback (every 2 seconds)
let stateCheckInterval = setInterval(() => {
  if (!isExtensionContextValid()) {
    clearInterval(stateCheckInterval);
    console.warn('%c[Form Buddy] Extension context invalidated. Stopping periodic checks. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
    isLoggingEnabled = false;
    stopLogging();
    return;
  }
  checkAndUpdateState();
}, 2000);

function startLogging() {
  if (observer) return; // Already observing
  
  // Initial scan
  extractFormData();

  // Set up observer for dynamic content (debounced - Google Forms fires many mutations on each click)
  observer = new MutationObserver(() => {
    if (extractFormDataDebounceTimer) clearTimeout(extractFormDataDebounceTimer);
    extractFormDataDebounceTimer = setTimeout(() => {
      extractFormDataDebounceTimer = null;
      extractFormData();
    }, 500);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });
}

function stopLogging() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
}

function normalizeNewlines(text) {
  return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Trim only horizontal whitespace at the ends so leading/trailing line breaks stay intact.
function trimHorizontalEnds(text) {
  return String(text || '').replace(/^[\t \u00a0\u200b]+|[\t \u00a0\u200b]+$/g, '');
}

// Prefer rendered line breaks (e.g. <br>, block layout) over raw textContent.
function getInnerTextPreservingBreaks(el) {
  if (!el) return '';
  const raw = typeof el.innerText === 'string' ? el.innerText : el.textContent;
  return trimHorizontalEnds(normalizeNewlines(raw));
}

// Mark true <pre> blocks as fenced markdown so the model keeps code layout literally.
function liftPreBlocksToMarkdownFences(container, baseInnerText) {
  let out = normalizeNewlines(baseInnerText);
  const pres = container.querySelectorAll('pre');
  pres.forEach((pre) => {
    const block = trimHorizontalEnds(normalizeNewlines(pre.innerText || pre.textContent || ''));
    if (!block) return;
    const fenced = '\n```\n' + block + '\n```\n';
    const idx = out.indexOf(block);
    if (idx !== -1) {
      out = out.slice(0, idx) + fenced + out.slice(idx + block.length);
    } else {
      out += fenced;
    }
  });
  return out;
}

// Wrap inline <code> (not inside <pre>) in backticks when it helps preserve "code-like" spans.
function liftInlineCodeToBackticks(container, baseText) {
  let out = baseText;
  container.querySelectorAll('code').forEach((code) => {
    if (code.closest('pre')) return;
    const snippet = trimHorizontalEnds(normalizeNewlines(code.innerText || code.textContent || ''));
    if (!snippet || snippet.includes('`')) return;
    const first = out.indexOf(snippet);
    if (first === -1) return;
    if (out.indexOf(snippet, first + 1) !== -1) return;
    const wrapped = '`' + snippet + '`';
    out = out.slice(0, first) + wrapped + out.slice(first + snippet.length);
  });
  return out;
}

function extractExactQuestionText(questionEl) {
  const questionTextSelectors = [
    'div[role="heading"]',
    '.freebirdFormviewerViewItemsItemItemTitle',
    'span[aria-label]',
    'div[jsname] > div:first-child'
  ];

  let container = null;
  for (const selector of questionTextSelectors) {
    const qText = questionEl.querySelector(selector);
    if (!qText) continue;
    const probe = getInnerTextPreservingBreaks(qText);
    if (probe) {
      container = qText;
      break;
    }
  }

  if (container) {
    let text = getInnerTextPreservingBreaks(container);
    text = liftPreBlocksToMarkdownFences(container, text);
    text = liftInlineCodeToBackticks(container, text);
    return text;
  }

  const heading =
    questionEl.querySelector('div[role="heading"], .freebirdFormviewerViewItemsItemItemTitle') || null;
  if (heading) {
    let text = getInnerTextPreservingBreaks(heading);
    text = liftPreBlocksToMarkdownFences(heading, text);
    text = liftInlineCodeToBackticks(heading, text);
    if (text) return text;
  }

  return '';
}

async function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to convert blob to data URL'));
    reader.readAsDataURL(blob);
  });
}

async function toBase64DataUrlFromImageSrc(src) {
  if (!src) return null;
  if (src.startsWith('data:image/')) return src;

  try {
    const response = await fetch(src, { method: 'GET', credentials: 'omit' });
    if (!response.ok) return null;
    const blob = await response.blob();
    return await blobToDataUrl(blob);
  } catch (error) {
    console.warn('%c[Form Buddy] Could not convert image to base64:', 'color: #FF9800; font-weight: bold;', src, error?.message || error);
    return null;
  }
}

async function getQuestionImageBase64List(questionEl, maxImages = 2) {
  if (!questionEl) return [];

  const imageEls = Array.from(questionEl.querySelectorAll('img'));
  const uniqueSrcs = [];

  imageEls.forEach((img) => {
    const src = img.currentSrc || img.src || '';
    if (!src || uniqueSrcs.includes(src)) return;
    uniqueSrcs.push(src);
  });

  const selectedSrcs = uniqueSrcs.slice(0, maxImages);
  const base64Images = [];
  for (const src of selectedSrcs) {
    const dataUrl = await toBase64DataUrlFromImageSrc(src);
    if (dataUrl && dataUrl.startsWith('data:image/')) {
      base64Images.push(dataUrl);
    }
  }

  return base64Images;
}

function extractFormData() {
  if (!isLoggingEnabled) return;

  const formData = {
    title: '',
    questions: []
  };

  // Extract form title
  const titleElement = document.querySelector('[data-params*="title"]') || 
                       document.querySelector('div[role="heading"]') ||
                       document.querySelector('h1');
  if (titleElement) {
    formData.title = titleElement.textContent.trim();
  }

  // Find all question containers
  // Google Forms uses various selectors, we'll check multiple
  const questionSelectors = [
    'div[role="listitem"]',
    'div[data-params*="question"]',
    '.freebirdFormviewerViewItemsItemItem'
  ];

  let questionElements = [];
  for (const selector of questionSelectors) {
    questionElements = document.querySelectorAll(selector);
    if (questionElements.length > 0) break;
  }

  // If no questions found with those selectors, try a more general approach
  if (questionElements.length === 0) {
    questionElements = document.querySelectorAll('div[jsname], div[data-item-id]');
  }

  questionElements.forEach((questionEl, index) => {
    const questionData = {
      number: index + 1,
      question: '',
      type: '',
      options: [],
      element: questionEl  // Store reference to the question element
    };

    questionData.question = extractExactQuestionText(questionEl);

    // Determine question type and extract options
    const hasRadioButtons = questionEl.querySelector('input[type="radio"]');
    const hasCheckboxes = questionEl.querySelector('input[type="checkbox"]');
    const hasDropdown = questionEl.querySelector('select, div[role="listbox"]');
    const hasTextInput = questionEl.querySelector('input[type="text"], textarea');
    const hasScale = questionEl.querySelector('div[role="radiogroup"]');

    if (hasRadioButtons || hasScale) {
      questionData.type = 'Multiple Choice / Scale';
      extractOptions(questionEl, questionData.options, 'radio');
    } else if (hasCheckboxes) {
      questionData.type = 'Checkboxes';
      extractOptions(questionEl, questionData.options, 'checkbox');
    } else if (hasDropdown) {
      questionData.type = 'Dropdown';
      extractDropdownOptions(questionEl, questionData.options);
    } else if (hasTextInput) {
      questionData.type = 'Short Answer / Paragraph';
    } else {
      questionData.type = 'Unknown';
    }

    // Only add if we found a question
    if (questionData.question) {
      formData.questions.push(questionData);
    }
  });

  // Log the extracted data
  if (formData.questions.length > 0) {
    console.group('%c[Form Buddy] Form Data Extracted', 'color: #2196F3; font-weight: bold; font-size: 14px;');
    if (formData.title) {
      console.log('%cTitle:', 'color: #FF9800; font-weight: bold;', formData.title);
    }
    console.log('%cTotal Questions:', 'color: #FF9800; font-weight: bold;', formData.questions.length);
    console.log('');
    
    formData.questions.forEach((q, idx) => {
      console.group(`%cQuestion ${q.number}`, 'color: #4CAF50; font-weight: bold;');
      console.log('%cQuestion text (exact):', 'color: #4CAF50; font-weight: bold;', q.question);
      console.log('%cType:', 'color: #9C27B0; font-weight: bold;', q.type);
      if (q.options.length > 0) {
        console.log('%cAnswer Options:', 'color: #9C27B0; font-weight: bold;', `(${q.options.length} options)`);
        q.options.forEach((opt, optIdx) => {
          console.log(`  ${optIdx + 1}. ${opt}`);
        });
      } else {
        console.log('%cAnswer Options:', 'color: #9C27B0; font-weight: bold;', 'None (free text input)');
      }
      console.groupEnd();
    });
    console.groupEnd();
    
    // Get correct answers from GPT
    getCorrectAnswers(formData);
  }
}

// Function to fetch API key from background script
async function getApiKey() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getApiKey' });
    return response?.apiKey || null;
  } catch (error) {
    if (error.message && error.message.includes('Extension context invalidated')) {
      console.warn('%c[Form Buddy] Extension context invalidated. Please refresh the page.', 'color: #FF9800; font-weight: bold;');
    } else {
      console.error('%c[Form Buddy] Error loading API key:', 'color: #f44336; font-weight: bold;', error);
    }
    return null;
  }
}

// Generate a cache key for a form (stable identifier for the same form)
function getFormSignature(formData) {
  const parts = [formData.title || ''];
  formData.questions.forEach(q => {
    parts.push(`${q.number}:${q.question}:${q.options.join('|')}`);
  });
  return parts.join('||');
}

// Generate a cache key for a single question
function getQuestionKey(question) {
  return `${question.number}:${question.question}:${question.options.join('|')}`;
}

// Function to get correct answers from GPT (cached - only calls GPT once per form)
async function getCorrectAnswers(formData) {
  const formSignature = getFormSignature(formData);
  let cached = GPT_ANSWER_CACHE.get(formSignature);

  // If we have cached answers, just re-apply highlights (no GPT calls)
  if (cached) {
    for (const question of formData.questions) {
      const qKey = getQuestionKey(question);
      const correctAnswer = cached.get(qKey);
      if (correctAnswer) {
        highlightCorrectAnswer(question, correctAnswer);
      }
    }
    return;
  }

  const apiKey = await getApiKey();
  if (!apiKey) {
    console.error('%c[Form Buddy] Could not load API key. Please check gpt-key.txt', 'color: #f44336; font-weight: bold;');
    return;
  }

  console.log('%c[Form Buddy] Getting correct answers from GPT...', 'color: #2196F3; font-weight: bold;');
  cached = new Map();

  // Process each question
  for (const question of formData.questions) {
    try {
      const correctAnswer = await askGPT(question, apiKey);
      if (correctAnswer) {
        cached.set(getQuestionKey(question), correctAnswer);
        console.group(`%c[Form Buddy] Correct Answer for Question ${question.number}`, 'color: #4CAF50; font-weight: bold; font-size: 14px;');
        console.log('%cQuestion:', 'color: #FF9800; font-weight: bold;', question.question);
        console.log('%cCorrect Answer:', 'color: #4CAF50; font-weight: bold; font-size: 16px;', correctAnswer);
        console.groupEnd();
        
        highlightCorrectAnswer(question, correctAnswer);
      }
    } catch (error) {
      console.error(`%c[Form Buddy] Error getting answer for question ${question.number}:`, 'color: #f44336; font-weight: bold;', error);
    }
  }

  if (cached.size > 0) {
    GPT_ANSWER_CACHE.set(formSignature, cached);
  }
}

// Function to call GPT API
async function askGPT(question, apiKey) {
  let prompt = `You are an expert at answering quiz and test questions. Given the following question and answer options, determine the correct answer.

Question (preserve all line breaks; text between triple backticks is a literal code block):
${question.question}

Question Type: ${question.type}`;

  if (question.options.length > 0) {
    prompt += `\n\nAnswer Options:\n`;
    question.options.forEach((opt, idx) => {
      prompt += `${idx + 1}. ${opt}\n`;
    });
    prompt += `\nPlease provide the correct answer. Respond with only the answer option number and text (e.g., "1. Option Text") or just the text if it's a free text question.`;
  } else {
    prompt += `\n\nThis is a free text question. Provide a reasonable answer.`;
  }

  try {
    const questionImagesBase64 = await getQuestionImageBase64List(question.element, 2);
    const userContent = [{ type: 'text', text: prompt }];
    questionImagesBase64.forEach((base64Image) => {
      userContent.push({
        type: 'image_url',
        image_url: {
          url: base64Image
        }
      });
    });

    const requestPayload = {
      model: 'gpt-5.4',
      messages: [
        {
          role: 'system',
          content: `You are an AP Computer Science A (AP CSA) tutoring assistant helping answer quiz and test questions.
Prioritize AP CSA-aligned reasoning, Java fundamentals, and curriculum-appropriate terminology.
If a question is ambiguous, choose the answer most consistent with AP CSA standards and exam expectations.
Be concise and direct.

Major AP CSA units:
1. Using Objects and Methods
2. Selection and Iteration
3. Class Creation
4. Data Collections
5. Writing Classes
6. Array
7. ArrayList
8. 2D Array
9. Inheritance
10. Recursion

When you are unsure, reason through the options and choose the single best possible answer based on AP CSA concepts. Do not say you are unsure.`
        },
        {
          role: 'user',
          content: userContent
        }
      ],
      temperature: 0.3,
      max_completion_tokens: 2000
    };
    const requestBody = JSON.stringify(requestPayload);
    console.log('%c[Form Buddy] Exact ChatGPT payload:', 'color: #2196F3; font-weight: bold;', requestBody);

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: requestBody
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(`API Error: ${response.status} - ${errorData.error?.message || response.statusText}`);
    }

    const data = await response.json();
    return data.choices[0]?.message?.content?.trim() || null;
  } catch (error) {
    console.error('%c[Form Buddy] GPT API Error:', 'color: #f44336; font-weight: bold;', error.message);
    throw error;
  }
}

function extractOptions(element, optionsArray, inputType) {
  // Method 1: Find inputs and their labels
  const inputs = element.querySelectorAll(`input[type="${inputType}"]`);
  inputs.forEach(input => {
    // Find the label associated with this input
    const label = input.closest('label') || 
                  input.parentElement.querySelector('label') ||
                  document.querySelector(`label[for="${input.id}"]`);
    
    if (label) {
      const optionText = label.textContent.trim();
      if (optionText && !optionsArray.includes(optionText)) {
        optionsArray.push(optionText);
      }
    } else {
      // Try to find text near the input
      const parent = input.parentElement;
      if (parent) {
        const text = parent.textContent.trim();
        if (text && !optionsArray.includes(text)) {
          optionsArray.push(text);
        }
      }
    }
  });

  // Method 2: Find options in divs with role="radio" or role="checkbox"
  const roleElements = element.querySelectorAll('[role="radio"], [role="checkbox"]');
  roleElements.forEach(el => {
    // Get text content, but try to find the actual option text
    const optionText = el.textContent.trim();
    // Also check for aria-label
    const ariaLabel = el.getAttribute('aria-label');
    const textToAdd = ariaLabel || optionText;
    
    if (textToAdd && !optionsArray.includes(textToAdd)) {
      optionsArray.push(textToAdd);
    }
  });

  // Method 3: Look for option containers with specific Google Forms classes
  const optionContainers = element.querySelectorAll('[data-value], [jsname*="option"], .docssharedWizToggleLabeledLabelText');
  optionContainers.forEach(container => {
    const text = container.textContent.trim();
    if (text && text.length > 0 && !optionsArray.includes(text)) {
      optionsArray.push(text);
    }
  });

  // Method 4: Look for spans or divs that contain option text (common in Google Forms)
  const allTextElements = element.querySelectorAll('span, div');
  allTextElements.forEach(el => {
    // Skip if it's the question text itself
    const isQuestionText = el.closest('[role="heading"]') || 
                          el.classList.contains('freebirdFormviewerViewItemsItemItemTitle');
    if (isQuestionText) return;
    
    const text = el.textContent.trim();
    // Only add if it looks like an option (not too long, not empty)
    if (text && text.length < 200 && !optionsArray.includes(text)) {
      // Check if this element is near a radio/checkbox input
      const nearbyInput = el.closest('label')?.querySelector('input[type="radio"], input[type="checkbox"]') ||
                         el.parentElement?.querySelector('input[type="radio"], input[type="checkbox"]');
      if (nearbyInput) {
        optionsArray.push(text);
      }
    }
  });
}

// Function to highlight the correct answer on the page
function highlightCorrectAnswer(question, correctAnswerText) {
  if (!question.element) return;
  
  // Parse the correct answer to find which option it matches
  let matchedOptionIndex = -1;
  let matchedOptionText = '';
  
  // Try to extract option number from response (e.g., "1. Option Text" or just "1")
  const numberMatch = correctAnswerText.match(/^(\d+)\.?\s*(.*)/);
  if (numberMatch) {
    const optionNum = parseInt(numberMatch[1]);
    if (optionNum > 0 && optionNum <= question.options.length) {
      matchedOptionIndex = optionNum - 1;
      matchedOptionText = question.options[matchedOptionIndex];
    }
  }
  
  // If no number match, try to find by text similarity
  if (matchedOptionIndex === -1 && question.options.length > 0) {
    const normalizedAnswer = correctAnswerText.toLowerCase().trim();
    question.options.forEach((opt, idx) => {
      const normalizedOpt = opt.toLowerCase().trim();
      // Check if the answer text contains the option or vice versa
      if (normalizedAnswer.includes(normalizedOpt) || normalizedOpt.includes(normalizedAnswer)) {
        matchedOptionIndex = idx;
        matchedOptionText = opt;
      }
    });
  }
  
  if (matchedOptionIndex === -1) {
    console.warn(`%c[Form Buddy] Could not match answer for question ${question.number}:`, 'color: #FF9800; font-weight: bold;', correctAnswerText);
    return;
  }
  
  // Find the DOM element for this option
  const questionEl = question.element;
  let optionElement = null;
  
  // Try different methods to find the option element
  if (question.type.includes('Multiple Choice') || question.type.includes('Scale')) {
    // For radio buttons
    const inputs = questionEl.querySelectorAll('input[type="radio"]');
    if (inputs[matchedOptionIndex]) {
      optionElement = inputs[matchedOptionIndex].closest('label') || 
                     inputs[matchedOptionIndex].parentElement;
    }
    
    // Also try role="radio" elements
    if (!optionElement) {
      const radioElements = questionEl.querySelectorAll('[role="radio"]');
      if (radioElements[matchedOptionIndex]) {
        optionElement = radioElements[matchedOptionIndex];
      }
    }
  } else if (question.type === 'Checkboxes') {
    // For checkboxes
    const inputs = questionEl.querySelectorAll('input[type="checkbox"]');
    if (inputs[matchedOptionIndex]) {
      optionElement = inputs[matchedOptionIndex].closest('label') || 
                     inputs[matchedOptionIndex].parentElement;
    }
    
    // Also try role="checkbox" elements
    if (!optionElement) {
      const checkboxElements = questionEl.querySelectorAll('[role="checkbox"]');
      if (checkboxElements[matchedOptionIndex]) {
        optionElement = checkboxElements[matchedOptionIndex];
      }
    }
  } else if (question.type === 'Dropdown') {
    // For dropdowns, we'll highlight the select element itself
    optionElement = questionEl.querySelector('select, [role="listbox"]');
  }
  
  // If still not found, try to find by text content
  if (!optionElement && question.options.length > 0) {
    const allElements = questionEl.querySelectorAll('label, span, div, [role="radio"], [role="checkbox"]');
    allElements.forEach(el => {
      const text = el.textContent.trim();
      if (text === matchedOptionText || text.includes(matchedOptionText)) {
        optionElement = el;
      }
    });
  }
  
  // Apply highlighting (small gray box to indicate correct answer)
  if (optionElement) {
    // Inject highlight styles once if not already present
    if (!document.getElementById('form-buddy-highlight-styles')) {
      const style = document.createElement('style');
      style.id = 'form-buddy-highlight-styles';
      style.textContent = '.form-buddy-highlight { position: relative !important; } .form-buddy-highlight::before { content: "" !important; position: absolute !important; left: -6px !important; top: 50% !important; transform: translateY(-50%) !important; width: 2px !important; height: 2px !important; border-radius: 50% !important; background-color: #9e9e9e !important; }';
      document.head.appendChild(style);
    }
    
    // Remove any existing highlights first
    questionEl.querySelectorAll('.form-buddy-highlight').forEach(el => {
      el.classList.remove('form-buddy-highlight');
      el.style.removeProperty('background-color');
      el.style.removeProperty('border');
      el.style.removeProperty('border-radius');
      el.style.removeProperty('padding');
      el.style.removeProperty('box-shadow');
    });
    
    // Add class for gray dot indicator
    optionElement.classList.add('form-buddy-highlight');
    
    console.log(`%c[Form Buddy] Highlighted answer for question ${question.number}`, 'color: #4CAF50; font-weight: bold;');
  } else {
    console.warn(`%c[Form Buddy] Could not find DOM element to highlight for question ${question.number}`, 'color: #FF9800; font-weight: bold;');
  }
}

function extractDropdownOptions(element, optionsArray) {
  // Method 1: Standard select element
  const select = element.querySelector('select');
  if (select) {
    Array.from(select.options).forEach(option => {
      if (option.value && option.text) {
        const text = option.text.trim();
        if (text && !optionsArray.includes(text)) {
          optionsArray.push(text);
        }
      }
    });
  }
  
  // Method 2: Custom Google Forms dropdowns
  const listbox = element.querySelector('[role="listbox"]');
  if (listbox) {
    const items = listbox.querySelectorAll('[role="option"]');
    items.forEach(item => {
      const text = item.textContent.trim();
      const ariaLabel = item.getAttribute('aria-label');
      const textToAdd = ariaLabel || text;
      if (textToAdd && !optionsArray.includes(textToAdd)) {
        optionsArray.push(textToAdd);
      }
    });
  }
  
  // Method 3: Look for dropdown option containers
  const optionDivs = element.querySelectorAll('[data-value], [jsname*="option"]');
  optionDivs.forEach(div => {
    const text = div.textContent.trim();
    if (text && !optionsArray.includes(text)) {
      optionsArray.push(text);
    }
  });
}

