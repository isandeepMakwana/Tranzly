(() => {
  if (window.__AUTO_PAGE_TRANSLATOR_LOADED__) {
    return;
  }

  window.__AUTO_PAGE_TRANSLATOR_LOADED__ = true;

  const STORAGE_KEYS = {
    autoTranslate: "autoTranslate",
    rules: "rules"
  };

  const SKIP_SELECTOR = [
    "script",
    "style",
    "noscript",
    "template",
    "svg",
    "canvas",
    "code",
    "pre",
    "[translate='no']",
    "[data-auto-page-translator-ignore]"
  ].join(",");

  const TRANSLATABLE_ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
  const CHINESE_TEXT = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  const MAX_TEXT_LENGTH = 1200;
  const BATCH_MAX_CHARS = 3500;
  const BATCH_MAX_ITEMS = 40;
  const FIRST_PAINT_BATCH_ITEMS = 8;
  const VISIBLE_TARGET_LIMIT = 80;
  const VISIBLE_SCAN_NODE_LIMIT = 1600;
  const VISIBLE_PROGRESS_END = 35;
  const BATCH_MARKER_PREFIX = "__APT_";
  const BATCH_MARKER_SUFFIX = "__";
  const MUTATION_TRANSLATE_DELAY_MS = 80;
  const MAX_MUTATION_ROOTS = 40;
  const PROGRESS_UPDATE_INTERVAL_MS = 180;
  const TRANSLATION_CONCURRENCY = 6;

  const translatedTextNodes = new Map();
  const translatedAttributes = new Map();
  const translationCache = new Map();

  let translatorCreationPromise = null;
  let translatorInstance = null;
  let isTranslating = false;
  let observer = null;
  let autoTranslateTimer = null;
  let statusPublishTimer = null;
  let mutationTranslateTimer = null;
  let pendingMutationRoots = new Set();
  let urlWatcherTimer = null;
  let manualOriginalMode = false;
  let lastMatchLogKey = "";
  let lastUrl = location.href;

  let status = {
    state: "ready",
    progress: 0,
    translatedCount: 0,
    totalCount: 0,
    message: "Extension is active and waiting.",
    error: "",
    matchedRule: null,
    autoTranslate: true,
    rulesCount: 0,
    canRestore: false,
    url: location.href
  };

  function hasChromeRuntime() {
    return typeof chrome !== "undefined" && Boolean(chrome.runtime && chrome.storage);
  }

  function sendRuntimeMessage(message) {
    if (!hasChromeRuntime()) {
      return;
    }

    try {
      chrome.runtime.sendMessage(message, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Some restricted pages do not allow extension messaging.
    }
  }

  function logEvent(category, code, message, level = "info", details = {}) {
    sendRuntimeMessage({
      type: "LOG_EVENT",
      entry: {
        category,
        code,
        level,
        message,
        details: {
          url: location.href,
          ...details
        }
      }
    });
  }

  function scheduleStatusPublish() {
    clearTimeout(statusPublishTimer);
    statusPublishTimer = setTimeout(() => {
      sendRuntimeMessage({
        type: "STATUS_UPDATE",
        status: getPublicStatus()
      });
    }, 150);
  }

  function compactWhitespace(value) {
    return value.replace(/\s+/g, " ").trim();
  }

  function normalizeRule(value) {
    return String(value || "")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/g, "")
      .toLowerCase();
  }

  function findMatchingRule(url, rules) {
    const normalizedUrl = String(url || "").toLowerCase();
    return (rules || []).find((rule) => {
      const normalizedRule = normalizeRule(rule);
      return normalizedRule && normalizedUrl.includes(normalizedRule);
    }) || null;
  }

  async function getConfig() {
    const stored = await chrome.storage.local.get(Object.values(STORAGE_KEYS));
    const rules = Array.isArray(stored[STORAGE_KEYS.rules])
      ? stored[STORAGE_KEYS.rules].map(normalizeRule).filter(Boolean)
      : [];

    return {
      rules,
      autoTranslate: stored[STORAGE_KEYS.autoTranslate] !== false
    };
  }

  function getRestorableCount() {
    let attributeCount = 0;
    translatedAttributes.forEach((attrs) => {
      attributeCount += attrs.size;
    });

    return translatedTextNodes.size + attributeCount;
  }

  function setStatus(partial) {
    status = {
      ...status,
      ...partial,
      url: location.href,
      canRestore: getRestorableCount() > 0
    };
    scheduleStatusPublish();
  }

  async function refreshMatchStatus() {
    const config = await getConfig();
    const matchedRule = findMatchingRule(location.href, config.rules);

    setStatus({
      matchedRule,
      autoTranslate: config.autoTranslate,
      rulesCount: config.rules.length
    });

    const matchLogKey = `${location.href}::${matchedRule || "none"}::${config.rules.length}`;
    if (matchLogKey !== lastMatchLogKey) {
      lastMatchLogKey = matchLogKey;

      if (matchedRule) {
        logEvent("rule", "RULE_MATCH", `Matched rule: ${matchedRule}`, "success", { matchedRule });
      } else if (config.rules.length) {
        logEvent("rule", "RULE_NOT_FOUND", "No matching rule found", "warning");
      }
    }

    return { config, matchedRule };
  }

  function isElementSkipped(element) {
    if (!element) {
      return true;
    }

    if (element.closest(SKIP_SELECTOR)) {
      return true;
    }

    if (element.isContentEditable) {
      return true;
    }

    return false;
  }

  function isUsefulText(value) {
    const trimmed = compactWhitespace(value);
    return trimmed.length > 0 && trimmed.length <= MAX_TEXT_LENGTH && CHINESE_TEXT.test(trimmed);
  }

  function preserveOuterWhitespace(original, translated) {
    const leading = original.match(/^\s*/)?.[0] || "";
    const trailing = original.match(/\s*$/)?.[0] || "";
    return `${leading}${translated}${trailing}`;
  }

  function collectTextTargets(root) {
    const targets = [];

    if (root.nodeType === Node.TEXT_NODE) {
      if (
        root.parentElement
        && !isElementSkipped(root.parentElement)
        && !translatedTextNodes.has(root)
        && isUsefulText(root.nodeValue)
      ) {
        targets.push({
          type: "text",
          node: root,
          original: root.nodeValue
        });
      }

      return targets;
    }

    const walker = document.createTreeWalker(
      root,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.parentElement || isElementSkipped(node.parentElement)) {
            return NodeFilter.FILTER_REJECT;
          }

          if (translatedTextNodes.has(node)) {
            return NodeFilter.FILTER_REJECT;
          }

          return isUsefulText(node.nodeValue)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        }
      }
    );

    while (walker.nextNode()) {
      targets.push({
        type: "text",
        node: walker.currentNode,
        original: walker.currentNode.nodeValue
      });
    }

    return targets;
  }

  function isButtonValueTranslatable(element) {
    if (!(element instanceof HTMLInputElement)) {
      return false;
    }

    return ["button", "submit", "reset"].includes(element.type);
  }

  function getElementTargets(root) {
    if (!root || typeof root.querySelectorAll !== "function") {
      return [];
    }

    if (root.nodeType === Node.ELEMENT_NODE) {
      return [root, ...root.querySelectorAll("*")];
    }

    return [...root.querySelectorAll("*")];
  }

  function collectAttributeTargets(root) {
    const targets = [];
    const elements = getElementTargets(root);

    elements.forEach((element) => {
      if (isElementSkipped(element)) {
        return;
      }

      TRANSLATABLE_ATTRIBUTES.forEach((attribute) => {
        const value = element.getAttribute(attribute);
        const translatedForElement = translatedAttributes.get(element);

        if (translatedForElement?.has(attribute) || !value || !isUsefulText(value)) {
          return;
        }

        targets.push({
          type: "attribute",
          element,
          attribute,
          original: value
        });
      });

      if (isButtonValueTranslatable(element)) {
        const translatedForElement = translatedAttributes.get(element);
        if (!translatedForElement?.has("value") && isUsefulText(element.value)) {
          targets.push({
            type: "attribute",
            element,
            attribute: "value",
            original: element.value
          });
        }
      }
    });

    return targets;
  }

  function collectTargets(root = document.body) {
    if (!root) {
      return [];
    }

    return [
      ...collectTextTargets(root),
      ...collectAttributeTargets(root)
    ];
  }

  function addUniqueTarget(target, targets, seenTextNodes, seenAttributes) {
    if (target.type === "text") {
      if (seenTextNodes.has(target.node)) {
        return;
      }

      seenTextNodes.add(target.node);
      targets.push(target);
      return;
    }

    let attributes = seenAttributes.get(target.element);
    if (!attributes) {
      attributes = new Set();
      seenAttributes.set(target.element, attributes);
    }

    if (attributes.has(target.attribute)) {
      return;
    }

    attributes.add(target.attribute);
    targets.push(target);
  }

  function collectTargetsFromRoots(roots) {
    const targets = [];
    const seenTextNodes = new WeakSet();
    const seenAttributes = new WeakMap();

    roots.forEach((root) => {
      collectTargets(root).forEach((target) => {
        addUniqueTarget(target, targets, seenTextNodes, seenAttributes);
      });
    });

    return targets;
  }

  function getTargetElement(target) {
    if (target.type === "text") {
      return target.node?.parentElement || null;
    }

    return target.element || null;
  }

  function rectIsInViewport(rect) {
    if (!rect) {
      return false;
    }

    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 800;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1200;
    return rect.width > 0
      && rect.height > 0
      && rect.bottom >= 0
      && rect.top <= viewportHeight
      && rect.right >= 0
      && rect.left <= viewportWidth;
  }

  function getElementRect(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") {
      return null;
    }

    return element.getBoundingClientRect();
  }

  function isElementInViewport(element) {
    return rectIsInViewport(getElementRect(element));
  }

  function getTargetPriorityFromRect(rect) {
    if (!rect) {
      return Number.MAX_SAFE_INTEGER;
    }

    if (rectIsInViewport(rect)) {
      return Math.max(0, rect.top);
    }

    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 800;
    const distanceFromViewport = rect.top < 0
      ? Math.abs(rect.bottom)
      : Math.abs(rect.top - viewportHeight);

    return 100000 + distanceFromViewport;
  }

  function prioritizeTargets(targets) {
    // getBoundingClientRect forces a synchronous reflow, so measure each element's box
    // at most once per pass. Targets frequently share an element (a text node plus that
    // element's title/value attributes), and the previous code also measured twice per
    // target (once for priority, once for the viewport check).
    const rectCache = new Map();
    const rectForTarget = (target) => {
      const element = getTargetElement(target);
      if (!element) {
        return null;
      }

      if (!rectCache.has(element)) {
        rectCache.set(element, getElementRect(element));
      }

      return rectCache.get(element);
    };

    return targets
      .map((target, index) => ({
        target,
        index,
        priority: getTargetPriorityFromRect(rectForTarget(target))
      }))
      .sort((left, right) => left.priority - right.priority || left.index - right.index)
      .map(({ target }) => target);
  }

  function collectVisibleTextTargets(root, limit) {
    const targets = [];

    if (!root || limit <= 0) {
      return targets;
    }

    if (root.nodeType === Node.TEXT_NODE) {
      if (
        root.parentElement
        && isElementInViewport(root.parentElement)
        && !isElementSkipped(root.parentElement)
        && !translatedTextNodes.has(root)
        && isUsefulText(root.nodeValue)
      ) {
        targets.push({
          type: "text",
          node: root,
          original: root.nodeValue
        });
      }

      return targets;
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

    let visitedNodes = 0;
    while (targets.length < limit && visitedNodes < VISIBLE_SCAN_NODE_LIMIT && walker.nextNode()) {
      visitedNodes += 1;
      const node = walker.currentNode;
      if (
        !node.parentElement
        || isElementSkipped(node.parentElement)
        || translatedTextNodes.has(node)
        || !isUsefulText(node.nodeValue)
        || !isElementInViewport(node.parentElement)
      ) {
        continue;
      }

      targets.push({
        type: "text",
        node,
        original: node.nodeValue
      });
    }

    return targets;
  }

  function collectVisibleAttributeTargets(root, limit) {
    const targets = [];

    if (!root || limit <= 0) {
      return targets;
    }

    function addElementAttributes(element) {
      if (targets.length >= limit || isElementSkipped(element) || !isElementInViewport(element)) {
        return;
      }

      TRANSLATABLE_ATTRIBUTES.forEach((attribute) => {
        if (targets.length >= limit) {
          return;
        }

        const value = element.getAttribute(attribute);
        const translatedForElement = translatedAttributes.get(element);

        if (translatedForElement?.has(attribute) || !value || !isUsefulText(value)) {
          return;
        }

        targets.push({
          type: "attribute",
          element,
          attribute,
          original: value
        });
      });

      if (targets.length >= limit || !isButtonValueTranslatable(element)) {
        return;
      }

      const translatedForElement = translatedAttributes.get(element);
      if (!translatedForElement?.has("value") && isUsefulText(element.value)) {
        targets.push({
          type: "attribute",
          element,
          attribute: "value",
          original: element.value
        });
      }
    }

    if (root.nodeType === Node.ELEMENT_NODE) {
      addElementAttributes(root);
    }

    if (typeof root.querySelectorAll !== "function") {
      return targets;
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let visitedNodes = 0;
    while (targets.length < limit && visitedNodes < VISIBLE_SCAN_NODE_LIMIT && walker.nextNode()) {
      visitedNodes += 1;
      addElementAttributes(walker.currentNode);
    }

    return targets;
  }

  function collectVisibleTargetsFromRoots(roots, limit = VISIBLE_TARGET_LIMIT) {
    const targets = [];
    const seenTextNodes = new WeakSet();
    const seenAttributes = new WeakMap();

    roots.forEach((root) => {
      if (targets.length >= limit) {
        return;
      }

      const remainingForText = limit - targets.length;
      collectVisibleTextTargets(root, remainingForText).forEach((target) => {
        addUniqueTarget(target, targets, seenTextNodes, seenAttributes);
      });

      if (targets.length >= limit) {
        return;
      }

      const remainingForAttributes = limit - targets.length;
      collectVisibleAttributeTargets(root, remainingForAttributes).forEach((target) => {
        addUniqueTarget(target, targets, seenTextNodes, seenAttributes);
      });
    });

    return prioritizeTargets(targets);
  }

  async function getTranslator() {
    if (translatorInstance) {
      return translatorInstance;
    }

    if (translatorCreationPromise) {
      return translatorCreationPromise;
    }

    translatorCreationPromise = (async () => {
      if (!globalThis.Translator || typeof globalThis.Translator.create !== "function") {
        throw new Error("Translator is not available in this Chrome version.");
      }

      const availability = typeof globalThis.Translator.availability === "function"
        ? await globalThis.Translator.availability({
          sourceLanguage: "zh",
          targetLanguage: "en"
        })
        : "available";

      if (availability === "unavailable") {
        throw new Error("Chinese to English translation is unavailable in this Chrome version.");
      }

      translatorInstance = await globalThis.Translator.create({
        sourceLanguage: "zh",
        targetLanguage: "en"
      });

      if (translatorInstance.ready) {
        await translatorInstance.ready;
      }

      return translatorInstance;
    })();

    try {
      return await translatorCreationPromise;
    } catch (error) {
      translatorCreationPromise = null;
      throw error;
    }
  }

  async function translateText(value) {
    const trimmed = compactWhitespace(value);

    if (translationCache.has(trimmed)) {
      return translationCache.get(trimmed);
    }

    const translator = await getTranslator();
    const translated = compactWhitespace(String(await translator.translate(trimmed)));
    const result = translated || trimmed;
    translationCache.set(trimmed, result);
    return result;
  }

  function createBatchMarker(index) {
    return `${BATCH_MARKER_PREFIX}${index}${BATCH_MARKER_SUFFIX}`;
  }

  function createTranslationChunks(texts) {
    const chunks = [];
    let currentChunk = [];
    let currentLength = 0;

    texts.forEach((text) => {
      const markerLength = createBatchMarker(currentChunk.length).length + 2;
      const nextLength = currentLength + markerLength + text.length + 1;
      const shouldStartNewChunk = currentChunk.length > 0
        && (currentChunk.length >= BATCH_MAX_ITEMS || nextLength > BATCH_MAX_CHARS);

      if (shouldStartNewChunk) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentLength = 0;
      }

      currentChunk.push(text);
      currentLength += markerLength + text.length + 1;
    });

    if (currentChunk.length) {
      chunks.push(currentChunk);
    }

    return chunks;
  }

  function buildBatchPayload(texts) {
    return texts
      .map((text, index) => `${createBatchMarker(index)}\n${text}`)
      .join("\n");
  }

  function parseBatchTranslation(rawTranslation, sourceTexts) {
    const output = String(rawTranslation || "");
    const markerPattern = /__APT_(\d+)__/g;
    const markers = [];
    let match = markerPattern.exec(output);

    while (match) {
      markers.push({
        index: Number(match[1]),
        start: match.index,
        end: markerPattern.lastIndex
      });
      match = markerPattern.exec(output);
    }

    if (markers.length !== sourceTexts.length) {
      return null;
    }

    const parsed = new Map();
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index];
      const nextMarker = markers[index + 1];
      const sourceText = sourceTexts[marker.index];
      const translated = compactWhitespace(output.slice(marker.end, nextMarker ? nextMarker.start : output.length));

      if (!sourceText || !translated) {
        return null;
      }

      parsed.set(sourceText, translated);
    }

    return parsed.size === sourceTexts.length ? parsed : null;
  }

  async function translateBatch(texts) {
    if (texts.length === 1) {
      return new Map([[texts[0], await translateText(texts[0])]]);
    }

    const translator = await getTranslator();
    const rawTranslation = await translator.translate(buildBatchPayload(texts));
    const parsed = parseBatchTranslation(rawTranslation, texts);

    if (!parsed) {
      logEvent("translation", "TRANSLATE_BATCH_FALLBACK", "Batch translation fallback used", "warning", {
        count: texts.length
      });
      const fallbackEntries = await Promise.all(texts.map(async (text) => [text, await translateText(text)]));
      return new Map(fallbackEntries);
    }

    parsed.forEach((translated, sourceText) => {
      translationCache.set(sourceText, translated);
    });

    return parsed;
  }

  function getTranslationKey(value) {
    return compactWhitespace(value);
  }

  function yieldToBrowser() {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          setTimeout(resolve, 0);
        });
        return;
      }

      setTimeout(resolve, 0);
    });
  }

  async function translateUniqueTexts(targets, onProgress, onChunkTranslated) {
    const uniqueTexts = [...new Set(targets.map((target) => getTranslationKey(target.original)))];
    const translatedByText = new Map();
    const cachedTexts = new Map();
    const pendingTexts = [];

    uniqueTexts.forEach((text) => {
      if (translationCache.has(text)) {
        const cachedTranslation = translationCache.get(text);
        translatedByText.set(text, cachedTranslation);
        cachedTexts.set(text, cachedTranslation);
        return;
      }

      pendingTexts.push(text);
    });

    if (cachedTexts.size) {
      onChunkTranslated(cachedTexts);
    }

    if (!pendingTexts.length) {
      onProgress(uniqueTexts.length, uniqueTexts.length);
      return translatedByText;
    }

    const firstPaintChunk = pendingTexts.slice(0, FIRST_PAINT_BATCH_ITEMS);
    const remainingTexts = pendingTexts.slice(FIRST_PAINT_BATCH_ITEMS);
    const chunks = createTranslationChunks(remainingTexts);
    let completed = uniqueTexts.length - pendingTexts.length;
    let nextIndex = 0;

    async function translateAndPublishChunk(chunk) {
      if (!chunk.length) {
        return;
      }

      const translatedChunk = await translateBatch(chunk);
      translatedChunk.forEach((translated, sourceText) => {
        translatedByText.set(sourceText, translated);
      });
      completed += chunk.length;
      onChunkTranslated(translatedChunk);
      onProgress(completed, uniqueTexts.length);
      await yieldToBrowser();
    }

    await translateAndPublishChunk(firstPaintChunk);

    async function worker() {
      while (nextIndex < chunks.length) {
        const chunk = chunks[nextIndex];
        nextIndex += 1;
        await translateAndPublishChunk(chunk);
      }
    }

    onProgress(completed, uniqueTexts.length);

    const workerCount = Math.min(TRANSLATION_CONCURRENCY, chunks.length);
    await Promise.all(Array.from({ length: workerCount }, worker));
    return translatedByText;
  }

  function createPhaseProgressReporter(totalCount, startProgress, endProgress, appliedOffset = 0) {
    let lastUpdate = 0;
    const progressRange = Math.max(0, endProgress - startProgress);

    return (completedCount, translatedCount = 0, force = false) => {
      const now = Date.now();
      if (!force && now - lastUpdate < PROGRESS_UPDATE_INTERVAL_MS && completedCount < totalCount) {
        return;
      }

      lastUpdate = now;
      const phaseProgress = totalCount ? completedCount / totalCount : 1;
      setStatus({
        progress: Math.min(100, Math.round(startProgress + (phaseProgress * progressRange))),
        translatedCount: appliedOffset + translatedCount
      });
    };
  }

  async function translateTargets(targets, reportTranslationProgress) {
    let appliedCount = 0;
    const targetsByText = new Map();
    const appliedTargets = new Set();

    targets.forEach((target) => {
      const key = getTranslationKey(target.original);
      const groupedTargets = targetsByText.get(key) || [];
      groupedTargets.push(target);
      targetsByText.set(key, groupedTargets);
    });

    function applyTranslatedChunk(translatedChunk) {
      translatedChunk.forEach((translated, sourceText) => {
        const groupedTargets = targetsByText.get(sourceText) || [];

        groupedTargets.forEach((target) => {
          if (appliedTargets.has(target)) {
            return;
          }

          appliedTargets.add(target);
          if (translated && applyTranslation(target, translated)) {
            appliedCount += 1;
          }
        });
      });

      reportTranslationProgress(appliedTargets.size, appliedCount, true);
    }

    const translatedByText = await translateUniqueTexts(targets, (completed, total) => {
      const estimatedCompletedTargets = Math.round((completed / total) * targets.length);
      reportTranslationProgress(Math.max(appliedTargets.size, estimatedCompletedTargets), appliedCount);
    }, applyTranslatedChunk);

    targets.forEach((target, index) => {
      if (appliedTargets.has(target)) {
        return;
      }

      const translated = translatedByText.get(getTranslationKey(target.original));

      if (translated && applyTranslation(target, translated)) {
        appliedCount += 1;
      }

      appliedTargets.add(target);
      reportTranslationProgress(index + 1, appliedCount);
    });

    reportTranslationProgress(targets.length, appliedCount, true);
    return appliedCount;
  }

  function rememberAttributeOriginal(element, attribute, original) {
    let attributes = translatedAttributes.get(element);

    if (!attributes) {
      attributes = new Map();
      translatedAttributes.set(element, attributes);
    }

    if (!attributes.has(attribute)) {
      attributes.set(attribute, original);
    }
  }

  function applyTranslation(target, translated) {
    if (target.type === "text") {
      if (!target.node.isConnected || target.node.nodeValue !== target.original) {
        return false;
      }

      translatedTextNodes.set(target.node, target.original);
      target.node.nodeValue = preserveOuterWhitespace(target.original, translated);
      return true;
    }

    if (!target.element.isConnected) {
      return false;
    }

    if (target.attribute === "value") {
      if (target.element.value !== target.original) {
        return false;
      }

      rememberAttributeOriginal(target.element, target.attribute, target.original);
      target.element.value = translated;
      return true;
    }

    if (target.element.getAttribute(target.attribute) !== target.original) {
      return false;
    }

    rememberAttributeOriginal(target.element, target.attribute, target.original);
    target.element.setAttribute(target.attribute, translated);
    return true;
  }

  async function translatePage(options = {}) {
    if (isTranslating) {
      return getPublicStatus();
    }

    const { force = false, roots = null, dynamic = false } = options;
    const { matchedRule } = await refreshMatchStatus();
    manualOriginalMode = false;
    pendingMutationRoots.clear();
    clearPendingMutationTranslate();

    logEvent("translation", "TRANSLATE_START", "Translation started", "info", {
      force,
      matchedRule
    });

    if (force) {
      restoreOriginal({ silent: true });
    }

    const scanRoots = Array.isArray(roots) && roots.length
      ? roots.filter((root) => root && (root === document || root.isConnected))
      : [document.body].filter(Boolean);
    const isFullPageScan = !dynamic && !(Array.isArray(roots) && roots.length);
    isTranslating = true;
    let appliedCount = 0;
    let totalCount = 0;

    try {
      if (isFullPageScan) {
        const visibleTargets = collectVisibleTargetsFromRoots(scanRoots);
        if (visibleTargets.length) {
          totalCount += visibleTargets.length;
          setStatus({
            state: "translating",
            progress: 0,
            totalCount,
            translatedCount: 0,
            message: "Translating visible content first.",
            error: ""
          });

          appliedCount += await translateTargets(
            visibleTargets,
            createPhaseProgressReporter(visibleTargets.length, 0, VISIBLE_PROGRESS_END)
          );

          setStatus({
            state: "translating",
            progress: VISIBLE_PROGRESS_END,
            totalCount,
            translatedCount: appliedCount,
            message: "Visible content translated. Continuing with the rest of the page.",
            error: ""
          });
          await yieldToBrowser();
        }
      }

      const targets = prioritizeTargets(collectTargetsFromRoots(scanRoots));
      totalCount += targets.length;
      logEvent("translation", "TRANSLATE_FOUND", `Found ${totalCount} translatable elements`, "info", {
        count: totalCount
      });

      if (!targets.length && !appliedCount) {
        if (dynamic && getRestorableCount() > 0) {
          setStatus({
            state: "translated",
            progress: 100,
            error: ""
          });
          return getPublicStatus();
        }

        setStatus({
          state: "translated",
          progress: 100,
          totalCount: 0,
          message: matchedRule ? "No Chinese text found on this page." : "Manual translation completed.",
          error: "",
          canRestore: getRestorableCount() > 0
        });
        logEvent("translation", "TRANSLATE_COMPLETE", "Translation completed with no Chinese text found", "success", {
          translatedCount: 0
        });
        return getPublicStatus();
      }

      if (targets.length) {
        const startProgress = appliedCount ? VISIBLE_PROGRESS_END : 0;
        setStatus({
          state: "translating",
          progress: startProgress,
          totalCount,
          translatedCount: appliedCount,
          message: appliedCount
            ? "Visible content translated. Continuing with the rest of the page."
            : "Please wait while we translate the page content.",
          error: ""
        });

        appliedCount += await translateTargets(
          targets,
          createPhaseProgressReporter(targets.length, startProgress, 100, appliedCount)
        );
      }

      setStatus({
        state: "translated",
        progress: 100,
        totalCount,
        translatedCount: appliedCount,
        message: appliedCount === 1
          ? "1 element translated."
          : `${appliedCount} elements translated.`,
        error: ""
      });
      logEvent("translation", "TRANSLATE_COMPLETE", "Translation completed successfully", "success", {
        translatedCount: appliedCount,
        totalCount
      });
    } catch (error) {
      const message = error?.message || "Translator is not available in this Chrome version.";
      setStatus({
        state: "error",
        progress: 0,
        message: "Translator unavailable",
        error: message
      });
      logEvent("error", "TRANSLATE_ERROR", "Translation failed", "error", { error: message });

      if (/translator|api|unavailable/i.test(message)) {
        logEvent("error", "API_ERROR", "Translator API unavailable", "error", { error: message });
      } else {
        logEvent("error", "DOM_ERROR", "Error processing page content", "error", { error: message });
      }
    } finally {
      isTranslating = false;
      if (pendingMutationRoots.size) {
        schedulePendingMutationTranslate(0);
      }
    }

    return getPublicStatus();
  }

  function restoreOriginal(options = {}) {
    if (!options.silent) {
      manualOriginalMode = true;
    }

    translatedTextNodes.forEach((original, node) => {
      if (node.isConnected) {
        node.nodeValue = original;
      }
    });

    translatedAttributes.forEach((attributes, element) => {
      if (!element.isConnected) {
        return;
      }

      attributes.forEach((original, attribute) => {
        if (attribute === "value" && "value" in element) {
          element.value = original;
          return;
        }

        element.setAttribute(attribute, original);
      });
    });

    const restoredCount = getRestorableCount();

    translatedTextNodes.clear();
    translatedAttributes.clear();
    pendingMutationRoots.clear();
    clearPendingMutationTranslate();

    if (!options.silent) {
      setStatus({
        state: "original",
        progress: 0,
        translatedCount: 0,
        totalCount: 0,
        message: "Original text restored. Click Translate now to translate again.",
        error: ""
      });
      logEvent("translation", "TRANSLATE_RESTORE", "Original content restored", "success", {
        restoredCount
      });
    }
  }

  async function maybeAutoTranslate(options = {}) {
    const { config, matchedRule } = await refreshMatchStatus();

    if (!matchedRule) {
      if (status.state !== "translating" && status.state !== "translated") {
        setStatus({
          state: config.rules.length ? "no_match" : "ready",
          progress: 0,
          message: config.rules.length
            ? "This page will not be translated automatically."
            : "No rules added yet.",
          error: ""
        });
      }
      return;
    }

    if (!config.autoTranslate) {
      if (status.state !== "translated" && status.state !== "translating") {
        setStatus({
          state: "ready",
          progress: 0,
          message: "Auto translate is paused.",
          error: ""
        });
      }
      return;
    }

    if (manualOriginalMode) {
      if (status.state !== "translating") {
        setStatus({
          state: "original",
          progress: 0,
          translatedCount: 0,
          totalCount: 0,
          message: "Original text restored. Click Translate now to translate again.",
          error: ""
        });
      }
      return;
    }

    if (!isTranslating) {
      await translatePage({
        force: false,
        roots: options.roots,
        dynamic: Boolean(options.dynamic)
      });
    }
  }

  function scheduleAutoTranslate(delay = 450, options = {}) {
    clearTimeout(autoTranslateTimer);
    autoTranslateTimer = setTimeout(() => {
      maybeAutoTranslate(options);
    }, delay);
  }

  function clearPendingMutationTranslate() {
    clearTimeout(mutationTranslateTimer);
    mutationTranslateTimer = null;
  }

  function nodeMayContainChinese(node) {
    if (!node) {
      return false;
    }

    if (node.nodeType === Node.TEXT_NODE) {
      return CHINESE_TEXT.test(node.nodeValue || "");
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }

    const element = node;
    if (isElementSkipped(element)) {
      return false;
    }

    if (CHINESE_TEXT.test(element.textContent || "")) {
      return true;
    }

    if (isButtonValueTranslatable(element) && CHINESE_TEXT.test(element.value || "")) {
      return true;
    }

    return TRANSLATABLE_ATTRIBUTES.some((attribute) => {
      const value = element.getAttribute(attribute);
      return value && CHINESE_TEXT.test(value);
    });
  }

  function getMutationRoots(mutations) {
    const roots = [];

    mutations.forEach((mutation) => {
      if (mutation.type === "characterData") {
        if (nodeMayContainChinese(mutation.target)) {
          roots.push(mutation.target);
        }
        return;
      }

      if (mutation.type === "attributes") {
        if (nodeMayContainChinese(mutation.target)) {
          roots.push(mutation.target);
        }
        return;
      }

      Array.from(mutation.addedNodes || []).forEach((node) => {
        if (nodeMayContainChinese(node)) {
          roots.push(node);
        }
      });
    });

    return roots;
  }

  function queueMutationRoots(roots) {
    if (manualOriginalMode) {
      return;
    }

    if (!roots.length) {
      return;
    }

    roots.forEach((root) => {
      if (pendingMutationRoots.size >= MAX_MUTATION_ROOTS) {
        pendingMutationRoots.clear();
        pendingMutationRoots.add(document.body);
        return;
      }

      pendingMutationRoots.add(root);
    });

    if (!isTranslating) {
      schedulePendingMutationTranslate();
    }
  }

  function schedulePendingMutationTranslate(delay = MUTATION_TRANSLATE_DELAY_MS) {
    clearPendingMutationTranslate();
    mutationTranslateTimer = setTimeout(() => {
      translatePendingMutationRoots();
    }, delay);
  }

  async function translatePendingMutationRoots() {
    if (!pendingMutationRoots.size) {
      return;
    }

    if (isTranslating) {
      schedulePendingMutationTranslate();
      return;
    }

    const roots = [...pendingMutationRoots];
    pendingMutationRoots.clear();
    await maybeAutoTranslate({ roots, dynamic: true });
  }

  function startObserver() {
    if (observer || !document.documentElement) {
      return;
    }

    observer = new MutationObserver((mutations) => {
      queueMutationRoots(getMutationRoots(mutations));
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...TRANSLATABLE_ATTRIBUTES, "value"]
    });
  }

  function handlePotentialUrlChange() {
    setTimeout(() => {
      if (location.href === lastUrl) {
        return;
      }

      lastUrl = location.href;
      manualOriginalMode = false;
      pendingMutationRoots.clear();
      clearPendingMutationTranslate();
      logEvent("page", "URL_CHANGED", `URL changed: ${location.href}`, "info");
      setStatus({
        state: "ready",
        progress: 0,
        translatedCount: 0,
        totalCount: 0,
        message: "Extension is active and waiting.",
        error: ""
      });
      scheduleAutoTranslate(100);
    }, 50);
  }

  function patchHistoryForSpaNavigation() {
    try {
      const originalPushState = history.pushState;
      const originalReplaceState = history.replaceState;

      history.pushState = function pushState(...args) {
        const result = originalPushState.apply(this, args);
        handlePotentialUrlChange();
        return result;
      };

      history.replaceState = function replaceState(...args) {
        const result = originalReplaceState.apply(this, args);
        handlePotentialUrlChange();
        return result;
      };
    } catch {
      // URL polling below still handles SPA route changes if history cannot be patched.
    }

    window.addEventListener("popstate", handlePotentialUrlChange);
  }

  function startUrlWatcher() {
    if (urlWatcherTimer) {
      return;
    }

    urlWatcherTimer = setInterval(handlePotentialUrlChange, 800);
  }

  function getPublicStatus() {
    return {
      ...status,
      canRestore: getRestorableCount() > 0,
      url: location.href
    };
  }

  function waitForBody() {
    if (document.body) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const timer = setInterval(() => {
        if (document.body) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
    });
  }

  function registerMessageHandlers() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      (async () => {
        if (message?.type === "GET_STATUS") {
          await refreshMatchStatus();
          sendResponse(getPublicStatus());
          return;
        }

        if (message?.type === "TRANSLATE_NOW") {
          sendResponse(await translatePage({ force: Boolean(message.force) }));
          return;
        }

        if (message?.type === "RESTORE_ORIGINAL") {
          restoreOriginal();
          await refreshMatchStatus();
          sendResponse(getPublicStatus());
          return;
        }

        sendResponse(getPublicStatus());
      })();

      return true;
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") {
        return;
      }

      if (changes[STORAGE_KEYS.rules] || changes[STORAGE_KEYS.autoTranslate]) {
        scheduleAutoTranslate(100);
      }
    });
  }

  async function init() {
    if (!hasChromeRuntime()) {
      return;
    }

    registerMessageHandlers();
    await waitForBody();
    await refreshMatchStatus();
    logEvent("page", "PAGE_LOADED", `Page loaded: ${location.href}`, "info");
    patchHistoryForSpaNavigation();
    startUrlWatcher();
    startObserver();
    scheduleAutoTranslate(0);
  }

  init();
})();
